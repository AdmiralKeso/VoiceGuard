// Local control page: live volume meters + settings sliders.
// Only listens on 127.0.0.1, so it's reachable from this PC only.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = path.join(__dirname, 'web.html');
// Bump when the data sent to the page changes, so an old page/bot combination is noticed.
const API_VERSION = 4;

// Settings the page may change, with allowed ranges.
const FIELDS = {
  thresholdDb: { type: 'number', min: -60, max: 0 },
  loudMs: { type: 'number', min: 100, max: 30000 },
  windowMs: { type: 'number', min: 200, max: 60000 },
  warnings: { type: 'number', min: 0, max: 10 },
  timeoutMinutes: { type: 'number', min: 1, max: 40320 },
  action: { type: 'enum', values: ['disconnect', 'timeout', 'kick'] },
  autoJoin: { type: 'boolean' },
  dryRun: { type: 'boolean' },
  exemptAdmins: { type: 'boolean' },
  includeBots: { type: 'boolean' },
  volumeFilter: { type: 'boolean' },
  videoFilter: { type: 'boolean' },
  videoLimit: { type: 'number', min: 1, max: 50 },
  videoWindowSeconds: { type: 'number', min: 5, max: 3600 },
  videoWarnings: { type: 'number', min: 0, max: 10 },
  videoWarningHours: { type: 'number', min: 0, max: 8760 },
  videoTimeoutMinutes: { type: 'number', min: 1, max: 40320 },
};

function validate(body, current) {
  const patch = {};
  for (const [key, value] of Object.entries(body || {})) {
    const f = FIELDS[key];
    if (!f) continue;
    if (f.type === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < f.min || n > f.max) throw new Error(`${key} must be between ${f.min} and ${f.max}`);
      patch[key] = key === 'thresholdDb' ? Math.round(n * 10) / 10 : Math.round(n);
    } else if (f.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
      patch[key] = value;
    } else if (f.type === 'enum') {
      if (!f.values.includes(value)) throw new Error(`${key} must be one of ${f.values.join(', ')}`);
      patch[key] = value;
    }
  }
  const next = { ...current, ...patch };
  if (next.loudMs > next.windowMs) throw new Error('"Loud for" cannot be longer than "Within"');
  return patch;
}

function startWebServer({ client, sessions, getConfig, updateConfig, checkRights, onConfigChange, canSeeVideos, getVideoStrikes, setVideoStrike, profiles, endings, port, log }) {
  const profileView = (p, strikes) => ({
    username: p.username,
    userId: p.userId,
    name: p.name,
    videoRule: p.videoRule,
    volumeRule: p.volumeRule,
    overrides: p.overrides, // only the values set on their page
    settings: profiles.memberConfig(p.guildId, p.userId), // what actually applies to them
    firstSeen: p.firstSeen,
    lastSeen: p.lastSeen,
    warnings: strikes[p.userId] || 0,
    ending: endings.get(p.guildId, p.userId), // just-for-fun message ending (memory only)
  });

  function snapshot() {
    return client.guilds.cache.map((guild) => {
      const session = sessions.get(guild.id);
      const channel = session && guild.channels.cache.get(session.channelId);
      const live = session ? session.monitor.live() : {};
      const strikes = getVideoStrikes(guild.id, (userId) => profiles.memberConfig(guild.id, userId).videoWarningHours);
      const users = channel
        ? channel.members
            .filter((m) => m.id !== client.user.id)
            .map((m) => {
              const rights = checkRights(m);
              const p = profiles.findProfile(guild.id, m);
              return {
                id: m.id,
                name: m.displayName,
                username: m.user.username,
                bot: m.user.bot,
                canAct: rights.ok,
                rights: rights.reason,
                profile: p ? profileView(p, strikes) : null,
                ending: endings.get(guild.id, m.id),
                ...(live[m.id] || { db: null, loudMs: 0 }),
              };
            })
        : [];
      const inVoice = new Set(users.map((u) => u.id));
      return {
        apiVersion: API_VERSION,
        id: guild.id,
        name: guild.name,
        channel: channel ? channel.name : null,
        config: getConfig(guild.id),
        canSeeVideos: canSeeVideos(),
        users,
        // Saved members who are not in voice right now
        saved: profiles
          .listProfiles(guild.id)
          .filter((p) => !inVoice.has(p.userId))
          .slice(0, 300)
          .map((p) => profileView(p, strikes)),
      };
    });
  }

  /** Read a small JSON body. Only accepts application/json, so other websites can't post here. */
  function readJson(req, res, then) {
    if (req.headers['content-type'] !== 'application/json') return res.writeHead(415).end();
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 10_000) req.destroy();
    });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return res.writeHead(400).end(JSON.stringify({ error: 'Invalid JSON' }));
      }
      try {
        res.end(JSON.stringify(then(body) ?? { ok: true }));
      } catch (e) {
        res.writeHead(400).end(JSON.stringify({ error: e.message }));
      }
    });
  }

  const server = http.createServer((req, res) => {
    // Block other websites from talking to this page through your browser (DNS rebinding).
    const host = (req.headers.host || '').split(':')[0];
    if (host !== 'localhost' && host !== '127.0.0.1') {
      res.writeHead(403).end('Forbidden');
      return;
    }
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(PAGE).pipe(res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const send = () => res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      send();
      const timer = setInterval(send, 150);
      req.on('close', () => clearInterval(timer));
      return;
    }

    // One member's own settings: POST /api/member/<guildId>/<username>
    //   { videoRule?, volumeRule?, overrides?: { setting: value | null }, resetWarnings? }   (null = back to the default)
    const mem = url.pathname.match(/^\/api\/member\/(\d+)\/([^/]{1,64})$/);
    if (req.method === 'POST' && mem) {
      return readJson(req, res, (body) => {
        const guild = client.guilds.cache.get(mem[1]);
        if (!guild) throw new Error('Unknown server');
        const username = decodeURIComponent(mem[2]);
        const patch = {};
        for (const k of ['videoRule', 'volumeRule', 'overrides']) if (k in body) patch[k] = body[k];
        const p = profiles.updateProfile(guild.id, username, patch);
        if (body.resetWarnings === true) setVideoStrike(guild.id, p.userId, 0);
        log(`[${guild.name}] @${username} settings changed from control page: ${JSON.stringify(body)}`);
        return { ok: true };
      });
    }

    // Message ending (just for fun, not saved): POST /api/ending/<guildId>/<userId>  { enabled, text }
    const end = url.pathname.match(/^\/api\/ending\/(\d+)\/(\d{17,20})$/);
    if (req.method === 'POST' && end) {
      return readJson(req, res, (body) => {
        const guild = client.guilds.cache.get(end[1]);
        if (!guild) throw new Error('Unknown server');
        endings.set(guild.id, end[2], { enabled: body.enabled, text: body.text });
        log(`[${guild.name}] ✏️ message ending for ${end[2]}: ${body.enabled ? `on, "${body.text}"` : 'off'}`);
        return { ok: true };
      });
    }

    // Forget a saved member: POST /api/forget/<guildId>/<username>
    const forget = url.pathname.match(/^\/api\/forget\/(\d+)\/([^/]{1,64})$/);
    if (req.method === 'POST' && forget) {
      return readJson(req, res, () => {
        const guild = client.guilds.cache.get(forget[1]);
        if (!guild) throw new Error('Unknown server');
        const username = decodeURIComponent(forget[2]);
        profiles.forgetProfile(guild.id, username);
        log(`[${guild.name}] forgot @${username} (removed from the database)`);
        return { ok: true };
      });
    }

    const m = url.pathname.match(/^\/api\/config\/(\d+)$/);
    if (req.method === 'POST' && m) {
      if (req.headers['content-type'] !== 'application/json') {
        res.writeHead(415).end();
        return;
      }
      let raw = '';
      req.on('data', (c) => {
        raw += c;
        if (raw.length > 10_000) req.destroy();
      });
      req.on('end', () => {
        const guild = client.guilds.cache.get(m[1]);
        res.setHeader('Content-Type', 'application/json');
        if (!guild) return res.writeHead(404).end(JSON.stringify({ error: 'Unknown server' }));
        try {
          const patch = validate(JSON.parse(raw), getConfig(guild.id));
          const config = updateConfig(guild.id, patch);
          onConfigChange(guild, patch);
          res.end(JSON.stringify({ config }));
        } catch (e) {
          res.writeHead(400).end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    res.writeHead(404).end('Not found');
  });

  server.on('error', (e) => log(`Control page failed to start on port ${port}: ${e.message}`));
  server.listen(port, '127.0.0.1', () => log(`Control page: http://localhost:${port}`));
  return server;
}

module.exports = { startWebServer };
