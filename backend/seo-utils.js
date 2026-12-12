const fs = require('fs');
const path = require('path');
const axios = require('axios');

function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function setMeta(html, attr, key, value) {
  const tag = `<meta ${attr}="${esc(key)}" content="${esc(value)}" />`;
  const re = new RegExp(`<meta\\s+[^>]*?\\b${escapeRegExp(attr)}\\s*=\\s*["']${escapeRegExp(key)}["'][^>]*>`, 'i');
  if (re.test(html)) {
    return html.replace(re, () => tag);
  }
  return html.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function setTitle(html, title) {
  const tag = `<title>${esc(title)}</title>`;
  const re = /<title>[\s\S]*?<\/title>/i;
  if (re.test(html)) {
    return html.replace(re, () => tag);
  }
  return html.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function setCanonical(html, href) {
  const cleaned = html.replace(/<link\s+[^>]*?\brel\s*=\s*["']canonical["'][^>]*>\s*/gi, () => '');
  const tag = `<link rel="canonical" href="${esc(href)}" />`;
  return cleaned.replace(/<\/head>/i, () => `    ${tag}\n  </head>`);
}

function stripClientScripts(html) {
  return html
    .replace(/<script\s+type="module"[^>]*>[\s\S]*?<\/script>\s*/gi, () => '')
    .replace(/<link\s+rel="modulepreload"[^>]*>\s*/gi, () => '');
}

function serializeJsonLd(obj) {
  return JSON.stringify(obj, null, 2).replace(/</g, '\\u003c');
}

function buildCanonicalUrl(region, gameName, tagLine) {
  const cleanRegion = String(region || 'euw').trim().toLowerCase();
  const cleanName = String(gameName || '').trim();
  const cleanTag = String(tagLine || '').trim();
  return `https://tracker.chupachotas.es/${encodeURIComponent(cleanRegion)}/${encodeURIComponent(cleanName)}-${encodeURIComponent(cleanTag)}`;
}

// Cached HTML template with mtime check
let cachedTemplate = null;
let cachedTemplatePath = null;
let cachedTemplateMtime = 0;

function getTemplateHtml() {
  const candidates = [
    '/var/www/tracker/index.html',
    path.resolve(__dirname, '../frontend/dist/index.html'),
    path.resolve(__dirname, '../frontend/index.html')
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        if (cachedTemplate && cachedTemplatePath === p && stat.mtimeMs === cachedTemplateMtime) {
          return cachedTemplate;
        }
        cachedTemplate = fs.readFileSync(p, 'utf8');
        cachedTemplatePath = p;
        cachedTemplateMtime = stat.mtimeMs;
        return cachedTemplate;
      }
    } catch (e) {}
  }
  return '<!doctype html><html lang="es"><head><meta charset="UTF-8"><title>Chupachotas Tracker</title></head><body><div id="root"></div></body></html>';
}

// Cached Data Dragon version (24h TTL, fallback 14.20.1)
let cachedDdragonVersion = null;
let cachedDdragonAt = 0;
const DDRAGON_TTL_MS = 24 * 60 * 60 * 1000;

async function getDdragonVersion() {
  const now = Date.now();
  if (cachedDdragonVersion && (now - cachedDdragonAt < DDRAGON_TTL_MS)) {
    return cachedDdragonVersion;
  }
  try {
    const res = await axios.get('https://ddragon.leagueoflegends.com/api/versions.json', { timeout: 3000 });
    if (Array.isArray(res.data) && res.data.length > 0 && typeof res.data[0] === 'string') {
      cachedDdragonVersion = res.data[0];
      cachedDdragonAt = now;
      return cachedDdragonVersion;
    }
  } catch (e) {}
  return cachedDdragonVersion || '14.20.1';
}

// Allowlist loader with mtime check
let cachedAllowlistMtime = -1;
let cachedAllowlistSet = new Set();
let cachedAllowlistEntries = [];

function getAllowlistPath() {
  return process.env.SEO_ALLOWLIST_PATH || path.resolve(__dirname, 'seo-allowlist.json');
}

function loadAllowlistIfNeeded() {
  const filePath = getAllowlistPath();
  try {
    if (!fs.existsSync(filePath)) {
      cachedAllowlistMtime = 0;
      cachedAllowlistSet = new Set();
      cachedAllowlistEntries = [];
      return;
    }
    const stat = fs.statSync(filePath);
    if (stat.mtimeMs === cachedAllowlistMtime) {
      return;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const defaultRegion = String(parsed.region || 'euw').trim().toLowerCase();
    const players = Array.isArray(parsed.players) ? parsed.players : [];

    const nextSet = new Set();
    const nextEntries = [];

    for (const item of players) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        const hashIdx = trimmed.lastIndexOf('#');
        if (hashIdx <= 0) continue;
        let reg = defaultRegion;
        let namePart = trimmed.slice(0, hashIdx).trim();
        const tagPart = trimmed.slice(hashIdx + 1).trim();
        if (namePart.includes(':')) {
          const colonIdx = namePart.indexOf(':');
          const maybeReg = namePart.slice(0, colonIdx).trim().toLowerCase();
          const maybeName = namePart.slice(colonIdx + 1).trim();
          if (maybeReg && maybeName) {
            reg = maybeReg;
            namePart = maybeName;
          }
        }
        if (!namePart || !tagPart) continue;
        const key = `${reg}:${namePart.toLowerCase()}:${tagPart.toLowerCase()}`;
        if (!nextSet.has(key)) {
          nextSet.add(key);
          nextEntries.push({ key, region: reg, gameName: namePart, tagLine: tagPart });
        }
      } else if (item && typeof item === 'object') {
        const reg = String(item.region || defaultRegion).trim().toLowerCase();
        const namePart = String(item.gameName || '').trim();
        const tagPart = String(item.tagLine || '').trim();
        if (!namePart || !tagPart) continue;
        const key = `${reg}:${namePart.toLowerCase()}:${tagPart.toLowerCase()}`;
        if (!nextSet.has(key)) {
          nextSet.add(key);
          nextEntries.push({ key, region: reg, gameName: namePart, tagLine: tagPart });
        }
      }
    }

    cachedAllowlistMtime = stat.mtimeMs;
    cachedAllowlistSet = nextSet;
    cachedAllowlistEntries = nextEntries;
  } catch (e) {
    console.error('[SEO Allowlist] Error loading allowlist:', e.message);
  }
}

function isAllowlisted(region, name, tag) {
  loadAllowlistIfNeeded();
  const normRegion = String(region || 'euw').trim().toLowerCase();
  const normName = String(name || '').trim().toLowerCase();
  const normTag = String(tag || '').trim().toLowerCase();
  if (!normName || !normTag) return false;
  return cachedAllowlistSet.has(`${normRegion}:${normName}:${normTag}`);
}

function getAllowlistEntries() {
  loadAllowlistIfNeeded();
  return cachedAllowlistEntries;
}

function getAllowlistMtimeDate() {
  const filePath = getAllowlistPath();
  try {
    if (fs.existsSync(filePath)) {
      return fs.statSync(filePath).mtime;
    }
  } catch (e) {}
  return new Date();
}

async function getResolvedAllowlistEntries(db) {
  const entries = getAllowlistEntries();
  const resolved = [];
  for (const item of entries) {
    let officialName = item.gameName;
    let officialTag = item.tagLine;
    if (db) {
      const summRow = await db.get('SELECT summoner_data FROM summoners WHERE riot_id = ?', [item.key]);
      if (summRow && summRow.summoner_data) {
        try {
          const parsed = JSON.parse(summRow.summoner_data);
          if (parsed.gameName) officialName = String(parsed.gameName).trim();
          if (parsed.tagLine) officialTag = String(parsed.tagLine).trim();
        } catch (e) {}
      } else {
        const dirRow = await db.get(
          'SELECT game_name, tag_line FROM summoner_directory WHERE riot_id = ? OR (region = ? AND LOWER(game_name) = ? AND LOWER(tag_line) = ?)',
          [item.key, item.region, item.gameName.toLowerCase(), item.tagLine.toLowerCase()]
        );
        if (dirRow) {
          if (dirRow.game_name) officialName = String(dirRow.game_name).trim();
          if (dirRow.tag_line) officialTag = String(dirRow.tag_line).trim();
        }
      }
    }
    resolved.push({
      key: item.key,
      region: item.region,
      gameName: officialName,
      tagLine: officialTag
    });
  }
  return resolved;
}

module.exports = {
  esc,
  setMeta,
  setTitle,
  setCanonical,
  stripClientScripts,
  serializeJsonLd,
  buildCanonicalUrl,
  getTemplateHtml,
  getDdragonVersion,
  getAllowlistPath,
  isAllowlisted,
  getAllowlistEntries,
  getResolvedAllowlistEntries,
  getAllowlistMtimeDate
};
