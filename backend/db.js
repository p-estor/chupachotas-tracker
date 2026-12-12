const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.resolve(__dirname, 'database.sqlite');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Error opening SQLite database:', err.message);
  } else {
    console.log('Connected to SQLite database at:', dbPath);
  }
});

// Serialize tables creation
db.serialize(() => {
  // WAL + busy_timeout + journal_size_limit (64 MB) to avoid SQLITE_BUSY and unbounded WAL growth
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA synchronous = NORMAL');
  db.run('PRAGMA journal_size_limit = 67108864');

  // 1. Summoners profile cache table
  // Key: name_tag (lowercase) e.g., "xkai_uwu"
  db.run(`
    CREATE TABLE IF NOT EXISTS summoners (
      riot_id TEXT PRIMARY KEY,
      puuid TEXT,
      summoner_data TEXT,
      cached_at INTEGER
    )
  `);

  // 2. Matches scoreboard cache table
  db.run(`
    CREATE TABLE IF NOT EXISTS matches (
      match_id TEXT PRIMARY KEY,
      match_data TEXT
    )
  `);

  // 3. Summoner lightweight directory table for autocomplete and zero-API SEO profiles
  db.run(`
    CREATE TABLE IF NOT EXISTS summoner_directory (
      riot_id TEXT PRIMARY KEY,
      game_name TEXT,
      tag_line TEXT,
      puuid TEXT,
      region TEXT,
      last_champ TEXT,
      last_kda TEXT,
      last_win INTEGER,
      last_level INTEGER
    )
  `);

  // Safe migration for existing databases
  ['last_champ TEXT', 'last_kda TEXT', 'last_win INTEGER', 'last_level INTEGER'].forEach(col => {
    db.run(`ALTER TABLE summoner_directory ADD COLUMN ${col}`, () => {});
  });

  // Index on game_name for faster wildcard searching
  db.run(`
    CREATE INDEX IF NOT EXISTS idx_directory_search ON summoner_directory (game_name COLLATE NOCASE)
  `);

  // 4. Cached individual player ranks for Elo average calculations
  db.run(`
    CREATE TABLE IF NOT EXISTS player_ranks (
      puuid TEXT PRIMARY KEY,
      solo_tier TEXT,
      solo_rank TEXT,
      cached_at INTEGER
    )
  `);

  // 5. Compact per-player per-match season statistics (Season 2026+)
  db.run(`
    CREATE TABLE IF NOT EXISTS player_season_matches (
      puuid TEXT,
      match_id TEXT,
      queue_id INTEGER,
      game_creation INTEGER,
      game_duration INTEGER,
      champion_name TEXT,
      role TEXT,
      win INTEGER,
      kills INTEGER,
      deaths INTEGER,
      assists INTEGER,
      cs INTEGER,
      PRIMARY KEY (puuid, match_id)
    )
  `);

  db.run(`
    CREATE INDEX IF NOT EXISTS idx_psm_puuid ON player_season_matches (puuid, game_creation DESC)
  `);

  // 6. Full-season champion aggregates cache (includes pre-retention split games from OP.GG SSR)
  db.run(`
    CREATE TABLE IF NOT EXISTS player_season_champions (
      puuid TEXT PRIMARY KEY,
      champions_json TEXT,
      cached_at INTEGER
    )
  `);
});

// Helper functions wrapped in Promises
const query = {
  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
  },
  
  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  },

  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
};

module.exports = query;
