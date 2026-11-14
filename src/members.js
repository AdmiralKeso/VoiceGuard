// Member profiles, saved in the SQLite database by Discord username.
//
// Everyone who joins the bot's voice channel gets a row in the `members` table. The row stays when
// they leave. When they join again, the bot looks up their username; if it finds a row, that
// member's saved rules and sound settings apply straight away.
//
// Per-member settings:
//   video_rule    1 = check their chat messages for video spam (warning, then timeout)
//   volume_rule   1 = the "too loud" rule applies to them in voice
//   overrides     JSON of their own values for any setting in OVERRIDABLE; anything missing
//                 follows the server's setting
const { db, getConfig } = require('./config');

/** Settings a member can have their own value for, with allowed ranges. */
const OVERRIDABLE = {
  thresholdDb: { min: -60, max: 0, step: 0.1 },
  loudMs: { min: 100, max: 30000 },
  windowMs: { min: 200, max: 60000 },
  warnings: { min: 0, max: 10 },
  action: { values: ['disconnect', 'timeout', 'kick'] },
  timeoutMinutes: { min: 1, max: 40320 },
  videoLimit: { min: 1, max: 50 },
  videoWindowSeconds: { min: 5, max: 3600 },
  videoWarnings: { min: 0, max: 10 },
  videoTimeoutMinutes: { min: 1, max: 40320 },
  videoWarningHours: { min: 0, max: 8760 },
};

db.exec(`
  CREATE TABLE IF NOT EXISTS members (
    guild_id     TEXT    NOT NULL,
    username     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    name         TEXT    NOT NULL,
    video_rule   INTEGER NOT NULL DEFAULT 0,
    volume_rule  INTEGER NOT NULL DEFAULT 0,
    threshold_db REAL,
    first_seen   INTEGER NOT NULL,
    last_seen    INTEGER NOT NULL,
    PRIMARY KEY (guild_id, username)
  );
  CREATE INDEX IF NOT EXISTS members_by_user ON members (guild_id, user_id);
`);
// Older databases don't have the overrides column yet.
if (!db.prepare('PRAGMA table_info(members)').all().some((c) => c.name === 'overrides')) {
  db.exec("ALTER TABLE members ADD COLUMN overrides TEXT NOT NULL DEFAULT '{}'");
}

const q = {
  all: db.prepare('SELECT * FROM members'),
  insert: db.prepare(
    `INSERT INTO members (guild_id, username, user_id, name, video_rule, volume_rule, threshold_db, overrides, first_seen, last_seen)
     VALUES (@guildId, @username, @userId, @name, @videoRule, @volumeRule, NULL, @overridesJson, @firstSeen, @lastSeen)`,
  ),
  update: db.prepare(
    `UPDATE members SET username = @username, user_id = @userId, name = @name, video_rule = @videoRule, volume_rule = @volumeRule,
       threshold_db = NULL, overrides = @overridesJson, last_seen = @lastSeen
     WHERE guild_id = @guildId AND username = @oldUsername`,
  ),
  remove: db.prepare('DELETE FROM members WHERE guild_id = ? AND username = ?'),
};

/** guildId -> Map(username -> profile) */
const profiles = new Map();

function parseOverrides(json, legacyThreshold) {
  let o = {};
  try {
    o = JSON.parse(json || '{}') || {};
  } catch {}
  // Members saved by the previous version had only a threshold column.
  if (legacyThreshold !== null && legacyThreshold !== undefined && !('thresholdDb' in o)) o.thresholdDb = legacyThreshold;
  for (const k of Object.keys(o)) if (!(k in OVERRIDABLE)) delete o[k];
  return o;
}
const toProfile = (r) => ({
  guildId: r.guild_id,
  username: r.username,
  userId: r.user_id,
  name: r.name,
  videoRule: !!r.video_rule,
  volumeRule: !!r.volume_rule,
  overrides: parseOverrides(r.overrides, r.threshold_db),
  firstSeen: r.first_seen,
  lastSeen: r.last_seen,
});
const toRow = (p, oldUsername = p.username) => ({
  guildId: p.guildId,
  username: p.username,
  userId: p.userId,
  name: p.name,
  firstSeen: p.firstSeen,
  lastSeen: p.lastSeen,
  oldUsername,
  videoRule: p.videoRule ? 1 : 0,
  volumeRule: p.volumeRule ? 1 : 0,
  overridesJson: JSON.stringify(p.overrides || {}),
});

function guildMap(guildId) {
  if (!profiles.has(guildId)) profiles.set(guildId, new Map());
  return profiles.get(guildId);
}

for (const r of q.all.all()) guildMap(r.guild_id).set(r.username, toProfile(r));

// ---- one-time import from the older tables (known_members + video_users)
/** guildId:userId of members chosen for the video rule before profiles existed, applied when they're next seen */
const legacyVideo = new Set();
(function migrate() {
  const has = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (has('video_users')) for (const r of db.prepare('SELECT guild_id, user_id FROM video_users').all()) legacyVideo.add(`${r.guild_id}:${r.user_id}`);
  if (has('known_members')) {
    db.transaction(() => {
      for (const r of db.prepare('SELECT * FROM known_members').all()) {
        if (guildMap(r.guild_id).has(r.username)) continue;
        const p = {
          guildId: r.guild_id,
          username: r.username,
          userId: r.user_id,
          name: r.name,
          videoRule: legacyVideo.has(`${r.guild_id}:${r.user_id}`),
          volumeRule: true,
          overrides: {},
          firstSeen: r.first_seen,
          lastSeen: r.last_seen,
        };
        q.insert.run(toRow(p));
        guildMap(r.guild_id).set(p.username, p);
        legacyVideo.delete(`${r.guild_id}:${r.user_id}`);
      }
      db.exec('DROP TABLE known_members');
    })();
  }
})();
const dropLegacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'video_users'").get()
  ? db.prepare('DELETE FROM video_users WHERE guild_id = ? AND user_id = ?')
  : null;

function byUserId(guildId, userId) {
  for (const p of guildMap(guildId).values()) if (p.userId === userId) return p;
  return null;
}

/** Find a member's saved profile without creating one: by username first, then by user ID. */
function findProfile(guildId, member) {
  return guildMap(guildId).get(member.user.username) || byUserId(guildId, member.id);
}

/** Profile by user ID only (fast path for the voice monitor). */
function profileById(guildId, userId) {
  return byUserId(guildId, userId);
}

/**
 * Called when someone joins the bot's voice channel (or the bot acts on them).
 * Looks their username up in the database. Returns { profile, status } where status is
 * 'recognised' (found by username), 'renamed' (found by ID, username changed) or 'new'.
 */
function checkIn(guildId, member) {
  const map = guildMap(guildId);
  const username = member.user.username;
  const now = Date.now();
  let status = 'recognised';
  let p = map.get(username);
  let oldUsername = username;
  if (!p) {
    p = byUserId(guildId, member.id);
    if (p) {
      status = 'renamed';
      oldUsername = p.username;
      map.delete(oldUsername);
    }
  }
  if (p) {
    p.username = username;
    p.userId = member.id;
    p.name = member.displayName;
    p.lastSeen = now;
    q.update.run(toRow(p, oldUsername));
  } else {
    status = 'new';
    const legacyKey = `${guildId}:${member.id}`;
    p = {
      guildId,
      username,
      userId: member.id,
      name: member.displayName,
      videoRule: legacyVideo.has(legacyKey),
      volumeRule: false, // new members start with both rules off; turn them on on their page
      overrides: {},
      firstSeen: now,
      lastSeen: now,
    };
    q.insert.run(toRow(p));
    if (legacyVideo.delete(legacyKey)) dropLegacy?.run(guildId, member.id);
  }
  map.set(username, p);
  return { profile: p, status };
}

/**
 * Change a member's saved settings.
 * patch: { videoRule?, volumeRule?, overrides?: { setting: value | null } }  (null = back to the server's value)
 */
function updateProfile(guildId, username, patch) {
  const p = guildMap(guildId).get(username);
  if (!p) throw new Error('Unknown member');
  if ('overrides' in patch) {
    if (!patch.overrides || typeof patch.overrides !== 'object') throw new Error('overrides must be an object');
    const next = { ...p.overrides };
    for (const [key, value] of Object.entries(patch.overrides)) {
      const f = OVERRIDABLE[key];
      if (!f) throw new Error(`${key} can't be set per member`);
      if (value === null) {
        delete next[key];
      } else if (f.values) {
        if (!f.values.includes(value)) throw new Error(`${key} must be one of ${f.values.join(', ')}`);
        next[key] = value;
      } else {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < f.min || value > f.max) {
          throw new Error(`${key} must be between ${f.min} and ${f.max}`);
        }
        next[key] = f.step ? Math.round(value * 10) / 10 : Math.round(value);
      }
    }
    const eff = { ...getConfig(guildId), ...next };
    if (eff.loudMs > eff.windowMs) throw new Error('"Loud for" cannot be longer than "Within"');
    p.overrides = next;
  }
  if ('videoRule' in patch) {
    if (typeof patch.videoRule !== 'boolean') throw new Error('videoRule must be true or false');
    p.videoRule = patch.videoRule;
  }
  if ('volumeRule' in patch) {
    if (typeof patch.volumeRule !== 'boolean') throw new Error('volumeRule must be true or false');
    p.volumeRule = patch.volumeRule;
  }
  q.update.run(toRow(p));
  return p;
}

function forgetProfile(guildId, username) {
  q.remove.run(guildId, username);
  guildMap(guildId).delete(username);
}

/** All saved members of a server, most recently seen first. */
function listProfiles(guildId) {
  return [...guildMap(guildId).values()].sort((a, b) => b.lastSeen - a.lastSeen);
}

/** A member's effective settings: the server's, with their own values on top. */
function memberConfig(guildId, userId) {
  const cfg = getConfig(guildId);
  const p = byUserId(guildId, userId);
  return p ? { ...cfg, ...p.overrides, volumeRule: p.volumeRule, videoRule: p.videoRule } : { ...cfg, volumeRule: false, videoRule: false };
}

module.exports = { OVERRIDABLE, checkIn, findProfile, profileById, memberConfig, updateProfile, forgetProfile, listProfiles };
