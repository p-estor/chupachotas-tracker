const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const http = require('http');
const sqlite3 = require('sqlite3');
const axios = require('axios');

// Isolation: no backend/.env, no real database.sqlite and no network beyond 127.0.0.1
require('dotenv').config = () => ({});
process.env.RIOT_API_KEY = 'test-key';
const realDbUsed = () => { throw new Error('Tests must not use the real database'); };
require.cache[require.resolve('./db')] = {
  id: require.resolve('./db'), filename: require.resolve('./db'), loaded: true,
  exports: { run: realDbUsed, get: realDbUsed, all: realDbUsed }
};
axios.interceptors.request.use((config) => {
  if (new URL(config.url).hostname !== '127.0.0.1') throw new Error('Tests must not use the network');
  return config;
});

const {
  parseRetryAfterMs,
  isLeagueCircuitOpen,
  tripLeagueCircuit,
  resetLeagueCircuit,
  BOT_UA_REGEX,
  resolvePlayerRanks,
  fetchMatchesConcurrently,
  fetchChallengeParticipants,
  getProtectedPuuids,
  pruneTableToLimit,
  pruneDatabaseCache,
  getConsecutivePruneAborts,
  resetConsecutivePruneAborts,
  trackClientDisconnect,
  createConcurrencyLimiter
} = require('./server');

(async () => {
  // 1. parseRetryAfterMs: default, valid, lower clamp, upper clamp
  assert.strictEqual(parseRetryAfterMs(undefined), 30000);
  assert.strictEqual(parseRetryAfterMs({}), 30000);
  assert.strictEqual(parseRetryAfterMs({ 'retry-after': 'abc' }), 30000);
  assert.strictEqual(parseRetryAfterMs({ 'retry-after': '0' }), 30000);
  assert.strictEqual(parseRetryAfterMs({ 'retry-after': '45' }), 45000);
  assert.strictEqual(parseRetryAfterMs({ 'Retry-After': '2' }), 10000);
  assert.strictEqual(parseRetryAfterMs({ 'retry-after': '300' }), 120000);

  // 2. tripLeagueCircuit ignores 404/400/500 and opens on 429/503/504
  resetLeagueCircuit();
  assert.strictEqual(isLeagueCircuitOpen(1000), false);
  assert.strictEqual(tripLeagueCircuit({ response: { status: 404 } }, 1000), false);
  assert.strictEqual(isLeagueCircuitOpen(1000), false);
  assert.strictEqual(tripLeagueCircuit({ response: { status: 400 } }, 1000), false);
  assert.strictEqual(isLeagueCircuitOpen(1000), false);

  assert.strictEqual(
    tripLeagueCircuit({ response: { status: 429, headers: { 'retry-after': '45' } } }, 1000),
    true
  );
  assert.strictEqual(isLeagueCircuitOpen(1000), true);
  assert.strictEqual(isLeagueCircuitOpen(45999), true);
  assert.strictEqual(isLeagueCircuitOpen(46000), false);

  resetLeagueCircuit();
  assert.strictEqual(
    tripLeagueCircuit({ response: { status: 504, headers: { 'retry-after': '120' } } }, 5000),
    true
  );
  assert.strictEqual(isLeagueCircuitOpen(124999), true);
  assert.strictEqual(isLeagueCircuitOpen(125000), false);

  resetLeagueCircuit();
  assert.strictEqual(tripLeagueCircuit({ response: { status: 503, headers: {} } }, 2000), true);
  assert.strictEqual(isLeagueCircuitOpen(31999), true);
  assert.strictEqual(isLeagueCircuitOpen(32000), false);
  resetLeagueCircuit();

  // 3. BOT_UA_REGEX: matches crawlers/AI bots/headless runners, ignores regular browsers
  const botAgents = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X) AppleWebKit/537.36 (compatible; GoogleOther)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0)',
    'Mozilla/5.0 (compatible; ExaSearchBot/1.0; +https://crawler.exa.ai/)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.0)',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/128.0.0.0 Safari/537.36'
  ];
  for (const ua of botAgents) {
    assert.strictEqual(BOT_UA_REGEX.test(ua), true, `Expected bot UA match for: ${ua}`);
  }

  const browserAgents = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  ];
  for (const ua of browserAgents) {
    assert.strictEqual(BOT_UA_REGEX.test(ua), false, `Did not expect bot UA match for: ${ua}`);
  }

  // PRUEBA 1: Breaker + Elo Resolver (open circuit skips HTTP, concurrent callers serialized -> 1 total 429)
  {
    const mockDb = {
      all: async () => [{ puuid: 'p1', solo_tier: 'GOLD', solo_rank: 'II', cached_at: 1 }],
      run: async () => ({})
    };

    // 1a. Open breaker blocks all Riot calls and uses stale/UNRANKED fallback
    resetLeagueCircuit();
    tripLeagueCircuit({ response: { status: 429, headers: { 'retry-after': '30' } } });
    let callsWhenOpen = 0;
    const resOpen = await resolvePlayerRanks(['p1', 'p2', 'p3'], 'euw1', {
      httpGet: async () => { callsWhenOpen++; return { data: [] }; },
      dbClient: mockDb,
      delayMs: 0
    });
    assert.strictEqual(callsWhenOpen, 0, 'Expected 0 HTTP calls while circuit breaker is open');
    assert.deepStrictEqual(resOpen.p1, { tier: 'GOLD', rank: 'II' });
    assert.deepStrictEqual(resOpen.p2, { tier: 'UNRANKED', rank: '' });

    // 1b. 3 concurrent resolvePlayerRanks calls when closed: first 429 opens breaker and stops all 3
    resetLeagueCircuit();
    let concurrentCalls = 0;
    const rejectingHttpGet = async () => {
      concurrentCalls++;
      await new Promise(r => setTimeout(r, 15));
      const err = new Error('Request failed with status code 429');
      err.response = { status: 429, headers: { 'retry-after': '30' } };
      throw err;
    };
    await Promise.all([
      resolvePlayerRanks(['a1', 'a2', 'a3'], 'euw1', { httpGet: rejectingHttpGet, dbClient: { all: async () => [], run: async () => ({}) }, delayMs: 0 }),
      resolvePlayerRanks(['b1', 'b2', 'b3'], 'euw1', { httpGet: rejectingHttpGet, dbClient: { all: async () => [], run: async () => ({}) }, delayMs: 0 }),
      resolvePlayerRanks(['c1', 'c2', 'c3'], 'euw1', { httpGet: rejectingHttpGet, dbClient: { all: async () => [], run: async () => ({}) }, delayMs: 0 })
    ]);
    assert.strictEqual(concurrentCalls, 1, `Expected exactly 1 HTTP call across 3 concurrent callers, got ${concurrentCalls}`);
    assert.strictEqual(isLeagueCircuitOpen(), true, 'Expected circuit breaker to remain open after 429');
    resetLeagueCircuit();
  }

  // PRUEBA 2: Disconnect / 499 cuts match loop without aborting in-flight call
  {
    let cancelled = false;
    let started = [];
    let completed = [];
    const results = await fetchMatchesConcurrently(
      ['m1', 'm2', 'm3', 'm4', 'm5'],
      'europe',
      1,
      false,
      () => cancelled,
      async (matchId) => {
        started.push(matchId);
        // Client disconnects mid-flight during m1; m1 still finishes cleanly, m2..m5 never start
        cancelled = true;
        await new Promise(r => setTimeout(r, 5));
        completed.push(matchId);
        return { matchId };
      }
    );
    assert.deepStrictEqual(started, ['m1']);
    assert.deepStrictEqual(completed, ['m1']);
    assert.ok(results.m1);

    // trackClientDisconnect unit check
    const req1 = new EventEmitter();
    const res1 = new EventEmitter();
    res1.writableEnded = false;
    const isDisc1 = trackClientDisconnect(req1, res1);
    assert.strictEqual(isDisc1(), false);
    res1.emit('close');
    assert.strictEqual(isDisc1(), true);

    const req2 = new EventEmitter();
    const res2 = new EventEmitter();
    res2.writableEnded = true;
    const isDisc2 = trackClientDisconnect(req2, res2);
    res2.emit('close');
    assert.strictEqual(isDisc2(), false);
  }

  // PRUEBA 3: Protected PUUIDs (file + SoloQ Challenge) survive pruneDatabaseCache
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-prune-test-'));
    const tmpDbPath = path.join(tmpDir, 'test.sqlite');
    const tmpProtectedPath = path.join(tmpDir, 'protected-puuids.json');
    fs.writeFileSync(tmpProtectedPath, JSON.stringify({ puuids: ['protected-file-puuid'] }), 'utf8');

    const rawDb = new sqlite3.Database(tmpDbPath);
    const dbClient = {
      run(sql, params = []) {
        return new Promise((resolve, reject) => {
          rawDb.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
          });
        });
      },
      get(sql, params = []) {
        return new Promise((resolve, reject) => {
          rawDb.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
          });
        });
      },
      all(sql, params = []) {
        return new Promise((resolve, reject) => {
          rawDb.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows);
          });
        });
      }
    };

    try {
      await dbClient.run('PRAGMA auto_vacuum = INCREMENTAL');
      await dbClient.run('CREATE TABLE matches (match_id TEXT PRIMARY KEY, match_data TEXT)');
      await dbClient.run('CREATE TABLE summoners (riot_id TEXT PRIMARY KEY, puuid TEXT, summoner_data TEXT, cached_at INTEGER)');
      await dbClient.run('CREATE TABLE summoner_directory (riot_id TEXT PRIMARY KEY, game_name TEXT, tag_line TEXT, puuid TEXT, region TEXT)');
      await dbClient.run('CREATE TABLE player_ranks (puuid TEXT PRIMARY KEY, solo_tier TEXT, solo_rank TEXT, cached_at INTEGER)');
      await dbClient.run('CREATE TABLE player_season_matches (puuid TEXT, match_id TEXT, queue_id INTEGER, game_creation INTEGER, game_duration INTEGER, champion_name TEXT, role TEXT, win INTEGER, kills INTEGER, deaths INTEGER, assists INTEGER, cs INTEGER, PRIMARY KEY (puuid, match_id))');
      await dbClient.run('CREATE TABLE player_season_champions (puuid TEXT PRIMARY KEY, champions_json TEXT, cached_at INTEGER)');

      const veryOld = Date.now() - 90 * 24 * 60 * 60 * 1000;
      const protectedFile = 'protected-file-puuid';
      const protectedChallenge = 'protected-challenge-puuid';
      const unprotectedOld = 'unprotected-old-puuid';

      // Insert old protected + unprotected rows FIRST (lowest rowids, well below 8000+ cutoff)
      await dbClient.run('INSERT INTO matches VALUES (?, ?)', ['M_PROT_FILE', '{}']);
      await dbClient.run('INSERT INTO matches VALUES (?, ?)', ['M_PROT_CHAL', '{}']);
      await dbClient.run('INSERT INTO matches VALUES (?, ?)', ['M_OLD_UNPROT', '{}']);

      await dbClient.run('INSERT INTO player_season_matches VALUES (?, ?, 420, 1, 1000, "Ahri", "MIDDLE", 1, 5, 1, 5, 150)', [protectedFile, 'M_PROT_FILE']);
      await dbClient.run('INSERT INTO player_season_matches VALUES (?, ?, 420, 1, 1000, "Jinx", "BOTTOM", 1, 5, 1, 5, 150)', [protectedChallenge, 'M_PROT_CHAL']);
      await dbClient.run('INSERT INTO player_season_matches VALUES (?, ?, 420, 1, 1000, "Lux", "UTILITY", 0, 1, 5, 2, 30)', [unprotectedOld, 'M_OLD_UNPROT']);

      await dbClient.run('INSERT INTO summoners VALUES (?, ?, "{}", ?)', ['euw:file:1', protectedFile, veryOld]);
      await dbClient.run('INSERT INTO summoners VALUES (?, ?, "{}", ?)', ['euw:chal:1', protectedChallenge, veryOld]);
      await dbClient.run('INSERT INTO summoners VALUES (?, ?, "{}", ?)', ['euw:old:1', unprotectedOld, veryOld]);

      await dbClient.run('INSERT INTO summoner_directory VALUES (?, "File", "1", ?, "euw")', ['euw:file:1', protectedFile]);
      await dbClient.run('INSERT INTO summoner_directory VALUES (?, "Chal", "1", ?, "euw")', ['euw:chal:1', protectedChallenge]);
      await dbClient.run('INSERT INTO summoner_directory VALUES (?, "Old", "1", ?, "euw")', ['euw:old:1', unprotectedOld]);

      await dbClient.run('INSERT INTO player_ranks VALUES (?, "DIAMOND", "I", ?)', [protectedFile, veryOld]);
      await dbClient.run('INSERT INTO player_ranks VALUES (?, "MASTER", "I", ?)', [protectedChallenge, veryOld]);
      await dbClient.run('INSERT INTO player_ranks VALUES (?, "SILVER", "IV", ?)', [unprotectedOld, veryOld]);

      await dbClient.run('INSERT INTO player_season_champions VALUES (?, "{}", ?)', [protectedFile, veryOld]);
      await dbClient.run('INSERT INTO player_season_champions VALUES (?, "{}", ?)', [protectedChallenge, veryOld]);
      await dbClient.run('INSERT INTO player_season_champions VALUES (?, "{}", ?)', [unprotectedOld, veryOld]);

      // Insert enough newer rows so `matches` > 8000, `summoners` > 5000, `player_season_champions` > 1500
      await dbClient.run('BEGIN');
      for (let i = 0; i < 8010; i++) {
        await dbClient.run('INSERT INTO matches VALUES (?, ?)', [`M_NEW_${i}`, '{}']);
      }
      for (let i = 0; i < 5010; i++) {
        await dbClient.run('INSERT INTO summoners VALUES (?, ?, "{}", ?)', [`euw:new${i}:1`, `new-summ-${i}`, Date.now()]);
      }
      for (let i = 0; i < 1510; i++) {
        await dbClient.run('INSERT INTO player_season_champions VALUES (?, "{}", ?)', [`new-champ-${i}`, Date.now()]);
      }
      await dbClient.run('COMMIT');

      // PRUEBA 3b (fail-closed + 4-consecutive escalation): 3 warns then 4th logs console.error, and deletes 0 rows
      resetConsecutivePruneAborts();
      const origWarn = console.warn;
      const origError = console.error;
      const warnMsgs = [];
      const errorMsgs = [];
      console.warn = (...args) => warnMsgs.push(args.join(' '));
      console.error = (...args) => errorMsgs.push(args.join(' '));
      try {
        for (let attempt = 1; attempt <= 3; attempt++) {
          const aborted = await pruneDatabaseCache(true, {
            dbClient,
            filePath: tmpProtectedPath,
            fetchChallengePlayers: async () => { throw new Error('SQLITE_BUSY'); }
          });
          assert.strictEqual(aborted, false);
          assert.strictEqual(getConsecutivePruneAborts(), attempt);
        }
        assert.strictEqual(warnMsgs.length, 3, 'First 3 aborts should warn');
        assert.strictEqual(errorMsgs.length, 0, 'First 3 aborts should not console.error');

        const aborted4th = await pruneDatabaseCache(true, {
          dbClient,
          filePath: path.join(tmpDir, 'does-not-exist.json'),
          fetchChallengePlayers: async () => [{ puuid: protectedChallenge }]
        });
        assert.strictEqual(aborted4th, false);
        assert.strictEqual(getConsecutivePruneAborts(), 4);
        assert.strictEqual(errorMsgs.length, 1, '4th consecutive abort must log as console.error');
        assert.ok(errorMsgs[0].includes('4 consecutive fail-closed aborts'));
      } finally {
        console.warn = origWarn;
        console.error = origError;
      }

      assert.ok(await dbClient.get('SELECT 1 FROM matches WHERE match_id = "M_OLD_UNPROT"'), 'M_OLD_UNPROT should NOT be deleted on fail-closed abort');
      assert.ok(await dbClient.get('SELECT 1 FROM summoners WHERE puuid = ?', [unprotectedOld]), 'unprotectedOld should NOT be deleted on fail-closed abort');

      const protectedPuuids = await getProtectedPuuids({
        filePath: tmpProtectedPath,
        fetchChallengePlayers: async () => [{ puuid: protectedChallenge }]
      });
      assert.deepStrictEqual(protectedPuuids.sort(), [protectedChallenge, protectedFile].sort());

      // PRUEBA 3c (--dry-run): computes deletable & protected without modifying any rows
      const dryRunRes = await pruneDatabaseCache(true, {
        dbClient,
        dryRun: true,
        filePath: tmpProtectedPath,
        fetchChallengePlayers: async () => [{ puuid: protectedChallenge }]
      });
      assert.strictEqual(dryRunRes.aborted, false);
      assert.strictEqual(dryRunRes.protectedPuuidsCount, 2);
      const matchesDry = dryRunRes.tables.find(t => t.table === 'matches');
      assert.strictEqual(matchesDry.total, 8013);
      assert.strictEqual(matchesDry.deletable, 11);
      assert.strictEqual(matchesDry.protectedTotal, 2);
      assert.strictEqual(matchesDry.protectedBelowCutoff, 2);
      assert.ok(await dbClient.get('SELECT 1 FROM matches WHERE match_id = "M_OLD_UNPROT"'), '--dry-run must NOT delete rows');

      // PRUEBA 3d: participants over HTTP (simulated chupachotas.es). Any bad answer deletes nothing and leaves the mark untouched
      const okFile = path.join(tmpDir, 'prune.ok');
      const TABLES = ['matches', 'summoners', 'summoner_directory', 'player_ranks', 'player_season_matches', 'player_season_champions'];
      const countRows = async () => {
        const counts = {};
        for (const t of TABLES) counts[t] = (await dbClient.get(`SELECT COUNT(*) AS c FROM ${t}`)).c;
        return counts;
      };
      const list = (...puuids) => ({ body: { participants: puuids.map(puuid => ({ id: 'x', puuid })) } });
      let answers = {};
      const server = http.createServer((req, res) => {
        const answer = answers[new URL(req.url, 'http://127.0.0.1').searchParams.get('edition')];
        if (!answer) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"not found"}'); }
        if (answer.hang) return;
        res.writeHead(answer.status || 200, { 'Content-Type': 'application/json' });
        res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${server.address().port}/api/v1/participants`;
      const fetchFrom = (editions = ['2026', 'current']) => () => fetchChallengeParticipants({ url, editions, timeoutMs: 200 });
      const protectedFrom = (editions) => getProtectedPuuids({ filePath: tmpProtectedPath, fetchChallengePlayers: fetchFrom(editions) });

      try {
        // Good answers: one edition, two editions with repeated players, erased players (null puuid)
        answers = { 2026: list('a', 'b') };
        assert.deepStrictEqual((await protectedFrom(['2026'])).sort(), ['a', 'b', protectedFile]);
        answers = { 2026: list('a', 'b'), current: list('b', 'c') };
        assert.deepStrictEqual((await protectedFrom()).sort(), ['a', 'b', 'c', protectedFile]);
        answers = { 2026: list('a', null), current: list(null, 'c') };
        assert.deepStrictEqual((await protectedFrom()).sort(), ['a', 'c', protectedFile]);
        answers = { 2026: list(null), current: list('c') };
        assert.deepStrictEqual((await protectedFrom()).sort(), ['c', protectedFile]);

        const good = list(protectedChallenge);
        const failures = {
          'timeout': [{ 2026: good, current: { hang: true } }, /current.*timeout/],
          'HTTP 500': [{ 2026: { status: 500, body: { error: 'x' } }, current: good }, /2026.*500/],
          'HTTP 404': [{ 2026: good }, /current.*404/],
          'redirect': [{ 2026: good, current: { status: 302, body: '' } }, /current.*302/],
          'not JSON': [{ 2026: good, current: { body: '<html></html>' } }, /unexpected JSON/],
          'no participants field': [{ 2026: good, current: { body: {} } }, /unexpected JSON/],
          'participants not a list': [{ 2026: good, current: { body: { participants: {} } } }, /unexpected JSON/],
          'participant without puuid field': [{ 2026: good, current: { body: { participants: [{ id: 'x' }] } } }, /unexpected participant format/],
          'blank puuid': [{ 2026: good, current: list(' ') }, /unexpected participant format/],
          'empty list': [{ 2026: good, current: list() }, /empty participant list/],
          'every puuid null': [{ 2026: list(null), current: list(null) }, /no valid PUUID/],
          'no editions configured': [{}, /no valid PUUID/, []]
        };
        const before = await countRows();
        for (const [name, [failing, expected, editions]] of Object.entries(failures)) {
          answers = failing;
          resetConsecutivePruneAborts();
          const warnings = [];
          console.warn = (...args) => warnings.push(args.join(' '));
          let result;
          try {
            result = await pruneDatabaseCache(true, { dbClient, okFile, filePath: tmpProtectedPath, fetchChallengePlayers: fetchFrom(editions) });
          } finally {
            console.warn = origWarn;
          }
          assert.strictEqual(result, false, `${name}: purge must abort`);
          assert.strictEqual(warnings.length, 1, `${name}: one warning expected`);
          assert.ok(warnings[0].includes('fail-closed') && expected.test(warnings[0]), `${name}: unclear warning: ${warnings[0]}`);
          assert.deepStrictEqual(await countRows(), before, `${name}: nothing may be deleted`);
          assert.strictEqual(fs.existsSync(okFile), false, `${name}: mark must not be written`);
        }

        // --dry-run does not touch the mark either
        answers = { 2026: good, current: good };
        await pruneDatabaseCache(true, { dbClient, okFile, dryRun: true, filePath: tmpProtectedPath, fetchChallengePlayers: fetchFrom() });
        assert.strictEqual(fs.existsSync(okFile), false, '--dry-run must not write the mark');

        // Failing halfway: no mark
        const failingClient = { ...dbClient, run: async (sql, params) => {
          if (sql.includes('player_season_champions')) throw new Error('SQLITE_FULL');
          return sql.startsWith('DELETE') ? { changes: 0 } : dbClient.run(sql, params);
        } };
        console.error = () => {};
        try {
          assert.strictEqual(await pruneDatabaseCache(true, { dbClient: failingClient, okFile, protectedPuuids }), false);
        } finally {
          console.error = origError;
        }
        assert.strictEqual(fs.existsSync(okFile), false, 'A purge failing halfway must not write the mark');

        // End to end: good answers delete the unprotected rows and write the mark
        resetConsecutivePruneAborts();
        const okPrune = await pruneDatabaseCache(true, { dbClient, okFile, filePath: tmpProtectedPath, fetchChallengePlayers: fetchFrom() });
        assert.strictEqual(okPrune, true);
        assert.ok(fs.existsSync(okFile), 'A successful purge must write the mark');

        // Nothing left to delete: the mark is still refreshed
        fs.utimesSync(okFile, new Date(0), new Date(0));
        const afterPrune = await countRows();
        assert.strictEqual(await pruneDatabaseCache(true, { dbClient, okFile, protectedPuuids }), true);
        assert.deepStrictEqual(await countRows(), afterPrune);
        assert.ok(fs.statSync(okFile).mtimeMs > 0, 'The mark must be refreshed even if nothing was deleted');
      } finally {
        server.closeAllConnections();
        await new Promise(r => server.close(r));
      }
      assert.strictEqual(getConsecutivePruneAborts(), 0, 'Successful prune must reset consecutive abort counter');
      // Also verify `pruneTableToLimit` protection on `summoner_directory` & `player_season_matches` with a small keepLimit
      await dbClient.run('INSERT INTO summoner_directory VALUES (?, "New", "1", ?, "euw")', ['euw:newdir:1', 'new-dir-puuid']);
      await dbClient.run('INSERT INTO player_season_matches VALUES (?, ?, 420, 2, 1000, "Zed", "MIDDLE", 1, 5, 1, 5, 150)', ['new-psm-puuid', 'M_NEW_0']);
      await pruneTableToLimit('summoner_directory', 1, protectedPuuids, dbClient);
      await pruneTableToLimit('player_season_matches', 1, protectedPuuids, dbClient);

      // Protected PUUIDs & their matches MUST survive across all tables
      assert.ok(await dbClient.get('SELECT 1 FROM matches WHERE match_id = "M_PROT_FILE"'));
      assert.ok(await dbClient.get('SELECT 1 FROM matches WHERE match_id = "M_PROT_CHAL"'));
      assert.strictEqual(await dbClient.get('SELECT 1 FROM matches WHERE match_id = "M_OLD_UNPROT"'), undefined);

      for (const tbl of ['summoners', 'summoner_directory', 'player_ranks', 'player_season_matches', 'player_season_champions']) {
        assert.ok(await dbClient.get(`SELECT 1 FROM ${tbl} WHERE puuid = ?`, [protectedFile]), `${protectedFile} missing in ${tbl}`);
        assert.ok(await dbClient.get(`SELECT 1 FROM ${tbl} WHERE puuid = ?`, [protectedChallenge]), `${protectedChallenge} missing in ${tbl}`);
        assert.strictEqual(await dbClient.get(`SELECT 1 FROM ${tbl} WHERE puuid = ?`, [unprotectedOld]), undefined, `${unprotectedOld} should be pruned in ${tbl}`);
      }
    } finally {
      await new Promise(res => rawDb.close(() => res()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // PRUEBA 4: createConcurrencyLimiter maxQueue & queueTimeoutMs
  {
    const lim = createConcurrencyLimiter(1, { maxQueue: 2, queueTimeoutMs: 60 });
    const p1 = lim(() => new Promise(res => setTimeout(() => res('first'), 140)));
    const p2 = lim(async () => 'second');
    const p3 = lim(async () => 'third');

    // 4th exceeds maxQueue=2 while active=1 -> immediate LIMITER_QUEUE_FULL
    await assert.rejects(
      () => lim(async () => 'fourth'),
      (err) => err && err.code === 'LIMITER_QUEUE_FULL'
    );

    // Wait > 60ms so p2 and p3 time out with LIMITER_QUEUE_TIMEOUT while p1 holds slot for 140ms
    await assert.rejects(p2, (err) => err && err.code === 'LIMITER_QUEUE_TIMEOUT');
    await assert.rejects(p3, (err) => err && err.code === 'LIMITER_QUEUE_TIMEOUT');
    assert.strictEqual(await p1, 'first');
  }

  console.log('All League-V4 circuit breaker, bot UA, disconnect, limiter, dry-run, and protected prune tests passed!');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
