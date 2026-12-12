require('dotenv').config({ override: true });
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const db = require('./db');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

// Connection to soloq_challenge SQLite database for Leaderboard integration
const candidateSoloqPaths = [
  process.env.CHALLENGE_DB_PATH,
  path.resolve(__dirname, '../../chupachotas-soloq/dev.db'),
  '/root/chupachotas-soloq/dev.db',
  path.resolve(__dirname, '../../soloq_challenge/dev.db')
].filter(Boolean);

let challengeDbPath = candidateSoloqPaths.find(p => {
  try { return fs.existsSync(p); } catch (e) { return false; }
}) || candidateSoloqPaths[0];

let challengeDb = null;
let challengeDbConnected = false;

try {
  challengeDb = new sqlite3.Database(challengeDbPath, sqlite3.OPEN_READONLY, (err) => {
    if (err) {
      console.error('Error connecting to soloq_challenge SQLite database:', err.message);
      challengeDbConnected = false;
    } else {
      console.log(`Connected to soloq_challenge SQLite database successfully at: ${challengeDbPath}`);
      challengeDbConnected = true;
    }
  });
} catch (e) {
  challengeDbConnected = false;
}


const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

const RIOT_API_KEY = process.env.RIOT_API_KEY;

// Region to routing maps
const regionConfig = {
  euw: { platform: 'euw1', route: 'europe' },
  eune: { platform: 'eun1', route: 'europe' },
  na: { platform: 'na1', route: 'americas' },
  lan: { platform: 'la1', route: 'americas' },
  las: { platform: 'la2', route: 'americas' },
  kr: { platform: 'kr', route: 'asia' },
  br: { platform: 'br1', route: 'americas' },
  jp: { platform: 'jp1', route: 'asia' },
  oce: { platform: 'oc1', route: 'americas' },
  tr: { platform: 'tr1', route: 'europe' },
  ru: { platform: 'ru', route: 'europe' },
  ph: { platform: 'ph2', route: 'asia' },
  sg: { platform: 'sg2', route: 'asia' },
  th: { platform: 'th2', route: 'asia' },
  tw: { platform: 'tw2', route: 'asia' },
  vn: { platform: 'vn2', route: 'asia' }
};

function getRegionSettings(regionKey) {
  const cleanKey = regionKey.toLowerCase();
  return regionConfig[cleanKey] || regionConfig['euw']; // fallback to euw
}

// Middleware to check API Key
app.use((req, res, next) => {
  if (!RIOT_API_KEY || RIOT_API_KEY.includes('YOUR_RIOT_API_KEY')) {
    return res.status(500).json({
      error: 'Riot API Key is not configured. Please add it to backend/.env file'
    });
  }
  next();
});

// Helper for Riot headers
const getRiotHeaders = () => ({
  headers: {
    'X-Riot-Token': RIOT_API_KEY
  }
});

// Circuit breaker for Riot League-V4 (prevents 429 storms when sharing key with soloq-sync or during EUW throttling)
let leagueCircuitOpenUntil = 0;

function parseRetryAfterMs(headers, defaultMs = 30000, minMs = 10000, maxMs = 120000) {
  const raw = headers && (headers['retry-after'] ?? headers['Retry-After']);
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(maxMs, Math.max(minMs, Math.round(seconds * 1000)));
  }
  return defaultMs;
}

function isLeagueCircuitOpen(now = Date.now()) {
  return now < leagueCircuitOpenUntil;
}

function tripLeagueCircuit(err, now = Date.now()) {
  const status = err?.response?.status;
  if (status === 429 || status === 503 || status === 504) {
    const retryMs = parseRetryAfterMs(err.response?.headers);
    const nextUntil = now + retryMs;
    const wasOpen = isLeagueCircuitOpen(now);
    if (nextUntil > leagueCircuitOpenUntil) {
      leagueCircuitOpenUntil = nextUntil;
    }
    if (!wasOpen) {
      console.warn(`[League-V4 Circuit Breaker] Opened for ${Math.round(retryMs / 1000)}s after HTTP ${status}`);
    }
    return true;
  }
  return false;
}

function resetLeagueCircuit() {
  leagueCircuitOpenUntil = 0;
}

function createConcurrencyLimiter(maxConcurrent, { maxQueue = Infinity, queueTimeoutMs = 0 } = {}) {
  let active = 0;
  const queue = [];
  const runNext = () => {
    while (active < maxConcurrent && queue.length > 0) {
      const item = queue.shift();
      if (item.timedOut) continue;
      if (item.timer) clearTimeout(item.timer);
      active++;
      Promise.resolve()
        .then(item.fn)
        .then(item.resolve, item.reject)
        .finally(() => {
          active--;
          runNext();
        });
    }
  };
  const limiter = (fn) => new Promise((resolve, reject) => {
    if (active >= maxConcurrent && queue.length >= maxQueue) {
      const err = new Error(`Concurrency queue full (maxQueue=${maxQueue})`);
      err.code = 'LIMITER_QUEUE_FULL';
      return reject(err);
    }
    const item = { fn, resolve, reject, timedOut: false, timer: null };
    if (active >= maxConcurrent && queueTimeoutMs > 0) {
      item.timer = setTimeout(() => {
        item.timedOut = true;
        const idx = queue.indexOf(item);
        if (idx !== -1) queue.splice(idx, 1);
        const err = new Error(`Concurrency queue timeout after ${queueTimeoutMs}ms`);
        err.code = 'LIMITER_QUEUE_TIMEOUT';
        reject(err);
      }, queueTimeoutMs);
      if (item.timer.unref) item.timer.unref();
    }
    queue.push(item);
    runNext();
  });
  limiter.getQueueLength = () => queue.length;
  return limiter;
}

const leagueLimiter = createConcurrencyLimiter(1, { maxQueue: 50, queueTimeoutMs: 2000 });
const matchLimiter = createConcurrencyLimiter(8);

function trackClientDisconnect(req, res) {
  let disconnected = false;
  const markDisconnected = () => {
    if (!res.writableEnded) disconnected = true;
  };
  req.on('aborted', markDisconnected);
  res.on('close', markDisconnected);
  return () => disconnected;
}

const BOT_UA_REGEX = /googlebot|googleother|google-inspectiontool|storebot-google|bingbot|bingpreview|yandexbot|duckduckbot|slurp|baiduspider|facebookexternalhit|twitterbot|discordbot|applebot|semrushbot|ahrefsbot|linkedinbot|whatsapp|skypeuripreview|telegrambot|slackbot|exasearchbot|gptbot|claudebot|oai-searchbot|perplexitybot|bytespider|ccbot|petalbot|mj12bot|dotbot|amazonbot|meta-externalagent|headlesschrome|playwright|puppeteer|selenium/i;
function isBotRequest(req) {
  return BOT_UA_REGEX.test(req.headers['user-agent'] || '');
}

let isPruningDb = false;
let lastDbPruneAt = 0;
let consecutivePruneAborts = 0;
const DB_PRUNE_MIN_INTERVAL_MS = 5 * 60 * 1000;

function getConsecutivePruneAborts() {
  return consecutivePruneAborts;
}

function resetConsecutivePruneAborts() {
  consecutivePruneAborts = 0;
}

function loadProtectedPuuidsFile(filePath = process.env.PROTECTED_PUUIDS_PATH || path.resolve(__dirname, 'protected-puuids.json')) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Protected PUUIDs file not found at ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const rawList = Array.isArray(parsed)
    ? parsed
    : (parsed && Array.isArray(parsed.puuids) ? parsed.puuids : null);
  if (!rawList) {
    throw new Error(`Invalid protected PUUIDs schema in ${filePath}`);
  }
  return rawList.map(p => String(p || '').trim()).filter(Boolean);
}

async function getProtectedPuuids({ filePath, fetchChallengePlayers = () => getChallengePlayers({ strict: true }) } = {}) {
  const fromFile = loadProtectedPuuidsFile(filePath);
  const players = await fetchChallengePlayers();
  if (!Array.isArray(players)) {
    throw new Error('Invalid challenge players response');
  }
  const fromChallenge = players.map(p => String(p?.puuid || '').trim()).filter(Boolean);
  return [...new Set([...fromFile, ...fromChallenge])];
}

async function pruneTableToLimit(tableName, keepLimit, protectedPuuids = [], dbClient = db) {
  const cutoffRow = await dbClient.get(
    `SELECT rowid FROM ${tableName} ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
    [keepLimit]
  );
  if (!cutoffRow || !cutoffRow.rowid) return;

  if (protectedPuuids.length > 0) {
    const placeholders = protectedPuuids.map(() => '?').join(',');
    if (tableName === 'matches') {
      await dbClient.run(
        `DELETE FROM matches WHERE rowid <= ? AND match_id NOT IN (SELECT match_id FROM player_season_matches WHERE puuid IN (${placeholders}))`,
        [cutoffRow.rowid, ...protectedPuuids]
      );
    } else {
      await dbClient.run(
        `DELETE FROM ${tableName} WHERE rowid <= ? AND puuid NOT IN (${placeholders})`,
        [cutoffRow.rowid, ...protectedPuuids]
      );
    }
  } else {
    await dbClient.run(`DELETE FROM ${tableName} WHERE rowid <= ?`, [cutoffRow.rowid]);
  }
}

async function inspectTablePrune(tableName, keepLimit, protectedPuuids = [], dbClient = db, extraAgeCutoff = null) {
  const totalRow = await dbClient.get(`SELECT COUNT(*) AS c FROM ${tableName}`);
  const total = totalRow ? totalRow.c : 0;
  const cutoffRow = await dbClient.get(
    `SELECT rowid FROM ${tableName} ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
    [keepLimit]
  );

  let deletable = 0;
  let protectedTotal = 0;
  let protectedBelowCutoff = 0;
  const ph = protectedPuuids.map(() => '?').join(',');

  if (tableName === 'matches') {
    if (protectedPuuids.length > 0) {
      const r = await dbClient.get(
        `SELECT COUNT(*) AS c FROM matches WHERE match_id IN (SELECT match_id FROM player_season_matches WHERE puuid IN (${ph}))`,
        protectedPuuids
      );
      protectedTotal = r ? r.c : 0;
    }
    if (cutoffRow && cutoffRow.rowid) {
      if (protectedPuuids.length > 0) {
        const d = await dbClient.get(
          `SELECT COUNT(*) AS c FROM matches WHERE rowid <= ? AND match_id NOT IN (SELECT match_id FROM player_season_matches WHERE puuid IN (${ph}))`,
          [cutoffRow.rowid, ...protectedPuuids]
        );
        const p = await dbClient.get(
          `SELECT COUNT(*) AS c FROM matches WHERE rowid <= ? AND match_id IN (SELECT match_id FROM player_season_matches WHERE puuid IN (${ph}))`,
          [cutoffRow.rowid, ...protectedPuuids]
        );
        deletable = d ? d.c : 0;
        protectedBelowCutoff = p ? p.c : 0;
      } else {
        const d = await dbClient.get('SELECT COUNT(*) AS c FROM matches WHERE rowid <= ?', [cutoffRow.rowid]);
        deletable = d ? d.c : 0;
      }
    }
  } else {
    if (protectedPuuids.length > 0) {
      const r = await dbClient.get(
        `SELECT COUNT(*) AS c FROM ${tableName} WHERE puuid IN (${ph})`,
        protectedPuuids
      );
      protectedTotal = r ? r.c : 0;
    }

    let cond = '';
    const params = [];
    if (tableName === 'player_ranks' && extraAgeCutoff !== null) {
      if (cutoffRow && cutoffRow.rowid) {
        cond = '(cached_at < ? OR rowid <= ?)';
        params.push(extraAgeCutoff, cutoffRow.rowid);
      } else {
        cond = 'cached_at < ?';
        params.push(extraAgeCutoff);
      }
    } else if (cutoffRow && cutoffRow.rowid) {
      cond = 'rowid <= ?';
      params.push(cutoffRow.rowid);
    }

    if (cond) {
      if (protectedPuuids.length > 0) {
        const d = await dbClient.get(
          `SELECT COUNT(*) AS c FROM ${tableName} WHERE ${cond} AND puuid NOT IN (${ph})`,
          [...params, ...protectedPuuids]
        );
        const p = await dbClient.get(
          `SELECT COUNT(*) AS c FROM ${tableName} WHERE ${cond} AND puuid IN (${ph})`,
          [...params, ...protectedPuuids]
        );
        deletable = d ? d.c : 0;
        protectedBelowCutoff = p ? p.c : 0;
      } else {
        const d = await dbClient.get(`SELECT COUNT(*) AS c FROM ${tableName} WHERE ${cond}`, params);
        deletable = d ? d.c : 0;
      }
    }
  }

  return { table: tableName, total, keepLimit, deletable, protectedTotal, protectedBelowCutoff };
}

async function pruneDatabaseCache(force = false, options = {}) {
  const now = Date.now();
  const { dbClient = db, protectedPuuids: providedProtected, dryRun = false } = options;
  if (!dryRun && isPruningDb) return false;
  if (!dryRun && !force && (now - lastDbPruneAt < DB_PRUNE_MIN_INTERVAL_MS)) return false;
  if (!dryRun) {
    isPruningDb = true;
    lastDbPruneAt = now;
  }
  try {
    let protectedPuuids;
    try {
      protectedPuuids = Array.isArray(providedProtected)
        ? providedProtected
        : await getProtectedPuuids({
            filePath: options.filePath,
            fetchChallengePlayers: options.fetchChallengePlayers
          });
    } catch (err) {
      if (!dryRun) {
        consecutivePruneAborts++;
        if (consecutivePruneAborts >= 4) {
          console.error(`[DB Auto-Prune] ERROR: ${consecutivePruneAborts} consecutive fail-closed aborts — cache purge blocked: ${err.message}`);
        } else {
          console.warn(`[DB Auto-Prune] Aborted (fail-closed, consecutive=${consecutivePruneAborts}): could not load protected PUUIDs: ${err.message}`);
        }
        return false;
      }
      console.error(`[DB Auto-Prune --dry-run] Failed to load protected PUUIDs: ${err.message}`);
      return { aborted: true, error: err.message, tables: [] };
    }

    const rankCutoff = now - 30 * 24 * 60 * 60 * 1000;
    const specs = [
      ['matches', 8000, null],
      ['player_season_matches', 150000, null],
      ['summoner_directory', 50000, null],
      ['summoners', 5000, null],
      ['player_ranks', 25000, rankCutoff],
      ['player_season_champions', 1500, null]
    ];

    if (dryRun) {
      const tables = [];
      for (const [table, keepLimit, ageCutoff] of specs) {
        tables.push(await inspectTablePrune(table, keepLimit, protectedPuuids, dbClient, ageCutoff));
      }
      return { aborted: false, protectedPuuidsCount: protectedPuuids.length, tables };
    }

    if (protectedPuuids.length > 0) {
      const placeholders = protectedPuuids.map(() => '?').join(',');
      await dbClient.run(
        `DELETE FROM player_ranks WHERE cached_at < ? AND puuid NOT IN (${placeholders})`,
        [rankCutoff, ...protectedPuuids]
      );
    } else {
      await dbClient.run('DELETE FROM player_ranks WHERE cached_at < ?', [rankCutoff]);
    }
    for (const [table, keepLimit] of specs) {
      await pruneTableToLimit(table, keepLimit, protectedPuuids, dbClient);
    }
    // ponytail: node-sqlite3 db.run() steps PRAGMA incremental_vacuum(N) only once (1 page); db.all() drains all N pages.
    await dbClient.all('PRAGMA incremental_vacuum(2000)');
    consecutivePruneAborts = 0;
    return true;
  } catch (err) {
    console.error('[DB Auto-Prune] Error:', err.message);
    return dryRun ? { aborted: true, error: err.message, tables: [] } : false;
  } finally {
    if (!dryRun) isPruningDb = false;
  }
}

const pruneTimer = setInterval(() => {
  pruneDatabaseCache().catch(() => {});
}, 15 * 60 * 1000);
if (pruneTimer.unref) pruneTimer.unref();

async function getLocalSummonerFallback(region, gameName, tagLine) {
  const normRegion = region.trim().toLowerCase();
  const normName = gameName.trim().toLowerCase();
  const normTag = tagLine.trim().toLowerCase();
  const cacheKey = `${normRegion}:${normName}:${normTag}`;

  // 1. Any cached summoner row (ignore TTL)
  const cachedRow = await db.get('SELECT summoner_data FROM summoners WHERE riot_id = ?', [cacheKey]);
  if (cachedRow && cachedRow.summoner_data) {
    return JSON.parse(cachedRow.summoner_data);
  }

  // 2. Check summoner_directory + player_ranks
  const dirRow = await db.get(
    'SELECT game_name, tag_line, puuid, region, last_champ, last_kda, last_win, last_level FROM summoner_directory WHERE riot_id = ? OR (region = ? AND LOWER(game_name) = ? AND LOWER(tag_line) = ?)',
    [cacheKey, normRegion, normName, normTag]
  );
  if (dirRow && dirRow.puuid) {
    let soloRank = null;
    try {
      const rankRow = await db.get('SELECT solo_tier, solo_rank FROM player_ranks WHERE puuid = ?', [dirRow.puuid]);
      if (rankRow && rankRow.solo_tier && rankRow.solo_tier !== 'UNRANKED') {
        soloRank = { tier: rankRow.solo_tier, rank: rankRow.solo_rank, leaguePoints: 0, wins: 0, losses: 0, winRate: 50 };
      }
    } catch (e) {}

    return {
      puuid: dirRow.puuid,
      gameName: dirRow.game_name || gameName,
      tagLine: dirRow.tag_line || tagLine,
      profileIconId: 29,
      summonerLevel: dirRow.last_level || 30,
      ranks: { solo: soloRank, flex: null },
      masteries: [],
      lastMatchSummary: dirRow.last_champ ? {
        championName: dirRow.last_champ,
        kda: dirRow.last_kda || '0/0/0',
        win: dirRow.last_win === 1
      } : null
    };
  }
  return null;
}

// 1. Search Summoner (Account-v1 + Summoner-v4 + League-v4) - with 5 min Cache
function cleanRiotIdPart(s) { return String(s || '').replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim(); }
app.get('/api/summoner/:region/:gameName/:tagLine', async (req, res) => {
  const { region } = req.params;
  const gameName = cleanRiotIdPart(req.params.gameName);
  const tagLine = cleanRiotIdPart(req.params.tagLine);
  const { platform, route } = getRegionSettings(region);
  const forceRefresh = req.query.refresh === 'true';

  const normalizedGameName = gameName.trim().toLowerCase();
  const normalizedTagLine = tagLine.trim().toLowerCase();
  const normalizedRegion = region.trim().toLowerCase();
  const cacheKey = `${normalizedRegion}:${normalizedGameName}:${normalizedTagLine}`;

  const isBot = isBotRequest(req);
  const isCancelled = trackClientDisconnect(req, res);
  try {
    // ponytail: Bots always read from local SQLite first (ignoring TTL) so mass crawling never burns Riot API quota or triggers 429 Soft 404s
    if (isBot) {
      const localProfile = await getLocalSummonerFallback(region, gameName, tagLine);
      if (localProfile) {
        return res.json(localProfile);
      }
    }

    // Check SQLite cache (30 min default TTL like OP.GG; user can click Update for ?refresh=true)
    let prevRanks = null;
    if (!forceRefresh) {
      const cachedRow = await db.get('SELECT summoner_data, cached_at FROM summoners WHERE riot_id = ?', [cacheKey]);
      if (cachedRow && cachedRow.summoner_data) {
        try { prevRanks = JSON.parse(cachedRow.summoner_data).ranks || null; } catch (e) {}
      }
      const CACHE_TTL = 30 * 60 * 1000; // 30 minutes
      if (cachedRow && (Date.now() - cachedRow.cached_at < CACHE_TTL)) {
        console.log(`[Cache Hit] Summoner data for ${cacheKey}`);
        return res.json(JSON.parse(cachedRow.summoner_data));
      }
    } else {
      console.log(`[Cache Bypass] Forcing refresh for ${cacheKey}`);
      const existingRow = await db.get('SELECT summoner_data FROM summoners WHERE riot_id = ?', [cacheKey]).catch(() => null);
      if (existingRow && existingRow.summoner_data) {
        try { prevRanks = JSON.parse(existingRow.summoner_data).ranks || null; } catch (e) {}
      }
    }

    console.log(`[Cache Miss] Fetching summoner data from Riot for ${cacheKey}`);

    let puuid = null;
    let officialName = gameName;
    let officialTag = tagLine;

    // Try to resolve PUUID from the SoloQ Challenge database first to save API calls
    if (challengeDb && challengeDbConnected) {
      try {
        const challengePlayer = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(null), 300); // 300ms fail-safe: never hang if DB locks
          challengeDb.get(
            'SELECT puuid, gameName, tagLine FROM Player WHERE LOWER(gameName) = ? AND LOWER(tagLine) = ?',
            [normalizedGameName, normalizedTagLine],
            (err, row) => {
              clearTimeout(timer);
              if (err) resolve(null);
              else resolve(row);
            }
          );
        });
        
        if (challengePlayer && challengePlayer.puuid) {
          console.log(`[Challenge DB Hit] Resolved PUUID for ${gameName}#${tagLine} from SoloQ Challenge DB`);
          puuid = challengePlayer.puuid;
          officialName = challengePlayer.gameName;
          officialTag = challengePlayer.tagLine;
        }
      } catch (dbErr) {
        console.error('Failed to query challenge Player table:', dbErr.message);
      }
    }

    if (!puuid) {
      // Step A: Get PUUID from Riot Account-v1
      const accountUrl = `https://${route}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
      console.log(`Calling Riot Account API: ${accountUrl}`);
      const accountResponse = await axios.get(accountUrl, getRiotHeaders());
      puuid = accountResponse.data.puuid;
      officialName = accountResponse.data.gameName;
      officialTag = accountResponse.data.tagLine;
    }

    if (isCancelled()) return;

    // Step B: Get Summoner-v4 data using PUUID
    const summonerUrl = `https://${platform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${puuid}`;
    console.log(`Calling Riot Summoner API: ${summonerUrl}`);
    const summonerResponse = await axios.get(summonerUrl, getRiotHeaders());
    const { id: summonerId, profileIconId, summonerLevel } = summonerResponse.data;

    let soloRank = null;
    let flexRank = null;
    let ranked5sRank = null;

    if (isCancelled()) return;

    // Step C: Get League-v4 rank info using the PUUID directly (modern endpoint)
    let leagueFetchFailed = false;
    const leagueUrl = `https://${platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`;
    try {
      await leagueLimiter(async () => {
        if (isCancelled() || isLeagueCircuitOpen()) {
          leagueFetchFailed = true;
          return;
        }
        console.log(`Calling Riot League API (by-puuid): ${leagueUrl}`);
        try {
          const leagueResponse = await axios.get(leagueUrl, getRiotHeaders());
          
          // Parse queue types (Solo/Duo vs Flex vs Ranked 5s)
          leagueResponse.data.forEach(entry => {
            const rankInfo = {
              tier: entry.tier,
              rank: entry.rank,
              leaguePoints: entry.leaguePoints,
              wins: entry.wins,
              losses: entry.losses,
              winRate: Math.round((entry.wins / (entry.wins + entry.losses)) * 100)
            };

            if (entry.queueType === 'RANKED_SOLO_5x5') {
              soloRank = rankInfo;
            } else if (entry.queueType === 'RANKED_FLEX_SR') {
              flexRank = rankInfo;
            } else if (entry.queueType === 'RANKED_PREMADE_5x5' || entry.queueType === 'RANKED_TEAM_5x5') {
              ranked5sRank = rankInfo;
            }
          });
        } catch (leagueErr) {
          leagueFetchFailed = true;
          tripLeagueCircuit(leagueErr);
          console.error('Failed to fetch league ranks by puuid:', leagueErr.message);
        }
      });
    } catch (limiterErr) {
      leagueFetchFailed = true;
      console.warn(`[League-V4 Limiter] Skipped /api/summoner rank fetch (${limiterErr.code || limiterErr.message})`);
    }

    if (leagueFetchFailed && prevRanks) {
      soloRank = prevRanks.solo || null;
      flexRank = prevRanks.flex || null;
      ranked5sRank = prevRanks.ranked5s || null;
    }

    if (isCancelled()) return;

    // Step D: Get top 3 champion masteries
    let masteries = [];
    const masteryUrl = `https://${platform}.api.riotgames.com/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}/top?count=3`;
    console.log(`Calling Riot Mastery API: ${masteryUrl}`);
    try {
      const masteryResponse = await axios.get(masteryUrl, getRiotHeaders());
      masteries = masteryResponse.data.map(m => ({
        championId: m.championId,
        championLevel: m.championLevel,
        championPoints: m.championPoints
      }));
    } catch (masteryErr) {
      console.error('Failed to fetch champion masteries:', masteryErr.message);
    }

    const summonerData = {
      puuid,
      gameName: officialName,
      tagLine: officialTag,
      profileIconId,
      summonerLevel,
      ranks: {
        solo: soloRank,
        flex: flexRank,
        ranked5s: ranked5sRank
      },
      masteries
    };

    // Save to SQLite Cache (short 5-min TTL when ranks fell back to stale/empty due to League-V4 failure)
    const cachedAt = leagueFetchFailed ? Date.now() - 25 * 60 * 1000 : Date.now();
    try {
      await db.run(
        'INSERT OR REPLACE INTO summoners (riot_id, puuid, summoner_data, cached_at) VALUES (?, ?, ?, ?)',
        [cacheKey, puuid, JSON.stringify(summonerData), cachedAt]
      );
      console.log(`[Cache Save] Summoner data saved for ${cacheKey}`);

      // Also save to summoner directory for autocomplete
      await db.run(
        'INSERT OR REPLACE INTO summoner_directory (riot_id, game_name, tag_line, puuid, region) VALUES (?, ?, ?, ?, ?)',
        [cacheKey, officialName, officialTag, puuid, normalizedRegion]
      );
      console.log(`[Directory Save] Summoner saved to directory: ${officialName}#${officialTag}`);
    } catch (dbErr) {
      console.error('Failed to cache summoner data in SQLite:', dbErr.message);
    }

    if (!isCancelled()) {
      res.json(summonerData);
    }

  } catch (error) {
    console.error('Error fetching summoner details:');
    if (error.response) {
      console.error(`URL: ${error.config?.url}`);
      console.error(`Status: ${error.response.status}`);
      console.error(`Data:`, error.response.data);
    } else {
      console.error(`Message: ${error.message}`);
    }
    const status = error.response ? error.response.status : 500;
    if (status === 404) {
      // Remove renamed/deleted account from directory so it stops appearing in Sitemap
      db.run('DELETE FROM summoner_directory WHERE riot_id = ?', [cacheKey]).catch((err) => {
        console.error(`[Directory Cleanup] Delete failed (${err.code || 'ERR'}):`, err.message);
      });
    } else {
      // On 429 Rate Limit or 5xx, serve stale local data if we have any instead of failing with Soft 404
      const fallback = await getLocalSummonerFallback(region, gameName, tagLine).catch(() => null);
      if (fallback) {
        return res.json(fallback);
      }
    }
    const message = error.response ? error.response.data.status?.message || 'Error communicating with Riot API' : error.message;
    res.status(status).json({ error: message });
  }
});

// Helper to index match participants into summoner_directory for autocompletion and zero-API SEO
async function indexParticipants(participants, region) {
  if (!participants || !Array.isArray(participants)) return;
  const cleanRegion = region.toLowerCase();
  
  const promises = participants.map(p => {
    if (!p.gameName || !p.tagLine) return Promise.resolve();
    const cleanGameName = p.gameName.trim();
    const cleanTagLine = p.tagLine.trim();
    if (!cleanGameName || !cleanTagLine) return Promise.resolve();
    const cacheKey = `${cleanRegion}:${cleanGameName.toLowerCase()}:${cleanTagLine.toLowerCase()}`;
    const kdaStr = `${p.kills || 0}/${p.deaths || 0}/${p.assists || 0} (${p.kda || '0.0'} KDA)`;
    const winInt = p.win ? 1 : 0;
    const champLvl = p.champLevel || 18;
    return db.run(
      'INSERT OR REPLACE INTO summoner_directory (riot_id, game_name, tag_line, puuid, region, last_champ, last_kda, last_win, last_level) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [cacheKey, cleanGameName, cleanTagLine, p.puuid, cleanRegion, p.championName || '', kdaStr, winInt, champLvl]
    ).catch(err => {
      console.error(`Failed to index participant ${p.gameName} in directory:`, err.message);
    });
  });

  await Promise.all(promises);
}

// Mapping of ranks/tiers to numeric values to allow averaging
const TIER_VALUES = {
  'IRON': 1,
  'BRONZE': 2,
  'SILVER': 3,
  'GOLD': 4,
  'PLATINUM': 5,
  'EMERALD': 6,
  'DIAMOND': 7,
  'MASTER': 8,
  'GRANDMASTER': 9,
  'CHALLENGER': 10
};

const DIVISION_VALUES = {
  'IV': 0.0,
  'III': 0.25,
  'II': 0.5,
  'I': 0.75
};

// Function to resolve ranks for a list of puuids
async function resolvePlayerRanks(puuids, platform, options = {}) {
  if (!puuids || puuids.length === 0) return {};
  const {
    isCancelled = () => false,
    httpGet = axios.get,
    dbClient = db,
    delayMs = 50
  } = options;
  const now = Date.now();
  const ONE_DAY = 24 * 60 * 60 * 1000;

  // 1. Fetch whatever we can from SQLite player_ranks cache
  const placeholders = puuids.map(() => '?').join(',');
  let cachedRows = [];
  try {
    cachedRows = await dbClient.all(
      `SELECT puuid, solo_tier, solo_rank, cached_at FROM player_ranks WHERE puuid IN (${placeholders})`,
      puuids
    );
  } catch (err) {
    console.error('Failed to query player_ranks table:', err.message);
  }

  const cachedMap = {};
  const staleMap = {};
  cachedRows.forEach(row => {
    const rankObj = { tier: row.solo_tier, rank: row.solo_rank };
    // Only use if not older than 24 hours
    if (now - row.cached_at < ONE_DAY) {
      cachedMap[row.puuid] = rankObj;
    } else {
      staleMap[row.puuid] = rankObj;
    }
  });

  // 2. Identify missing PUUIDs that need to be fetched from Riot
  const missingPuuids = puuids.filter(puuid => !cachedMap[puuid]);

  if (missingPuuids.length > 0 && !isLeagueCircuitOpen() && !isCancelled()) {
    // ponytail: limitamos a un máximo de 3 consultas reales a Riot para proteger la cuota de la API Key. El resto se devuelven como UNRANKED.
    const limitedPuuids = missingPuuids.slice(0, 3);
    console.log(`[Elo Resolver] Querying Riot API for ${limitedPuuids.length} of ${missingPuuids.length} missing player ranks...`);
    
    // Procesar serializado mediante leagueLimiter para evitar tormentas de 429 en concurrencia
    for (const puuid of limitedPuuids) {
      if (isCancelled() || isLeagueCircuitOpen()) break;
      try {
        await leagueLimiter(async () => {
          if (isCancelled() || isLeagueCircuitOpen()) return;
          try {
            const leagueUrl = `https://${platform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${puuid}`;
            
            if (delayMs > 0) {
              await new Promise(resolve => setTimeout(resolve, delayMs));
            }
            if (isCancelled() || isLeagueCircuitOpen()) return;
            
            const res = await httpGet(leagueUrl, getRiotHeaders());
            let soloEntry = res.data.find(entry => entry.queueType === 'RANKED_SOLO_5x5');
            const tier = soloEntry ? soloEntry.tier : 'UNRANKED';
            const division = soloEntry ? soloEntry.rank : '';

            // Write to database cache
            await dbClient.run(
              'INSERT OR REPLACE INTO player_ranks (puuid, solo_tier, solo_rank, cached_at) VALUES (?, ?, ?, ?)',
              [puuid, tier, division, now]
            );

            cachedMap[puuid] = { tier, rank: division };
          } catch (err) {
            console.error(`[Elo Resolver] Failed to fetch rank for ${puuid}:`, err.message);
            cachedMap[puuid] = staleMap[puuid] || { tier: 'UNRANKED', rank: '' };
            tripLeagueCircuit(err);
          }
        });
      } catch (limiterErr) {
        console.warn(`[Elo Resolver] Limiter skipped rank fetch for ${puuid} (${limiterErr.code || limiterErr.message})`);
        cachedMap[puuid] = staleMap[puuid] || { tier: 'UNRANKED', rank: '' };
        break;
      }
      if (isLeagueCircuitOpen() || isCancelled()) break;
    }
  }

  // El resto de los que no pudimos consultar los marcamos con caché previa o UNRANKED temporalmente
  missingPuuids.forEach(puuid => {
    if (!cachedMap[puuid]) {
      cachedMap[puuid] = staleMap[puuid] || { tier: 'UNRANKED', rank: '' };
    }
  });

  return cachedMap;
}

function calculateAverageElo(participantsRanks) {
  let totalValue = 0;
  let count = 0;

  participantsRanks.forEach(rankInfo => {
    if (!rankInfo || rankInfo.tier === 'UNRANKED') return;

    const tierVal = TIER_VALUES[rankInfo.tier.toUpperCase()];
    if (tierVal) {
      const divVal = DIVISION_VALUES[rankInfo.rank] || 0;
      totalValue += (tierVal + divVal);
      count++;
    }
  });

  if (count === 0) return 'Unranked';

  const avgValue = totalValue / count;
  const integerPart = Math.floor(avgValue);
  const decimalPart = avgValue - integerPart;

  let closestTier = 'UNRANKED';
  Object.keys(TIER_VALUES).forEach(tierKey => {
    if (TIER_VALUES[tierKey] === integerPart) {
      closestTier = tierKey;
    }
  });

  if (closestTier === 'UNRANKED' || integerPart >= 8) {
    if (integerPart === 8) return 'Maestro';
    if (integerPart === 9) return 'Gran Maestro';
    if (integerPart >= 10) return 'Retador';
    return closestTier;
  }

  let closestDiv = 'IV';
  let minDiff = 999;
  Object.keys(DIVISION_VALUES).forEach(divKey => {
    const diff = Math.abs(DIVISION_VALUES[divKey] - decimalPart);
    if (diff < minDiff) {
      minDiff = diff;
      closestDiv = divKey;
    }
  });

  const tierTranslations = {
    'IRON': 'Hierro',
    'BRONZE': 'Bronce',
    'SILVER': 'Plata',
    'GOLD': 'Oro',
    'PLATINUM': 'Platino',
    'EMERALD': 'Esmeralda',
    'DIAMOND': 'Diamante'
  };

  const translatedTier = tierTranslations[closestTier] || closestTier;
  return `${translatedTier} ${closestDiv}`;
}

// Season 2026 Start Timestamp (2026-01-08 00:00:00 UTC)
const SEASON_2026_START_SEC = 1767830400;
const SEASON_2026_START_MS = SEASON_2026_START_SEC * 1000;

// Helper to index all 10 participants of a match into player_season_matches (if played in Season 2026+)
async function indexSeasonMatchParticipants(neutralMatchData) {
  if (!neutralMatchData || !neutralMatchData.participants) return;
  if ((neutralMatchData.gameCreation || 0) < SEASON_2026_START_MS) return;
  if ((neutralMatchData.gameDuration || 0) < 300) return; // Skip remakes (< 5 min)

  const promises = neutralMatchData.participants.map(p => {
    if (!p.puuid) return Promise.resolve();
    return db.run(
      `INSERT OR REPLACE INTO player_season_matches
       (puuid, match_id, queue_id, game_creation, game_duration, champion_name, role, win, kills, deaths, assists, cs)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        p.puuid,
        neutralMatchData.matchId,
        neutralMatchData.queueId || 0,
        neutralMatchData.gameCreation || 0,
        neutralMatchData.gameDuration || 0,
        p.championName || '',
        p.role || 'UTILITY',
        p.win ? 1 : 0,
        p.kills || 0,
        p.deaths || 0,
        p.assists || 0,
        p.cs || 0
      ]
    ).catch((err) => {
      console.error(`[Season Match Index] Insert failed (${err.code || 'ERR'}):`, err.message);
    });
  });
  await Promise.all(promises);
}

// Helper to fetch a single match from Riot, build neutralMatchData, and cache it
async function fetchAndCacheSingleMatch(matchId, route, saveFullJson = true) {
  const matchUrl = `https://${route}.api.riotgames.com/lol/match/v5/matches/${matchId}`;
  const detailRes = await axios.get(matchUrl, getRiotHeaders());
  const info = detailRes.data.info;

  const teamParticipants = info.participants.map(p => ({
    puuid: p.puuid,
    gameName: p.riotIdGameName || p.summonerName,
    tagLine: p.riotIdTagline || '',
    championName: p.championName,
    champLevel: p.champLevel,
    teamId: p.teamId,
    win: p.win,
    kills: p.kills,
    deaths: p.deaths,
    assists: p.assists,
    kda: p.deaths === 0 ? (p.kills + p.assists).toFixed(1) : ((p.kills + p.assists) / p.deaths).toFixed(1),
    damageDealt: p.totalDamageDealtToChampions,
    goldEarned: p.goldEarned,
    cs: p.totalMinionsKilled + p.neutralMinionsKilled,
    csPerMin: ((p.totalMinionsKilled + p.neutralMinionsKilled) / Math.max(1, info.gameDuration / 60)).toFixed(1),
    visionScore: p.visionScore,
    items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5, p.item6],
    summonerSpells: [p.summoner1Id, p.summoner2Id],
    perks: {
      primary: p.perks?.styles[0]?.selections[0]?.perk,
      style: p.perks?.styles[0]?.style
    },
    role: p.individualPosition || p.teamPosition || 'UTILITY',
    damageTaken: p.totalDamageTaken || 0,
    pentakills: p.pentakills || 0,
    timeCCingOthers: p.timeCCingOthers || 0,
    totalHeal: p.totalHeal || 0,
    challenges: p.challenges || {}
  }));

  const neutralMatchData = {
    matchId,
    gameMode: info.gameMode,
    gameDuration: info.gameDuration,
    gameCreation: info.gameCreation,
    queueId: info.queueId,
    participants: teamParticipants,
    teams: info.teams
  };

  if (saveFullJson) {
    await db.run(
      'INSERT OR REPLACE INTO matches (match_id, match_data) VALUES (?, ?)',
      [matchId, JSON.stringify(neutralMatchData)]
    ).catch(dbErr => {
      console.error(`Failed to cache match ${matchId}:`, dbErr.message);
    });
  }

  await indexSeasonMatchParticipants(neutralMatchData);
  return neutralMatchData;
}

// Controlled concurrency runner for Production API Key (globally capped via matchLimiter)
async function fetchMatchesConcurrently(
  matchIds,
  route,
  concurrency = 8,
  saveFullJson = true,
  isCancelled = () => false,
  fetchSingle = fetchAndCacheSingleMatch
) {
  const resultsMap = {};
  let rateLimited = false;

  for (let i = 0; i < matchIds.length; i += concurrency) {
    if (rateLimited || isCancelled()) break;
    const batch = matchIds.slice(i, i + concurrency);
    await Promise.all(
      batch.map((matchId) => {
        if (rateLimited || isCancelled()) return Promise.resolve();
        return matchLimiter(async () => {
          if (rateLimited || isCancelled()) return;
          try {
            const data = await fetchSingle(matchId, route, saveFullJson);
            resultsMap[matchId] = data;
          } catch (err) {
            console.error(`Error fetching match ${matchId} from Riot:`, err.message);
            if (err.response && err.response.status === 429) {
              console.warn(`[Rate Limit Alert] Riot API returned 429. Pausing batch.`);
              rateLimited = true;
            }
          }
        });
      })
    );
  }
  return resultsMap;
}

// 2. Fetch Match History IDs and detailed Match Details - with Permanent Cache
app.get('/api/matches/:region/:puuid', async (req, res) => {
  const { region, puuid } = req.params;
  const { route } = getRegionSettings(region);
  const isBot = isBotRequest(req);
  const isCancelled = trackClientDisconnect(req, res);
  const start = parseInt(req.query.start || 0, 10); // Support pagination start index
  const rawCount = parseInt(req.query.count || 8, 10); // Default to 8 matches for speed
  // ponytail: bots only get up to 8 matches and never trigger deep 150-match Riot fetches that fill the 8.7GB VPS disk
  const count = isBot ? Math.min(rawCount, 8) : rawCount;
  const queue = req.query.queue; // 'ranked_solo', 'ranked_flex', 'aram', 'normal', 'all'
  const forceRefresh = isBot ? false : (req.query.refresh === 'true');
  const skipRanks = req.query.skipRanks === 'true';

  try {
    // ponytail: Bots never call Riot Match-V5 API; return cached matches from SQLite immediately without external calls
    if (isBot) {
      try {
        const cachedSeasonMatches = await db.all(
          `SELECT match_id FROM player_season_matches WHERE puuid = ? ORDER BY game_creation DESC LIMIT ?`,
          [puuid, count]
        );
        if (cachedSeasonMatches && cachedSeasonMatches.length > 0) {
          const ids = cachedSeasonMatches.map(r => r.match_id);
          const placeholders = ids.map(() => '?').join(',');
          const rows = await db.all(`SELECT match_id, match_data FROM matches WHERE match_id IN (${placeholders})`, ids);
          const map = {};
          rows.forEach(r => {
            try { map[r.match_id] = JSON.parse(r.match_data); } catch (e) {}
          });
          const list = ids.map(id => map[id]).filter(Boolean);
          if (list.length > 0) return res.json(list);
        }
      } catch (e) {}
      return res.json([]);
    }
    // Step A: Get match IDs from Riot API
    let matchIds = [];

    if (queue === 'aram') {
      const url450 = `https://${route}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=100&queue=450`;
      const url480 = `https://${route}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=100&queue=480`;
      
      const [res450, res480] = await Promise.all([
        axios.get(url450, getRiotHeaders()).catch(() => ({ data: [] })),
        axios.get(url480, getRiotHeaders()).catch(() => ({ data: [] }))
      ]);
      
      let combined = [...res450.data, ...res480.data];
      combined.sort((a, b) => {
        const numA = parseInt(a.split('_')[1] || '0', 10);
        const numB = parseInt(b.split('_')[1] || '0', 10);
        return numB - numA;
      });
      
      matchIds = combined.slice(start, start + count);
    } else {
      let currentStart = start;
      let remaining = count;

      while (remaining > 0) {
        if (isCancelled()) return;
        const fetchCount = Math.min(remaining, 100);
        let matchIdsUrl = `https://${route}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=${currentStart}&count=${fetchCount}`;
        
        if (queue === 'ranked_solo') {
          matchIdsUrl += '&queue=420';
        } else if (queue === 'ranked_flex') {
          matchIdsUrl += '&queue=440';
        } else if (queue === 'ranked_5s') {
          matchIdsUrl += '&queue=710';
        } else if (queue === 'normal') {
          matchIdsUrl += '&type=normal';
        }

        console.log(`Calling Riot Matches API: ${matchIdsUrl}`);
        const matchIdsResponse = await axios.get(matchIdsUrl, getRiotHeaders());
        const chunk = matchIdsResponse.data;
        
        if (!chunk || chunk.length === 0) break;

        matchIds = matchIds.concat(chunk);
        if (chunk.length < fetchCount) break;
        
        currentStart += chunk.length;
        remaining -= chunk.length;
      }
    }

    if (matchIds.length === 0) {
      return res.json([]);
    }

    // Step B: Find which match IDs are already cached in SQLite matches table (skip if forceRefresh)
    const cachedMatchesMap = {};
    if (!forceRefresh) {
      const placeholders = matchIds.map(() => '?').join(',');
      const cachedRows = await db.all(
        `SELECT match_id, match_data FROM matches WHERE match_id IN (${placeholders})`,
        matchIds
      );
      cachedRows.forEach(row => {
        cachedMatchesMap[row.match_id] = JSON.parse(row.match_data);
      });
    }

    // Backfill cached matches into player_season_matches so they also count toward season stats
    Object.values(cachedMatchesMap).forEach(m => {
      indexSeasonMatchParticipants(m).catch(() => {});
    });

    // Step C: Fetch details for each missing match ID concurrently (capped globally via matchLimiter)
    if (isCancelled()) return;
    const allMissMatchIds = matchIds.filter(id => !cachedMatchesMap[id]);
    const missMatchIds = isBot ? allMissMatchIds.slice(0, 2) : allMissMatchIds;

    let fetchedMap = {};
    if (missMatchIds.length > 0) {
      console.log(`[Cache Miss] Fetching ${missMatchIds.length} matches concurrently from Riot...`);
      fetchedMap = await fetchMatchesConcurrently(missMatchIds, route, 8, true, isCancelled);
    }

    if (isCancelled()) return;

    // Preserve exact chronological order from matchIds
    const neutralMatches = matchIds
      .map(id => cachedMatchesMap[id] || fetchedMap[id])
      .filter(Boolean);

    // Fetch ranks for all participants across matches to calculate average Elo (skip when skipRanks=true)
    let ranksMap = {};
    if (neutralMatches.length > 0 && !skipRanks && !isCancelled()) {
      const { platform } = getRegionSettings(region);
      const allMatchPuuids = [...new Set(neutralMatches.flatMap(m => m.participants.map(p => p.puuid)))];
      try {
        ranksMap = await resolvePlayerRanks(allMatchPuuids, platform, { isCancelled });
      } catch (err) {
        console.error('Failed to resolve player ranks for average Elo:', err.message);
      }
    }

    if (isCancelled()) return;

    // Step D: Map matches to include playerStats specific to the queried puuid
    const matchesWithPlayerStats = neutralMatches.map(m => {
      const player = m.participants.find(p => p.puuid === puuid);
      if (!player) return null;

      const teamKills = m.participants
        .filter(p => p.teamId === player.teamId)
        .reduce((acc, curr) => acc + curr.kills, 0);

      const killParticipation = teamKills > 0
        ? Math.round(((player.kills + player.assists) / teamKills) * 100)
        : 0;

      // Calculate average Elo
      const matchRanks = skipRanks ? [] : m.participants.map(p => ranksMap[p.puuid]).filter(Boolean);
      const averageElo = skipRanks ? null : calculateAverageElo(matchRanks);

      const participantsWithRanks = m.participants.map(p => ({
        ...p,
        rank: ranksMap[p.puuid] || { tier: 'UNRANKED', rank: '' }
      }));

      return {
        matchId: m.matchId,
        gameMode: m.gameMode,
        gameDuration: m.gameDuration,
        gameCreation: m.gameCreation,
        queueId: m.queueId,
        averageElo,
        playerStats: {
          win: player.win,
          championName: player.championName,
          champLevel: player.champLevel,
          kills: player.kills,
          deaths: player.deaths,
          assists: player.assists,
          kda: player.kda,
          cs: player.cs,
          csPerMin: player.csPerMin,
          goldEarned: player.goldEarned,
          killParticipation,
          items: player.items,
          summonerSpells: player.summonerSpells,
          perks: player.perks,
          role: player.role || '',
          damageDealt: player.damageDealt || 0,
          damageTaken: player.damageTaken || 0,
          pentakills: player.pentakills || 0,
          timeCCingOthers: player.timeCCingOthers || 0,
          totalHeal: player.totalHeal || 0,
          challenges: player.challenges || {}
        },
        participants: participantsWithRanks
      };
    }).filter(m => m !== null);

    if (isCancelled()) return;
    res.json(matchesWithPlayerStats);

    // Auto-prune old cache entries with cooldown to prevent SQLite from filling the 8.7GB disk
    if (missMatchIds.length > 0) {
      pruneDatabaseCache().catch(() => {});
    }

    // Index participants in background directory for autocompletion (do not await, skip for bots)
    if (neutralMatches.length > 0 && !isBot) {
      const allParticipants = neutralMatches.flatMap(m => m.participants);
      indexParticipants(allParticipants, region).then(() => {
        console.log(`[Directory Index] Successfully indexed ${allParticipants.length} participants in the background.`);
      }).catch(err => {
        console.error('Background participant indexing failed:', err.message);
      });
    }

  } catch (error) {
    console.error('Error fetching matches:', error.message);
    const status = error.response ? error.response.status : 500;
    res.status(status).json({ error: 'Failed to retrieve match history' });
  }
});

// In-memory TTL tracker for /api/season-stats to avoid re-polling Riot on repeated searches
const seasonSyncTimestamps = new Map();

// 2b. Fetch Full Season 2026 Ranked Stats (SoloQ + Flex + Ranked 5s) for a Player
app.get('/api/season-stats/:region/:puuid', async (req, res) => {
  const { region, puuid } = req.params;
  const { route } = getRegionSettings(region);
  if (isBotRequest(req)) {
    return res.json([]);
  }
  const isCancelled = trackClientDisconnect(req, res);

  try {
    const forceRefresh = req.query.refresh === 'true';
    const lastSync = seasonSyncTimestamps.get(puuid) || 0;
    const SYNC_TTL = 10 * 60 * 1000; // 10 minutes

    if (forceRefresh || (Date.now() - lastSync > SYNC_TTL)) {
      if (isCancelled()) return;
      // ponytail: fetch 1 page (latest 40) of standard ranked for role/streak stats + up to 100 Ranked 5s (queue=710) in parallel.
      // Full-year Solo/Flex champion pools are served by /api/season-champions in ~1.5s, so downloading 400 old SoloQ JSONs here was redundant blocking work.
      const [q710Res, rankedRes] = await Promise.all([
        axios.get(`https://${route}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?startTime=${SEASON_2026_START_SEC}&queue=710&start=0&count=100`, getRiotHeaders()).catch(() => ({ data: [] })),
        axios.get(`https://${route}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?startTime=${SEASON_2026_START_SEC}&type=ranked&start=0&count=35`, getRiotHeaders()).catch(() => ({ data: [] }))
      ]);

      const q710Ids = Array.isArray(q710Res.data) ? q710Res.data : [];
      const rankedIds = Array.isArray(rankedRes.data) ? rankedRes.data : [];
      const seasonMatchIds = [...new Set([...q710Ids, ...rankedIds])];

      if (seasonMatchIds.length > 0) {
        // 2. Check which match IDs are already in player_season_matches for this puuid
        const existingRows = await db.all(
          'SELECT match_id FROM player_season_matches WHERE puuid = ?',
          [puuid]
        );
        const indexedSet = new Set(existingRows.map(r => r.match_id));
        const missingForPlayer = seasonMatchIds.filter(id => !indexedSet.has(id));

        if (missingForPlayer.length > 0) {
          // 3. Check if any of missingForPlayer are already in full `matches` table
          const stillNeedRiot = [];
          for (let i = 0; i < missingForPlayer.length; i += 100) {
            const slice = missingForPlayer.slice(i, i + 100);
            const placeholders = slice.map(() => '?').join(',');
            const cachedFull = await db.all(
              `SELECT match_id, match_data FROM matches WHERE match_id IN (${placeholders})`,
              slice
            );
            const foundInFull = new Set();
            for (const row of cachedFull) {
              foundInFull.add(row.match_id);
              try {
                const parsed = JSON.parse(row.match_data);
                await indexSeasonMatchParticipants(parsed);
              } catch (e) {}
            }
            slice.forEach(id => {
              if (!foundInFull.has(id)) stillNeedRiot.push(id);
            });
          }

          // 4. Download remaining uncached season matches concurrently from Riot
          if (stillNeedRiot.length > 0 && !isCancelled()) {
            console.log(`[Season Sync] Downloading ${stillNeedRiot.length} season matches for ${puuid}...`);
            await fetchMatchesConcurrently(stillNeedRiot, route, 8, false, isCancelled);
            pruneDatabaseCache().catch(() => {});
          }
        }
      }
      if (!isCancelled()) {
        seasonSyncTimestamps.set(puuid, Date.now());
      }
    }

    if (isCancelled()) return;

    // 5. Return all season matches for this player ordered newest first
    const rows = await db.all(
      `SELECT match_id as matchId, queue_id as queueId, game_creation as gameCreation, game_duration as gameDuration,
              champion_name as championName, role, win, kills, deaths, assists, cs
       FROM player_season_matches
       WHERE puuid = ? AND game_creation >= ?
       ORDER BY game_creation DESC`,
      [puuid, SEASON_2026_START_MS]
    );

    const formatted = rows.map(r => ({
      matchId: r.matchId,
      gameMode: (r.queueId === 450 || r.queueId === 480) ? 'ARAM' : 'CLASSIC',
      gameDuration: r.gameDuration,
      gameCreation: r.gameCreation,
      queueId: r.queueId,
      playerStats: {
        win: r.win === 1,
        championName: r.championName,
        role: r.role || 'UTILITY',
        kills: r.kills,
        deaths: r.deaths,
        assists: r.assists,
        cs: r.cs,
        kda: r.deaths === 0 ? (r.kills + r.assists).toFixed(1) : ((r.kills + r.assists) / r.deaths).toFixed(1),
        csPerMin: (r.cs / Math.max(1, r.gameDuration / 60)).toFixed(1)
      },
      participants: []
    }));

    res.json(formatted);
  } catch (error) {
    console.error('Error in /api/season-stats:', error.message);
    const status = error.response ? error.response.status : 500;
    res.status(status).json({ error: 'Failed to retrieve season stats' });
  }
});

// Helper to extract `my_champion_stats` from OP.GG Next.js RSC stream
function extractOpggChampionStatsFromHtml(htmlStr) {
  if (!htmlStr || typeof htmlStr !== 'string') return [];
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g;
  let m;
  while ((m = re.exec(htmlStr)) !== null) {
    try {
      chunks.push(JSON.parse('"' + m[1] + '"'));
    } catch (e) {}
  }
  const combined = chunks.join('');
  const keyIdx = combined.indexOf('"my_champion_stats":[');
  if (keyIdx === -1) return [];

  const startBracket = combined.indexOf('[', keyIdx);
  let depth = 0, inStr = false, esc = false, endBracket = -1;
  for (let i = startBracket; i < combined.length; i++) {
    const ch = combined[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) { endBracket = i; break; }
      }
    }
  }
  if (endBracket === -1) return [];
  try {
    const arr = JSON.parse(combined.slice(startBracket, endBracket + 1));
    return arr.filter(c => c && c.id > 0 && c.play > 0).map(c => {
      const imgMatch = (c.image_url || '').match(/\/champion\/([^.?]+)\.png/);
      const ddragonName = imgMatch ? imgMatch[1] : c.name;
      return {
        name: ddragonName,
        games: c.play || 0,
        wins: c.win || 0,
        losses: c.lose || 0,
        wr: Math.round(c.win_rate || ((c.win / Math.max(1, c.play)) * 100)),
        kills: c.kda?.kill || 0,
        deaths: c.kda?.death || 0,
        assists: c.kda?.assist || 0,
        avgKills: Number(c.kda?.avg_kill || 0).toFixed(1),
        avgDeaths: Number(c.kda?.avg_death || 0).toFixed(1),
        avgAssists: Number(c.kda?.avg_assist || 0).toFixed(1),
        kdaVal: Number(c.kda?.kda || 0).toFixed(2),
        kdaRatio: Number(c.kda?.kda || 0).toFixed(1),
        cs: c.cs || 0,
        csMin: Number(c.cs_per_min || 0).toFixed(1),
        avgScore: Math.round((c.op_score || 6) * 10)
      };
    });
  } catch (e) {
    return [];
  }
}

// 2c. Full Season 2026 Champion Aggregates (includes pre-retention split games from OP.GG SSR)
app.get('/api/season-champions/:region/:puuid', async (req, res) => {
  const { region, puuid } = req.params;
  if (isBotRequest(req)) {
    return res.json({ all: [], solo: [], flex: [] });
  }
  const isCancelled = trackClientDisconnect(req, res);

  try {
    const CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours
    const forceRefresh = req.query.refresh === 'true';
    if (!forceRefresh) {
      const cached = await db.get('SELECT champions_json, cached_at FROM player_season_champions WHERE puuid = ?', [puuid]);
      if (cached && cached.champions_json && (Date.now() - cached.cached_at < CACHE_TTL)) {
        return res.json(JSON.parse(cached.champions_json));
      }
    }

    let gameName = req.query.gameName;
    let tagLine = req.query.tagLine;
    if (!gameName || !tagLine) {
      const dirRow = await db.get('SELECT game_name, tag_line FROM summoner_directory WHERE puuid = ?', [puuid]);
      if (dirRow) {
        gameName = dirRow.game_name;
        tagLine = dirRow.tag_line;
      }
    }

    if (!gameName || !tagLine) {
      return res.json({ all: [], solo: [], flex: [] });
    }
    if (isCancelled()) return;

    const opggRegion = region.toLowerCase();
    const encodedRiotId = `${encodeURIComponent(gameName.trim())}-${encodeURIComponent(tagLine.trim())}`;
    const baseUrl = `https://www.op.gg/summoners/${opggRegion}/${encodedRiotId}/champions`;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9'
    };

    const [allRes, soloRes, flexRes] = await Promise.all([
      axios.get(baseUrl, { headers, timeout: 8000 }).catch(() => ({ data: '' })),
      axios.get(`${baseUrl}?queue_type=SOLORANKED`, { headers, timeout: 8000 }).catch(() => ({ data: '' })),
      axios.get(`${baseUrl}?queue_type=FLEXRANKED`, { headers, timeout: 8000 }).catch(() => ({ data: '' }))
    ]);

    if (isCancelled()) return;

    const payload = {
      all: extractOpggChampionStatsFromHtml(allRes.data),
      solo: extractOpggChampionStatsFromHtml(soloRes.data),
      flex: extractOpggChampionStatsFromHtml(flexRes.data)
    };

    if (payload.all.length > 0 || payload.solo.length > 0) {
      await db.run(
        'INSERT OR REPLACE INTO player_season_champions (puuid, champions_json, cached_at) VALUES (?, ?, ?)',
        [puuid, JSON.stringify(payload), Date.now()]
      ).catch((err) => {
        console.error(`[Season Champions] Insert failed (${err.code || 'ERR'}):`, err.message);
      });
    }

    res.json(payload);
  } catch (err) {
    console.error('Error in /api/season-champions:', err.message);
    res.json({ all: [], solo: [], flex: [] });
  }
});

// 3. Search summoners in directory (autocomplete)
app.get('/api/summoner-directory/search', async (req, res) => {
  const { region, q } = req.query;
  if (!q || q.trim().length < 2) {
    return res.json([]);
  }

  const cleanRegion = region ? region.toLowerCase() : 'euw';
  const queryPattern = `${q.trim()}%`; // starts with

  try {
    const rows = await db.all(
      'SELECT game_name, tag_line, region FROM summoner_directory WHERE region = ? AND game_name LIKE ? LIMIT 5',
      [cleanRegion, queryPattern]
    );
    res.json(rows);
  } catch (error) {
    console.error('Error searching summoner directory:', error.message);
    res.status(500).json({ error: 'Search failed' });
  }
});

// 4. Generate dynamic capped sitemap for SEO (High quality profiles only, capped at 2500 to avoid scraper amplification)
app.get('/api/sitemap.xml', async (req, res) => {
  const MAX_SITEMAP_PROFILES = 2500;

  try {
    const qualityFilter = `
      (
        puuid IN (SELECT puuid FROM summoners)
        OR puuid IN (SELECT puuid FROM player_ranks WHERE solo_tier IS NOT NULL AND solo_tier != 'UNRANKED')
        OR puuid IN (SELECT puuid FROM player_season_matches GROUP BY puuid HAVING COUNT(match_id) >= 3)
      )
      AND game_name IS NOT NULL AND TRIM(game_name) != ''
      AND tag_line IS NOT NULL AND TRIM(tag_line) != ''
    `;

    const rows = await db.all(`
      SELECT
        TRIM(game_name) as game_name,
        TRIM(tag_line) as tag_line,
        LOWER(TRIM(region)) as region
      FROM summoner_directory
      WHERE ${qualityFilter}
      GROUP BY LOWER(TRIM(game_name)), LOWER(TRIM(tag_line))
      ORDER BY MAX(rowid) DESC
      LIMIT ?
    `, [MAX_SITEMAP_PROFILES]);
    
    const todayStr = new Date().toISOString().split('T')[0];
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
    xml += `  <url>\n    <loc>https://tracker.chupachotas.es/</loc>\n    <lastmod>${todayStr}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>\n`;
    
    rows.forEach(row => {
      if (!row.game_name || !row.tag_line) return;
      const cleanName = row.game_name.trim();
      const cleanTag = row.tag_line.trim();
      if (!cleanName || !cleanTag) return;
      const encodedName = encodeURIComponent(cleanName);
      const encodedTag = encodeURIComponent(cleanTag);
      const reg = row.region || 'euw';
      xml += `  <url>\n    <loc>https://tracker.chupachotas.es/${reg}/${encodedName}-${encodedTag}</loc>\n    <lastmod>${todayStr}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>\n`;
    });
    
    xml += `</urlset>`;
    
    res.header('Content-Type', 'application/xml');
    res.send(xml);
  } catch (error) {
    console.error('Error generating sitemap:', error.message);
    res.status(500).send('Error generating sitemap');
  }
});

// soloq_challenge integration helper and endpoint
const TIER_BASE_LP = {
  'IRON': 0,
  'BRONZE': 400,
  'SILVER': 800,
  'GOLD': 1200,
  'PLATINUM': 1600,
  'EMERALD': 2000,
  'DIAMOND': 2400,
  'MASTER': 2800,
  'GRANDMASTER': 2800,
  'CHALLENGER': 2800
};

const DIVISION_LP = {
  'IV': 0,
  'III': 100,
  'II': 200,
  'I': 300
};

function getPlayerGlobalLp(tier, rank, lp) {
  const normTier = (tier || 'UNRANKED').toUpperCase();
  const normRank = (rank || '').toUpperCase();
  const base = TIER_BASE_LP[normTier] || 0;
  
  if (['MASTER', 'GRANDMASTER', 'CHALLENGER'].includes(normTier)) {
    return base + (lp || 0);
  }
  
  const divLp = DIVISION_LP[normRank] || 0;
  return base + divLp + (lp || 0);
}

function getChallengePlayers({ strict = false } = {}) {
  if (!challengeDb || !challengeDbConnected) {
    if (strict) return Promise.reject(new Error('soloq_challenge database is not connected'));
    return Promise.resolve([]);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (strict) reject(new Error('soloq_challenge query timed out'));
      else resolve([]);
    }, 500);
    challengeDb.all(
      'SELECT id, gameName, tagLine, alias, puuid, profileIconId, tier, rank, leaguePoints, wins, losses FROM Player',
      [],
      (err, rows) => {
        clearTimeout(timer);
        if (err) {
          if (strict) reject(err);
          else resolve([]);
        } else {
          resolve(rows || []);
        }
      }
    );
  });
}

app.get('/api/challenge/players', async (req, res) => {
  try {
    const players = await getChallengePlayers();
    
    // Calculate global LP and sort descendently
    const sortedPlayers = players.map(p => {
      const globalLp = getPlayerGlobalLp(p.tier, p.rank, p.leaguePoints);
      return { ...p, globalLp };
    }).sort((a, b) => b.globalLp - a.globalLp);
    
    res.json(sortedPlayers);
  } catch (error) {
    console.error('Failed to fetch challenge players:', error.message);
    res.status(500).json({ error: 'Failed to fetch challenge players from soloq_challenge database' });
  }
});


const BOT_QUEUE_NAMES = {
  420: 'Ranked Solo/Duo',
  440: 'Ranked Flex',
  450: 'ARAM',
  400: 'Normal Draft',
  430: 'Normal Blind',
  490: 'Quickplay',
  700: 'Clash',
  1700: 'Arena'
};

function getTemplateHtml() {
  const candidates = [
    '/var/www/tracker/index.html',
    path.resolve(__dirname, '../frontend/dist/index.html'),
    path.resolve(__dirname, '../frontend/index.html')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return '<!doctype html><html lang="es"><head><meta charset="UTF-8"><title>Chupachotas Tracker</title></head><body><div id="root"></div></body></html>';
}

app.get('/api/bot-seo/:region/:gameName/:tagLine', async (req, res) => {
  const { region, gameName, tagLine } = req.params;
  const cleanRegion = (region || 'euw').trim().toLowerCase();
  const cleanGameName = (gameName || '').trim();
  const cleanTagLine = (tagLine || '').trim();

  if (!cleanGameName || !cleanTagLine) {
    let html = getTemplateHtml();
    html = html.replace(/<script\s+type="module"[^>]*>[\s\S]*?<\/script>/gi, '');
    html = html.replace(/<link\s+rel="modulepreload"[^>]*>/gi, '');
    html = html.replace(/<link\s+rel="canonical"[^>]*>/gi, '');
    html = html.replace(/<title>.*?<\/title>/i, '<title>Invocador no encontrado - Chupachotas Tracker</title>');
    html = html.replace('</head>', '\n    <meta name="robots" content="noindex, follow" />\n  </head>');
    return res.status(404).send(html);
  }

  try {
    // 1. Try local SQLite first (summoners table or summoner_directory + player_ranks) — 0 Riot API calls!
    let summoner = await getLocalSummonerFallback(cleanRegion, cleanGameName, cleanTagLine);

    // 2. Only if completely unknown locally, query /api/summoner
    if (!summoner) {
      const summonerRes = await axios.get(`http://localhost:${PORT}/api/summoner/${cleanRegion}/${encodeURIComponent(cleanGameName)}/${encodeURIComponent(cleanTagLine)}`);
      summoner = summonerRes.data;
    }

    if (!summoner) {
      throw new Error('Summoner not found');
    }

    const officialName = (summoner.gameName || cleanGameName).trim();
    const officialTag = (summoner.tagLine || cleanTagLine).trim();
    const level = summoner.summonerLevel || 30;
    const solo = summoner.ranks?.solo;
    const flex = summoner.ranks?.flex;
    const rankText = solo
      ? `${solo.tier} ${solo.rank} (${solo.leaguePoints || 0} LP, ${solo.wins || 0}W/${solo.losses || 0}L - ${solo.winRate || 50}% WR)`
      : 'Unranked / Clasificatorias en curso';
    const flexText = flex
      ? `${flex.tier} ${flex.rank} (${flex.leaguePoints || 0} LP)`
      : 'Unranked';

    const title = `${officialName}#${officialTag} (${cleanRegion.toUpperCase()}) - LoL Stats, MMR & Historial - Chupachotas Tracker`;
    const desc = `Consulta las estadísticas de ${officialName}#${officialTag} en League of Legends (${cleanRegion.toUpperCase()}, Nivel ${level}, Rango SoloQ: ${rankText}). Match history, KDA, winrate, campeones y MMR en tiempo real.`;
    const avatarUrl = `https://ddragon.leagueoflegends.com/cdn/14.20.1/img/profileicon/${summoner.profileIconId || 29}.png`;
    const canonical = `https://tracker.chupachotas.es/${cleanRegion}/${encodeURIComponent(officialName)}-${encodeURIComponent(officialTag)}`;

    // Query recent matches for this summoner to build rich HTML content
    let matchRows = [];
    if (summoner.puuid) {
      try {
        matchRows = await db.all(
          `SELECT match_id, queue_id, champion_name, role, win, kills, deaths, assists, cs, game_creation, game_duration
           FROM player_season_matches
           WHERE puuid = ?
           ORDER BY game_creation DESC
           LIMIT 8`,
          [summoner.puuid]
        );
      } catch (e) {}
    }

    let matchHistoryHtml = '';
    if (matchRows && matchRows.length > 0) {
      const tableRows = matchRows.map(m => {
        const queueName = BOT_QUEUE_NAMES[m.queue_id] || 'Partida';
        const outcomeText = m.win === 1 ? 'Victoria' : 'Derrota';
        const outcomeColor = m.win === 1 ? '#4ade80' : '#f87171';
        const kda = m.deaths === 0 ? (m.kills + m.assists).toFixed(1) : ((m.kills + m.assists) / m.deaths).toFixed(1);
        const dateStr = m.game_creation ? new Date(m.game_creation).toISOString().split('T')[0] : '';
        const durMin = m.game_duration ? Math.round(m.game_duration / 60) : 20;
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #334155;"><strong>${queueName}</strong><br /><small style="color:#94a3b8;">${dateStr}</small></td>
          <td style="padding:10px 12px;border-bottom:1px solid #334155;">${m.champion_name} <small style="color:#94a3b8;">(${m.role || 'ROLE'})</small></td>
          <td style="padding:10px 12px;border-bottom:1px solid #334155;color:${outcomeColor};font-weight:bold;">${outcomeText}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #334155;">${m.kills}/${m.deaths}/${m.assists} <small style="color:#94a3b8;">(${kda} KDA)</small></td>
          <td style="padding:10px 12px;border-bottom:1px solid #334155;">${m.cs} CS <small style="color:#94a3b8;">(${durMin} min)</small></td>
        </tr>`;
      }).join('');

      matchHistoryHtml = `
        <section style="margin-top:2rem;">
          <h2 style="font-size:1.4rem;margin-bottom:1rem;color:#38bdf8;">Historial de Partidas Recientes</h2>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;text-align:left;font-size:0.95rem;background:#1e293b;border-radius:8px;">
              <thead>
                <tr style="border-bottom:2px solid #475569;color:#94a3b8;">
                  <th style="padding:10px 12px;">Modo</th>
                  <th style="padding:10px 12px;">Campeón</th>
                  <th style="padding:10px 12px;">Resultado</th>
                  <th style="padding:10px 12px;">KDA</th>
                  <th style="padding:10px 12px;">CS / Duración</th>
                </tr>
              </thead>
              <tbody>
                ${tableRows}
              </tbody>
            </table>
          </div>
        </section>
      `;
    }

    const lastMatchHtml = summoner.lastMatchSummary
      ? `<li><strong>Última partida registrada:</strong> ${summoner.lastMatchSummary.championName} (${summoner.lastMatchSummary.kda} - ${summoner.lastMatchSummary.win ? 'Victoria' : 'Derrota'})</li>`
      : '';

    const ssrBody = `<div id="root">
      <main style="max-width:960px;margin:2rem auto;padding:1.5rem;color:#e2e8f0;font-family:sans-serif;">
        <header style="display:flex;align-items:center;gap:1.5rem;margin-bottom:2rem;padding-bottom:1.5rem;border-bottom:1px solid #334155;">
          <img src="${avatarUrl}" alt="${officialName}" width="80" height="80" style="border-radius:16px;border:2px solid #00d2ff;" />
          <div>
            <h1 style="margin:0 0 0.5rem 0;font-size:2rem;color:#f8fafc;">${officialName}#${officialTag} <span style="font-size:1rem;color:#94a3b8;">(${cleanRegion.toUpperCase()})</span></h1>
            <p style="margin:0;color:#94a3b8;">Nivel ${level} &bull; SoloQ: <strong style="color:#38bdf8;">${rankText}</strong></p>
          </div>
        </header>

        <section style="background:#1e293b;padding:1.25rem;border-radius:8px;margin-bottom:2rem;">
          <h2 style="font-size:1.3rem;margin-top:0;color:#f8fafc;">Resumen de Clasificatorias y Estadísticas</h2>
          <ul style="line-height:1.8;padding-left:1.2rem;margin-bottom:0;">
            <li><strong>Invocador (Riot ID):</strong> ${officialName}#${officialTag}</li>
            <li><strong>Región:</strong> ${cleanRegion.toUpperCase()}</li>
            <li><strong>Nivel de Invocador:</strong> ${level}</li>
            <li><strong>Clasificatoria Solo/Dúo:</strong> ${rankText}</li>
            <li><strong>Clasificatoria Flexible:</strong> ${flexText}</li>
            ${lastMatchHtml}
          </ul>
        </section>

        ${matchHistoryHtml}

        <section style="margin-top:2rem;color:#94a3b8;font-size:0.9rem;border-top:1px solid #334155;padding-top:1.5rem;">
          <p>Análisis en tiempo real de League of Legends para ${officialName}#${officialTag} en el servidor ${cleanRegion.toUpperCase()}. Seguimiento de MMR, KDA, winrate, campeones principales e historial de partidas en Chupachotas Tracker.</p>
        </section>
      </main>
    </div>`;

    const structuredData = {
      "@context": "https://schema.org",
      "@type": "ProfilePage",
      "mainEntity": {
        "@type": "Person",
        "name": `${officialName}#${officialTag}`,
        "identifier": summoner.puuid || '',
        "description": desc,
        "image": avatarUrl
      }
    };
    const jsonLdScript = `\n    <script type="application/ld+json">\n${JSON.stringify(structuredData, null, 2)}\n    </script>\n`;

    let html = getTemplateHtml();

    // Critical: Strip ALL client JS script bundles and modulepreloads so Googlebot's Chromium WRS does NOT wipe out SSR HTML!
    html = html.replace(/<script\s+type="module"[^>]*>[\s\S]*?<\/script>/gi, '');
    html = html.replace(/<link\s+rel="modulepreload"[^>]*>/gi, '');
    html = html.replace(/<link\s+rel="canonical"[^>]*>/gi, '');

    html = html.replace(/<title>.*?<\/title>/i, `<title>${title}</title>`);
    html = html.replace(/<meta name="description" content="[^"]*">/i, `<meta name="description" content="${desc}">`);
    html = html.replace(/<meta property="og:title" content="[^"]*">/i, `<meta property="og:title" content="${title}">`);
    html = html.replace(/<meta property="og:description" content="[^"]*">/i, `<meta property="og:description" content="${desc}">`);

    // Determine whether this is a rich, high-quality profile worthy of Google indexing
    // Profiles that are unranked, never searched, and have < 3 matches are ghost participants.
    // They get <meta name="robots" content="noindex, follow" /> so Google never flags them as Thin Content ("Crawled - currently not indexed").
    let isSearched = false;
    if (summoner.puuid) {
      const searchedRow = await db.get('SELECT 1 FROM summoners WHERE puuid = ?', [summoner.puuid]).catch(() => null);
      if (searchedRow) isSearched = true;
    }
    const isRanked = solo && solo.tier && solo.tier !== 'UNRANKED';
    const hasMultipleMatches = matchRows && matchRows.length >= 3;
    const isIndexable = isSearched || isRanked || hasMultipleMatches;

    const robotsTag = isIndexable
      ? '<meta name="robots" content="index, follow" />'
      : '<meta name="robots" content="noindex, follow" />';

    const injectedTags = `
    ${robotsTag}
    <meta property="og:image" content="${avatarUrl}">
    <meta name="twitter:image" content="${avatarUrl}">
    <link rel="canonical" href="${canonical}" />
    ${jsonLdScript}
  </head>`;
    html = html.replace('</head>', injectedTags);
    html = html.replace('<div id="root"></div>', ssrBody);

    res.send(html);
  } catch (error) {
    const status = error.response ? error.response.status : 500;
    try {
      let html = getTemplateHtml();

      // Critical: Strip scripts for bot error responses as well
      html = html.replace(/<script\s+type="module"[^>]*>[\s\S]*?<\/script>/gi, '');
      html = html.replace(/<link\s+rel="modulepreload"[^>]*>/gi, '');
      html = html.replace(/<link\s+rel="canonical"[^>]*>/gi, '');

      // If Riot API is rate-limited (429) or temporary error (5xx), return 503 with Retry-After so Googlebot retries later instead of marking Soft 404 / 404
      if (status === 429 || status >= 500) {
        res.set('Retry-After', '120');
        return res.status(503).send(html);
      }
      const notFoundTitle = 'Invocador no encontrado - Chupachotas Tracker';
      html = html.replace(/<title>.*?<\/title>/i, '<title>' + notFoundTitle + '</title>');
      const noindexTags = '\n    <meta name="robots" content="noindex, follow" />\n  </head>';
      html = html.replace('</head>', noindexTags);

      const notFoundBody = `<div id="root">
        <main style="max-width:800px;margin:3rem auto;padding:2rem;color:#e2e8f0;font-family:sans-serif;text-align:center;">
          <h1 style="font-size:2rem;margin-bottom:1rem;color:#f87171;">410 - Invocador no encontrado o eliminado</h1>
          <p style="font-size:1.1rem;line-height:1.6;color:#94a3b8;">
            El invocador <strong>${cleanGameName}#${cleanTagLine}</strong> no existe o ya no tiene partidas registradas en el servidor <strong>${cleanRegion.toUpperCase()}</strong>.
          </p>
          <p style="margin-top:2rem;">
            <a href="https://tracker.chupachotas.es" style="color:#00d2ff;text-decoration:none;">&larr; Volver a Chupachotas Tracker</a>
          </p>
        </main>
      </div>`;
      html = html.replace('<div id="root"></div>', notFoundBody);

      // Return HTTP 410 Gone for dead/non-existent profiles so Googlebot purges them permanently from index and crawl queue
      res.status(410).send(html);
    } catch (e) {
      res.status(status === 404 ? 410 : 503).send('Unavailable');
    }
  }
});

if (require.main === module) {
  if (process.argv.includes('--dry-run')) {
    (async () => {
      await new Promise(r => setTimeout(r, 400));
      const res = await pruneDatabaseCache(true, { dryRun: true });
      if (!res || res.aborted) {
        console.error('Prune --dry-run aborted:', res?.error || 'unknown error');
        process.exit(1);
      }
      console.log(`Protected PUUIDs loaded: ${res.protectedPuuidsCount}`);
      for (const t of res.tables) {
        console.log(
          `${t.table.padEnd(24)} total=${String(t.total).padStart(7)}  keepLimit=${String(t.keepLimit).padStart(6)}  deletable=${String(t.deletable).padStart(6)}  protectedTotal=${String(t.protectedTotal).padStart(5)}  protectedBelowCutoff=${String(t.protectedBelowCutoff).padStart(5)}`
        );
      }
      process.exit(0);
    })().catch((err) => {
      console.error('Prune --dry-run failed:', err);
      process.exit(1);
    });
  } else {
    app.listen(PORT, () => {
      console.log(`Backend server running on http://localhost:${PORT}`);
    });
  }
}

module.exports = {
  app,
  extractOpggChampionStatsFromHtml,
  parseRetryAfterMs,
  isLeagueCircuitOpen,
  tripLeagueCircuit,
  resetLeagueCircuit,
  BOT_UA_REGEX,
  resolvePlayerRanks,
  fetchMatchesConcurrently,
  loadProtectedPuuidsFile,
  getProtectedPuuids,
  pruneTableToLimit,
  inspectTablePrune,
  pruneDatabaseCache,
  getConsecutivePruneAborts,
  resetConsecutivePruneAborts,
  trackClientDisconnect,
  createConcurrencyLimiter,
  leagueLimiter
};
