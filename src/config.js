// Per-server settings, saved in a SQLite database (data/micguard.db) so they survive restarts.
//
// Tables:
//   settings     (guild_id, key, value)        one row per changed setting; value is JSON
//   video_strikes (guild_id, user_id, count, last_at) active video spam warnings
//   members      per-member profiles, see members.js
//
// Everything is also kept in memory, because the voice monitor reads settings many times a second.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'micguard.db');
const OLD_JSON = path.join(DATA_DIR, 'guilds.json');

const DEFAULTS = {
  thresholdDb: -14, // loudness (dBFS) that counts as "too loud". Normal talking is roughly -35 to -20.
  loudMs: 1500, // how many ms of loud audio...
  windowMs: 3000, // ...within this rolling window triggers the bot
  action: 'disconnect', // 'disconnect' | 'timeout' | 'kick'
  timeoutMinutes: 5, // used by the 'timeout' action
  warnings: 1, // warnings before the action is taken (0 = act immediately)
  strikeResetMinutes: 10, // warnings are forgotten after this long
  autoJoin: true, // follow people into voice channels automatically
  dryRun: false, // log what would happen without actually doing it
  exemptAdmins: true,
  includeBots: false, // also act on other bots (e.g. music bots) — handy for testing
  exemptRoleIds: [],
  volumeFilter: true, // act on people who are too loud
  videoFilter: false, // warn people who post too many videos in text chat
  videoLimit: 3, // more videos than this...
  videoWindowSeconds: 60, // ...within this many seconds gets a warning
  videoWarnings: 1, // warnings before a timeout for video spam (0 = timeout right away)
  videoWarningHours: 24, // a video warning counts for this long (0 = forever)
  videoTimeoutMinutes: 60, // length of the video spam timeout
  logChannelId: null,
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    guild_id TEXT NOT NULL,
    key      TEXT NOT NULL,
    value    TEXT NOT NULL,
    PRIMARY KEY (guild_id, key)
  );
  CREATE TABLE IF NOT EXISTS video_strikes (
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    count    INTEGER NOT NULL,
    last_at  INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
`);

const q = {
  allSettings: db.prepare('SELECT guild_id, key, value FROM settings'),
  upsertSetting: db.prepare(
    'INSERT INTO settings (guild_id, key, value) VALUES (?, ?, ?) ON CONFLICT (guild_id, key) DO UPDATE SET value = excluded.value',
  ),
  deleteSetting: db.prepare('DELETE FROM settings WHERE guild_id = ? AND key = ?'),
  getStrike: db.prepare('SELECT count, last_at AS lastAt FROM video_strikes WHERE guild_id = ? AND user_id = ?'),
  guildStrikes: db.prepare('SELECT user_id AS userId, count, last_at AS lastAt FROM video_strikes WHERE guild_id = ?'),
  setStrike: db.prepare(
    'INSERT INTO video_strikes (guild_id, user_id, count, last_at) VALUES (?, ?, ?, ?) ON CONFLICT (guild_id, user_id) DO UPDATE SET count = excluded.count, last_at = excluded.last_at',
  ),
  clearStrike: db.prepare('DELETE FROM video_strikes WHERE guild_id = ? AND user_id = ?'),
  countSettings: db.prepare('SELECT COUNT(*) AS n FROM settings'),
};

/** guildId -> saved overrides (only what differs from DEFAULTS) */
const store = {};

/** Write a patch to the database and the in-memory copy, all at once. */
const save = db.transaction((guildId, patch) => {
  const saved = (store[guildId] ||= {});
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULTS)) continue;
    if (value === undefined) {
      q.deleteSetting.run(guildId, key);
      delete saved[key];
    } else {
      q.upsertSetting.run(guildId, key, JSON.stringify(value));
      saved[key] = value;
    }
  }
});

function load() {
  for (const id of Object.keys(store)) delete store[id];
  for (const row of q.allSettings.all()) {
    if (!(row.key in DEFAULTS)) continue;
    try {
      (store[row.guild_id] ||= {})[row.key] = JSON.parse(row.value);
    } catch {
      // a broken value: fall back to the default
    }
  }
}

/** One-time import of the old data/guilds.json into the database. */
function migrateJson() {
  if (!fs.existsSync(OLD_JSON) || q.countSettings.get().n > 0) return;
  try {
    const old = JSON.parse(fs.readFileSync(OLD_JSON, 'utf8'));
    for (const [guildId, patch] of Object.entries(old)) save(guildId, patch);
    fs.renameSync(OLD_JSON, OLD_JSON + '.imported');
    console.log('Moved settings from data/guilds.json into data/micguard.db');
  } catch (e) {
    console.error(`Couldn't import data/guilds.json: ${e.message}`);
  }
}

migrateJson();
load();

function getConfig(guildId) {
  const saved = store[guildId] || {};
  return { ...DEFAULTS, ...saved, exemptRoleIds: [...(saved.exemptRoleIds || DEFAULTS.exemptRoleIds)] };
}

function updateConfig(guildId, patch) {
  save(guildId, patch);
  return getConfig(guildId);
}

// ---- video warnings, kept in the database so a restart doesn't wipe them

const expired = (guildId, lastAt, hours = getConfig(guildId).videoWarningHours) => {
  return hours > 0 && Date.now() - lastAt > hours * 3_600_000;
};

/** Active warnings for a member: { count, lastAt }. Expired warnings count as 0. */
function getVideoStrike(guildId, userId, hours) {
  const row = q.getStrike.get(guildId, userId);
  return row && !expired(guildId, row.lastAt, hours) ? row : { count: 0, lastAt: 0 };
}

/** userId -> active warning count, for every member of a server with warnings. */
function getVideoStrikes(guildId, hoursFor = () => undefined) {
  const out = {};
  for (const r of q.guildStrikes.all(guildId)) if (!expired(guildId, r.lastAt, hoursFor(r.userId))) out[r.userId] = r.count;
  return out;
}

function setVideoStrike(guildId, userId, count) {
  if (count > 0) q.setStrike.run(guildId, userId, count, Date.now());
  else q.clearStrike.run(guildId, userId);
}

function close() {
  db.close();
}

module.exports = { db, getConfig, updateConfig, getVideoStrike, getVideoStrikes, setVideoStrike, close, DEFAULTS, DB_FILE };
