// Listens to everyone in a voice connection, decodes their audio and measures
// loudness. Calls onLoud(userId, info) when someone stays above the threshold
// for long enough.
const { EndBehaviorType } = require('@discordjs/voice');
const OpusScript = require('opusscript');

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const LEVEL_HISTORY_MS = 10_000; // how far back /micguard levels looks
const TRIGGER_COOLDOWN_MS = 5_000; // avoid double-firing on the same burst
const SILENCE_FLOOR_DB = -60; // frames quieter than this don't count toward the average
/** RMS loudness of a 16-bit PCM frame in dBFS (0 = digital max, more negative = quieter). */
function frameDb(pcm) {
  const samples = pcm.length >> 1;
  if (samples === 0) return -Infinity;
  let sum = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const s = pcm.readInt16LE(i);
    sum += s * s;
  }
  const rms = Math.sqrt(sum / samples) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

class VoiceMonitor {
  /**
   * @param {import('@discordjs/voice').VoiceConnection} connection
   * @param {{ getConfig: (userId?: string) => any, onLoud: (userId: string, info: object) => void, onEvent?: (type: string, userId: string, data?: object) => void, ignoreUserId: string }} opts
   */
  constructor(connection, { getConfig, onLoud, onEvent, ignoreUserId }) {
    this.connection = connection;
    this.getConfig = getConfig;
    this.onLoud = onLoud;
    this.onEvent = onEvent || (() => {});
    this.ignoreUserId = ignoreUserId;
    this.users = new Map(); // userId -> { loud: [t, ms][], levels: [t, db][], lastTrigger }
    this.decoders = new Map(); // userId -> OpusScript
    this.onSpeaking = (userId) => this.subscribe(userId);
    connection.receiver.speaking.on('start', this.onSpeaking);
  }

  state(userId) {
    let st = this.users.get(userId);
    if (!st) {
      st = { loud: [], levels: [], lastTrigger: 0 };
      this.users.set(userId, st);
    }
    return st;
  }

  subscribe(userId) {
    if (userId === this.ignoreUserId) return;
    const receiver = this.connection.receiver;
    if (receiver.subscriptions.has(userId)) return;

    const stream = receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
    });
    let decoder = this.decoders.get(userId);
    if (!decoder) {
      decoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.VOIP);
      this.decoders.set(userId, decoder);
    }

    stream.on('data', (packet) => {
      let pcm;
      try {
        pcm = decoder.decode(packet);
      } catch {
        return; // a corrupt packet: skip it and keep listening
      }
      this.handleFrame(userId, pcm);
    });
    stream.on('error', () => {});
    stream.once('close', () => this.onEvent('stop', userId));
    this.onEvent('start', userId);
  }

  handleFrame(userId, pcm) {
    const cfg = this.getConfig(userId); // this member's own settings (server values + their overrides)
    const now = Date.now();
    const db = frameDb(pcm);
    const frameMs = (pcm.length / 2 / CHANNELS / SAMPLE_RATE) * 1000;
    const st = this.state(userId);

    st.levels.push([now, db]);
    while (st.levels.length && now - st.levels[0][0] > LEVEL_HISTORY_MS) st.levels.shift();

    if (!cfg.volumeFilter || cfg.volumeRule === false) {
      st.loud = [];
      return;
    }
    const threshold = cfg.thresholdDb;

    if (db >= threshold) st.loud.push([now, frameMs]);
    while (st.loud.length && now - st.loud[0][0] > cfg.windowMs) st.loud.shift();

    const loudMs = st.loud.reduce((acc, [, ms]) => acc + ms, 0);
    if (loudMs >= cfg.loudMs && now - st.lastTrigger > TRIGGER_COOLDOWN_MS) {
      st.lastTrigger = now;
      st.loud = [];
      const peakDb = Math.max(...st.levels.filter(([t]) => now - t <= cfg.windowMs).map(([, d]) => d));
      this.onLoud(userId, { peakDb, loudMs: Math.round(loudMs), thresholdDb: threshold });
    }
  }

  /** Recent loudness per user, for calibrating the threshold. */
  levels() {
    const now = Date.now();
    const out = [];
    for (const [userId, st] of this.users) {
      const recent = st.levels.filter(([t]) => now - t <= LEVEL_HISTORY_MS).map(([, d]) => d);
      if (!recent.length) continue;
      const voiced = recent.filter((d) => d > SILENCE_FLOOR_DB);
      out.push({
        userId,
        peakDb: Math.max(...recent),
        avgDb: voiced.length ? voiced.reduce((a, b) => a + b, 0) / voiced.length : -Infinity,
      });
    }
    return out.sort((a, b) => b.peakDb - a.peakDb);
  }

  /** Very recent loudness per user, for live meters on the web page. */
  live(recentMs = 300) {
    const now = Date.now();
    const out = {};
    for (const [userId, st] of this.users) {
      let peak = -Infinity;
      for (let i = st.levels.length - 1; i >= 0 && now - st.levels[i][0] <= recentMs; i--) {
        if (st.levels[i][1] > peak) peak = st.levels[i][1];
      }
      const loudMs = st.loud.filter(([t]) => now - t <= this.getConfig(userId).windowMs).reduce((a, [, ms]) => a + ms, 0);
      out[userId] = { db: Number.isFinite(peak) ? peak : null, loudMs: Math.round(loudMs) };
    }
    return out;
  }

  destroy() {
    this.connection.receiver.speaking.off('start', this.onSpeaking);
    for (const sub of this.connection.receiver.subscriptions.values()) sub.destroy();
    for (const dec of this.decoders.values()) {
      try { dec.delete(); } catch {}
    }
    this.decoders.clear();
    this.users.clear();
  }
}

module.exports = { VoiceMonitor, frameDb };
