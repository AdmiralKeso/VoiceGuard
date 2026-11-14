require('dotenv').config({ quiet: true });
const { Client, GatewayIntentBits, PermissionFlagsBits, MessageFlags, Events } = require('discord.js');
const {
  joinVoiceChannel,
  entersState,
  getVoiceConnection,
  VoiceConnectionStatus,
} = require('@discordjs/voice');
const { VoiceMonitor } = require('./monitor');
const {
  getConfig,
  updateConfig,
  getVideoStrike,
  getVideoStrikes,
  setVideoStrike,
  close: closeDb,
} = require('./config');
const { checkIn, findProfile, memberConfig, updateProfile, forgetProfile, listProfiles } = require('./members');
const { commands } = require('./commands');
const { startWebServer } = require('./web');
const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and paste your bot token into it.');
  process.exit(1);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
/** True when the Message Content intent is on, which Discord requires before it shows the bot attachments. */
let messageContentEnabled = false;

/** guildId -> { channelId, monitor, manual } */
const sessions = new Map();
/** `${guildId}:${userId}` -> { count, last } */
const strikes = new Map();
/** guildId -> timeout handle for debounced auto-join checks */
const pendingChecks = new Map();
/** `${guildId}:${userId}` -> timestamps (ms) of recent videos they posted */
const videoPosts = new Map();

const log = (...a) => console.log(new Date().toISOString(), ...a);
const fmtDb = (d) => (Number.isFinite(d) ? `${d.toFixed(1)} dB` : 'silent');

// ---------------------------------------------------------------- voice

/** Describe a member's saved settings, e.g. "video rule on, volume rule on, own values: thresholdDb=-20". */
function describeProfile(p) {
  const own = Object.entries(p.overrides || {}).map(([k, v]) => `${k}=${v}`);
  return [
    `video rule ${p.videoRule ? 'on' : 'off'}`,
    `volume rule ${p.volumeRule ? 'on' : 'off'}`,
    own.length ? `own values: ${own.join(', ')}` : 'server values',
  ].join(', ');
}

/**
 * Look a member up in the database by username. If they're saved, their own rules and sound settings
 * apply from now on; if not, they're saved with the defaults. People only, unless "include bots" is on.
 */
function checkInMember(member, { quiet = false } = {}) {
  if (!member || member.id === client.user.id) return null;
  if (member.user.bot && !getConfig(member.guild.id).includeBots) return null;
  const { profile, status } = checkIn(member.guild.id, member);
  const g = `[${member.guild.name}]`;
  if (status === 'new') log(`${g} 📇 ${nameOf(member)} (@${profile.username}) is new: saved to the database with ${describeProfile(profile)}`);
  else if (status === 'renamed') log(`${g} 💾 ${nameOf(member)} changed username to @${profile.username}: matched by ID, kept their settings`);
  else if (!quiet) log(`${g} 💾 recognised @${profile.username} from the database: ${describeProfile(profile)}`);
  return profile;
}

function humansIn(channel) {
  return channel.members.filter((m) => !m.user.bot).size;
}

async function joinChannel(channel, { manual = false } = {}) {
  const guild = channel.guild;
  const existing = sessions.get(guild.id);
  if (existing && existing.channelId === channel.id) {
    existing.manual = existing.manual || manual;
    return;
  }
  leaveGuild(guild.id);

  const me = guild.members.me;
  const perms = channel.permissionsFor(me);
  if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
    throw new Error(`I don't have permission to join ${channel.name}.`);
  }

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false, // must be undeafened to hear anyone
    selfMute: true,
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (err) {
    connection.destroy();
    throw new Error(`Couldn't connect to ${channel.name}: ${err.message}`);
  }

  const monitor = new VoiceMonitor(connection, {
    // Each member's own settings (server values + what you set on their page)
    getConfig: (userId) => (userId ? memberConfig(guild.id, userId) : getConfig(guild.id)),
    onLoud: (userId, info) => handleLoud(guild, userId, info).catch((e) => log('handleLoud error:', e)),
    ignoreUserId: client.user.id,
  });
  sessions.set(guild.id, { channelId: channel.id, monitor, manual });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      // Moved between channels or a brief network hiccup: it reconnects by itself.
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      leaveGuild(guild.id);
      scheduleAutoJoin(guild);
    }
  });

  log(`[${guild.name}] listening in #${channel.name}`);
  const present = channel.members.filter((m) => m.id !== client.user.id);
  if (!present.size) log(`[${guild.name}] users in channel: (nobody)`);
  for (const m of present.values()) {
    log(`[${guild.name}]    ${nameOf(m)} — ${rightsLabel(m)}`);
    checkInMember(m);
  }
}

/** Can the bot take its configured action on this member? Returns { ok, reason }. */
function checkRights(member) {
  const guild = member.guild;
  const cfg = memberConfig(guild.id, member.id);
  if (member.user.bot && !cfg.includeBots) return { ok: false, reason: 'bot (include bots is off)' };
  if (member.id === guild.ownerId) return { ok: false, reason: 'server owner (nobody can act on them)' };
  if (cfg.exemptAdmins && member.permissions.has(PermissionFlagsBits.Administrator)) return { ok: false, reason: 'admin (exempt)' };
  if (member.roles.cache.some((r) => cfg.exemptRoleIds.includes(r.id))) return { ok: false, reason: 'has an exempt role' };

  const me = guild.members.me;
  if (cfg.action === 'kick' && !member.kickable) {
    return { ok: false, reason: me.permissions.has(PermissionFlagsBits.KickMembers) ? 'their role is above mine' : 'I lack Kick Members' };
  }
  if (cfg.action === 'timeout' && !member.moderatable) {
    if (!me.permissions.has(PermissionFlagsBits.ModerateMembers)) return { ok: false, reason: 'I lack Timeout Members' };
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return { ok: false, reason: 'admins cannot be timed out' };
    return { ok: false, reason: 'their role is above mine' };
  }
  const channel = member.voice.channel;
  if (channel && !channel.permissionsFor(me)?.has(PermissionFlagsBits.MoveMembers)) {
    return { ok: false, reason: 'I lack Move Members (needed to disconnect)' };
  }
  return { ok: true, reason: cfg.dryRun ? 'can act (dry run is on)' : 'can act' };
}

function rightsLabel(member) {
  const r = checkRights(member);
  return r.ok ? `✅ ${r.reason}` : `🛡️ protected: ${r.reason}`;
}

function nameOf(member) {
  return `${member.displayName}${member.user.bot ? ' (bot)' : ''}`;
}

function leaveGuild(guildId) {
  const session = sessions.get(guildId);
  if (session) session.monitor.destroy();
  sessions.delete(guildId);
  const conn = getVoiceConnection(guildId);
  if (conn) conn.destroy();
}

/** Join the busiest voice channel, stay while people are there, leave when it empties. */
async function autoJoin(guild) {
  const cfg = getConfig(guild.id);
  const session = sessions.get(guild.id);
  const current = session && guild.channels.cache.get(session.channelId);

  if (current && humansIn(current) > 0) return; // people still here: stay put
  if (!cfg.autoJoin && !(session && session.manual)) {
    if (session) leaveGuild(guild.id);
    return;
  }

  const me = guild.members.me;
  const candidates = guild.channels.cache
    .filter((c) => c.isVoiceBased() && humansIn(c) > 0)
    .filter((c) => c.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]))
    .sort((a, b) => humansIn(b) - humansIn(a));

  const target = cfg.autoJoin ? candidates.first() : null;
  if (target) {
    await joinChannel(target).catch((e) => log(`[${guild.name}] auto-join failed:`, e.message));
  } else if (session) {
    log(`[${guild.name}] channel empty, leaving`);
    leaveGuild(guild.id);
  }
}

function scheduleAutoJoin(guild) {
  clearTimeout(pendingChecks.get(guild.id));
  pendingChecks.set(
    guild.id,
    setTimeout(() => {
      pendingChecks.delete(guild.id);
      autoJoin(guild).catch((e) => log('autoJoin error:', e));
    }, 1500),
  );
}

// ---------------------------------------------------------------- enforcement

async function notify(guild, content) {
  const cfg = getConfig(guild.id);
  const session = sessions.get(guild.id);
  const channelId = cfg.logChannelId || session?.channelId;
  const channel = channelId && guild.channels.cache.get(channelId);
  log(`[${guild.name}] ${content}`);
  if (!channel?.isTextBased()) return;
  await channel.send({ content, allowedMentions: { users: [] } }).catch(() => {});
}

/**
 * Warn or act on a member.
 * @param {{ what: string, detail: string }} why  what: short description ("mic too loud"); detail: the numbers
 */
async function enforce(guild, userId, { what, detail }) {
  const cfg = memberConfig(guild.id, userId); // this member's own warnings/action/timeout
  const member = await guild.members.fetch(userId).catch(() => null);
  const who = member ? nameOf(member) : userId;
  log(`[${guild.name}] 🚨 ${who}: ${what} ${detail}`);
  const skip = (why) => log(`[${guild.name}]    ↳ not acting on ${who}: ${why}`);

  if (!member) return skip('could not find them in the server');
  checkInMember(member, { quiet: true });
  if (member.user.bot && !cfg.includeBots) return skip('they are a bot (turn on with /micguard set include_bots:True)');

  // Only act on people who are actually in the channel the bot is listening to.
  const session = sessions.get(guild.id);
  if (!session || member.voice.channelId !== session.channelId) return skip('they are not in my voice channel');

  if (cfg.exemptAdmins && member.permissions.has(PermissionFlagsBits.Administrator)) {
    return skip('they are an administrator (change with /micguard set exempt_admins:False)');
  }
  if (member.roles.cache.some((r) => cfg.exemptRoleIds.includes(r.id))) return skip('they have an exempt role');

  const key = `${guild.id}:${userId}`;
  const now = Date.now();
  let s = strikes.get(key);
  if (!s || now - s.last > cfg.strikeResetMinutes * 60_000) s = { count: 0, last: now };
  s.last = now;

  if (s.count < cfg.warnings) {
    s.count++;
    strikes.set(key, s);
    await notify(guild, `⚠️ ${member} ${what} ${detail}. Warning ${s.count}/${cfg.warnings}.`);
    return;
  }
  strikes.delete(key);

  const reason = `MicGuard: ${what} ${detail}`.slice(0, 500);
  if (cfg.dryRun) {
    await notify(guild, `🧪 [dry run] Would ${cfg.action} ${member}: ${what} ${detail}`);
    return;
  }

  try {
    if (cfg.action === 'kick') {
      await member.kick(reason);
    } else if (cfg.action === 'timeout') {
      await member.timeout(cfg.timeoutMinutes * 60_000, reason);
      await member.voice.disconnect(reason).catch(() => {});
    } else {
      await member.voice.disconnect(reason);
    }
    const verb = { kick: 'Kicked', timeout: `Timed out (${cfg.timeoutMinutes} min)`, disconnect: 'Disconnected' }[cfg.action];
    await notify(guild, `🔇 ${verb} ${member}: ${what} ${detail}`);
  } catch (err) {
    await notify(
      guild,
      `❌ Tried to ${cfg.action} ${member} but failed: ${err.message}. Check my permissions and that my role is above theirs.`,
    );
  }
}

function handleLoud(guild, userId, { peakDb, loudMs, thresholdDb }) {
  return enforce(guild, userId, {
    what: 'mic too loud',
    detail: `(peak ${fmtDb(peakDb)} over their ${thresholdDb} dB limit, ${(loudMs / 1000).toFixed(1)}s loud)`,
  });
}

// ---------------------------------------------------------------- video spam

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v|wmv|flv|3gp)(\?|#|$)/i;
const VIDEO_LINK = /https?:\/\/\S+?\.(mp4|mov|webm|mkv|avi|m4v|wmv|flv|3gp)(\?\S*)?(?=\s|$)/gi;

function countVideos(message) {
  let n = 0;
  for (const a of message.attachments.values()) {
    if (a.contentType?.startsWith('video/') || VIDEO_EXT.test(a.name || '')) n++;
  }
  n += (message.content.match(VIDEO_LINK) || []).length;
  return n;
}

async function onMessage(message) {
  if (!message.inGuild() || message.author.id === client.user.id) return;
  const guild = message.guild;
  let cfg = getConfig(guild.id);
  if (!cfg.videoFilter) return;
  if (message.author.bot && !cfg.includeBots) return;

  const videos = countVideos(message);
  if (!videos) return;

  const member = message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
  if (!member) return;
  const g = `[${guild.name}]`;
  const who = `${nameOf(member)} (@${member.user.username})`;
  const skip = (why) => log(`${g} 🎞️ ${who} posted ${videos} video(s) in #${message.channel.name}: not checked, ${why}`);
  // Only members whose saved profile has the video rule on are checked.
  const profile = findProfile(guild.id, member);
  if (!profile) return skip('not saved in the database yet (they need to join voice once)');
  if (!profile.videoRule) return skip('the video rule is off on their page');
  cfg = memberConfig(guild.id, member.id); // their own video limit, window, warnings and timeout
  if (cfg.exemptAdmins && member.permissions.has(PermissionFlagsBits.Administrator)) return skip('admins are exempt');
  if (member.roles.cache.some((r) => cfg.exemptRoleIds.includes(r.id))) return skip('they have an exempt role');

  const key = `${guild.id}:${member.id}`;
  const now = Date.now();
  const windowMs = cfg.videoWindowSeconds * 1000;
  const times = (videoPosts.get(key) || []).filter((t) => now - t < windowMs);
  for (let i = 0; i < videos; i++) times.push(now);

  if (times.length <= cfg.videoLimit) {
    videoPosts.set(key, times);
    log(`${g} 🎞️ ${who} posted ${videos} video(s): ${times.length}/${cfg.videoLimit} allowed in ${cfg.videoWindowSeconds}s`);
    return;
  }
  videoPosts.delete(key); // start counting again, so one burst counts as one offence

  const what = `${times.length} videos in ${cfg.videoWindowSeconds}s (limit ${cfg.videoLimit})`;
  const mins = cfg.videoTimeoutMinutes;
  const length = mins % 1440 === 0 ? `${mins / 1440} day(s)` : mins % 60 === 0 ? `${mins / 60} hour(s)` : `${mins} min`;
  log(`[${guild.name}] 🎞️ ${nameOf(member)} posted ${what} in #${message.channel.name}`);
  const say = (content) =>
    message.channel
      .send({ content, allowedMentions: { users: [member.id] } })
      .catch((e) => log(`[${guild.name}]    ↳ couldn't post in #${message.channel.name}: ${e.message}`));

  // ---- warning
  const strike = getVideoStrike(guild.id, member.id, cfg.videoWarningHours);
  if (strike.count < cfg.videoWarnings) {
    const count = strike.count + 1;
    const last = count >= cfg.videoWarnings;
    const text =
      `⚠️ ${member}, you posted ${what}. **Spam posting videos is not allowed.** ` +
      `Warning ${count}/${cfg.videoWarnings}${last ? `: next time you get a ${length} timeout.` : '.'}`;
    if (cfg.dryRun) {
      await notify(guild, `🧪 [dry run] Would warn ${member} in ${message.channel} (${count}/${cfg.videoWarnings}): ${what}.`);
      return;
    }
    setVideoStrike(guild.id, member.id, count);
    await message
      .reply({ content: text, allowedMentions: { users: [member.id], repliedUser: true } })
      .catch(() => say(text)); // the message may already be deleted
    return;
  }

  // ---- timeout
  const reason = `MicGuard: spam posting videos, ${what}, after ${cfg.videoWarnings} warning(s)`.slice(0, 500);
  if (cfg.dryRun) {
    await notify(guild, `🧪 [dry run] Would time out ${member} for ${length}: ${what} after ${cfg.videoWarnings} warning(s).`);
    return;
  }
  if (!member.moderatable) {
    const why = !guild.members.me.permissions.has(PermissionFlagsBits.ModerateMembers)
      ? 'I lack the Timeout Members permission'
      : member.permissions.has(PermissionFlagsBits.Administrator)
        ? 'admins cannot be timed out'
        : 'their role is above mine (or they own the server)';
    log(`[${guild.name}]    ↳ couldn't time out ${nameOf(member)}: ${why}`);
    await say(`❌ ${member} should get a timeout for spam posting videos, but I can't: ${why}.`);
    return;
  }
  try {
    await member.timeout(mins * 60_000, reason);
    setVideoStrike(guild.id, member.id, 0); // start fresh after the timeout
    log(`[${guild.name}]    ↳ timed out ${nameOf(member)} for ${length}`);
    await say(`🔇 ${member} has been timed out for ${length} for spam posting videos: ${what}, after ${cfg.videoWarnings} warning(s).`);
  } catch (e) {
    log(`[${guild.name}]    ↳ timeout failed: ${e.message}`);
    await say(`❌ Tried to time out ${member} for spam posting videos but failed: ${e.message}`);
  }
}

// Forget old video timestamps so the map doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [key, times] of videoPosts) {
    const [g, u] = key.split(':');
    const cfg = memberConfig(g, u);
    if (!times.some((t) => now - t < cfg.videoWindowSeconds * 1000)) videoPosts.delete(key);
  }
}, 5 * 60_000).unref();

// ---------------------------------------------------------------- message endings (just for fun)
//
// Set on a member's page: everything they type gets your text added to the end. A bot can't edit
// someone else's message, so the bot deletes theirs and reposts it through a webhook with their name
// and avatar. Only kept in memory: cleared when the bot restarts.

/** `${guildId}:${userId}` -> { enabled, text, error } */
const endings = new Map();
/** channelId -> webhook the bot made for reposting */
const webhooks = new Map();
const WEBHOOK_NAME = 'MicGuard echo';

function getEnding(guildId, userId) {
  return endings.get(`${guildId}:${userId}`) || { enabled: false, text: '', error: null };
}

function setEnding(guildId, userId, { enabled, text }) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false');
  if (typeof text !== 'string' || text.length > 200) throw new Error('text must be at most 200 characters');
  if (!enabled && !text) endings.delete(`${guildId}:${userId}`);
  else endings.set(`${guildId}:${userId}`, { enabled, text, error: null });
}

async function webhookFor(channel) {
  const cached = webhooks.get(channel.id);
  if (cached) return cached;
  const existing = (await channel.fetchWebhooks()).find((w) => w.name === WEBHOOK_NAME && w.owner?.id === client.user.id);
  const hook = existing || (await channel.createWebhook({ name: WEBHOOK_NAME, reason: 'MicGuard message endings' }));
  webhooks.set(channel.id, hook);
  return hook;
}

/** Returns true if the message was reposted with the ending (the original is then deleted). */
async function applyEnding(message) {
  if (!message.inGuild() || message.webhookId || message.author.id === client.user.id || message.system) return false;
  const ending = getEnding(message.guild.id, message.author.id);
  if (!ending.enabled || !ending.text.trim()) return false;

  // Webhooks live on the channel; in a thread, post through the parent and target the thread.
  const thread = message.channel.isThread() ? message.channel : null;
  const channel = thread ? thread.parent : message.channel;
  const g = `[${message.guild.name}]`;
  const fail = (why) => {
    ending.error = why;
    log(`${g} ✏️ couldn't add the ending to @${message.author.username}'s message in #${message.channel.name}: ${why}`);
    return false;
  };
  if (!channel || typeof channel.createWebhook !== 'function') return fail("webhooks don't work in this kind of channel");
  const perms = channel.permissionsFor(message.guild.members.me);
  if (!perms?.has(PermissionFlagsBits.ManageWebhooks)) return fail('I need the Manage Webhooks permission');
  if (!perms?.has(PermissionFlagsBits.ManageMessages)) return fail('I need the Manage Messages permission');

  const original = message.content;
  const content = (original ? `${original} ${ending.text.trim()}` : ending.text.trim()).slice(0, 2000);
  const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
  try {
    const hook = await webhookFor(channel);
    await hook.send({
      content,
      username: (member?.displayName || message.author.username).slice(0, 80),
      avatarURL: (member ?? message.author).displayAvatarURL(),
      files: [...message.attachments.values()].map((a) => ({ attachment: a.url, name: a.name })),
      allowedMentions: { parse: [] }, // the original already pinged anyone it mentioned
      threadId: thread?.id,
    });
  } catch (e) {
    webhooks.delete(channel.id); // the webhook may have been deleted; make a new one next time
    return fail(e.message);
  }
  await message.delete().catch((e) => fail(`reposted, but couldn't delete the original: ${e.message}`));
  ending.error = null;
  log(`${g} ✏️ @${message.author.username}: "${original.slice(0, 60)}" → "${content.slice(0, 80)}"`);
  return true;
}

// ---------------------------------------------------------------- commands

function describeConfig(guild) {
  const c = getConfig(guild.id);
  const session = sessions.get(guild.id);
  const roles = c.exemptRoleIds.map((id) => `<@&${id}>`).join(', ') || 'none';
  return [
    `**Listening in:** ${session ? `<#${session.channelId}>` : 'not in voice'}`,
    `**Trigger:** louder than **${c.thresholdDb} dB** for **${c.loudMs} ms** within **${c.windowMs} ms**`,
    `**Action:** ${c.action}${c.action === 'timeout' ? ` (${c.timeoutMinutes} min)` : ''} after **${c.warnings}** warning(s)`,
    `**Auto-join:** ${c.autoJoin ? 'on' : 'off'} · **Dry run:** ${c.dryRun ? 'on' : 'off'} · **Exempt admins:** ${c.exemptAdmins ? 'yes' : 'no'}`,
    `**Include bots:** ${c.includeBots ? 'yes' : 'no'}`,
    `**Volume filter:** ${c.volumeFilter ? 'on' : 'off'}`,
    `**Video filter:** ${c.videoFilter ? `on — warn after more than **${c.videoLimit}** video(s) in **${c.videoWindowSeconds}s**` : 'off'}${
      c.videoFilter && !messageContentEnabled ? ' ⚠️ needs the Message Content intent (see README)' : ''
    }`,
    `**Video punishment:** **${c.videoTimeoutMinutes} min** timeout after **${c.videoWarnings}** warning(s); warnings last ${
      c.videoWarningHours ? `**${c.videoWarningHours} h**` : '**forever**'
    }`,
    (() => {
      const on = listProfiles(guild.id).filter((p) => p.videoRule);
      return `**Video rule applies to:** ${on.length ? on.map((p) => `<@${p.userId}>`).join(', ') : 'nobody yet (choose members on the control page or with `/micguard videouser`)'}`;
    })(),
    `**Exempt roles:** ${roles}`,
    `**Log channel:** ${c.logChannelId ? `<#${c.logChannelId}>` : 'voice channel chat'}`,
  ].join('\n');
}

async function onCommand(interaction) {
  const { guild } = interaction;
  const sub = interaction.options.getSubcommand();
  const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

  if (sub === 'join') {
    const channel = interaction.member.voice.channel;
    if (!channel) return reply('Join a voice channel first, then run this.');
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      await joinChannel(channel, { manual: true });
      return interaction.editReply(`Listening in ${channel}.`);
    } catch (e) {
      return interaction.editReply(e.message);
    }
  }

  if (sub === 'leave') {
    leaveGuild(guild.id);
    updateConfig(guild.id, { autoJoin: false });
    return reply('Left voice and turned auto-join off. Use `/micguard set auto_join:True` or `/micguard join` to start again.');
  }

  if (sub === 'status') return reply(describeConfig(guild));

  if (sub === 'levels') {
    const session = sessions.get(guild.id);
    if (!session) return reply("I'm not in a voice channel, so I can't hear anyone.");
    const rows = session.monitor.levels();
    if (!rows.length) return reply('Nobody has spoken in the last 10 seconds.');
    const c = getConfig(guild.id);
    const lines = rows.map((r) => `<@${r.userId}> peak **${fmtDb(r.peakDb)}**, average ${fmtDb(r.avgDb)}`);
    return reply(`Last 10 seconds (threshold is **${c.thresholdDb} dB**):\n${lines.join('\n')}`);
  }

  if (sub === 'videouser') {
    const user = interaction.options.getUser('user');
    const clear = interaction.options.getBoolean('clear');
    let msg = '';
    if (clear) {
      for (const p of listProfiles(guild.id)) if (p.videoRule) updateProfile(guild.id, p.username, { videoRule: false });
      msg = 'Turned the video rule off for everyone. ';
    }
    if (user) {
      const member = await guild.members.fetch(user.id).catch(() => null);
      if (!member) return reply(`${user} isn't in this server.`);
      const p = checkInMember(member, { quiet: true }) || checkIn(guild.id, member).profile;
      updateProfile(guild.id, p.username, { videoRule: !p.videoRule });
      msg += `${user} ${p.videoRule ? 'now falls under' : 'no longer falls under'} the video rule (saved to the database). `;
    }
    const ids = listProfiles(guild.id).filter((p) => p.videoRule).map((p) => p.userId);
    const list = ids.map((id) => `<@${id}>`).join(', ');
    return reply(
      msg +
        (ids.length
          ? `\nThe video rule applies only to: ${list}`
          : '\nNobody is chosen, so no messages are checked for videos.') +
        (getConfig(guild.id).videoFilter ? '' : '\n(The video filter is off. Turn it on with `/micguard set video_filter:True`.)'),
    );
  }

  if (sub === 'videowarnings') {
    const user = interaction.options.getUser('user', true);
    const c = memberConfig(guild.id, user.id);
    if (interaction.options.getBoolean('reset')) {
      setVideoStrike(guild.id, user.id, 0);
      return reply(`Cleared ${user}'s video warnings.`);
    }
    const { count } = getVideoStrike(guild.id, user.id, c.videoWarningHours);
    return reply(
      `${user} has **${count}/${c.videoWarnings}** active video warning(s). Once they reach ${c.videoWarnings}, their next offence gets a ${c.videoTimeoutMinutes} min timeout.`,
    );
  }

  if (sub === 'exempt') {
    const role = interaction.options.getRole('role', true);
    const ids = new Set(getConfig(guild.id).exemptRoleIds);
    const added = !ids.has(role.id);
    added ? ids.add(role.id) : ids.delete(role.id);
    updateConfig(guild.id, { exemptRoleIds: [...ids] });
    return reply(`${role} is ${added ? 'now exempt' : 'no longer exempt'}.`);
  }

  if (sub === 'set') {
    const o = interaction.options;
    const patch = {};
    const map = {
      threshold_db: ['thresholdDb', o.getNumber('threshold_db')],
      loud_ms: ['loudMs', o.getInteger('loud_ms')],
      window_ms: ['windowMs', o.getInteger('window_ms')],
      action: ['action', o.getString('action')],
      timeout_minutes: ['timeoutMinutes', o.getInteger('timeout_minutes')],
      warnings: ['warnings', o.getInteger('warnings')],
      auto_join: ['autoJoin', o.getBoolean('auto_join')],
      dry_run: ['dryRun', o.getBoolean('dry_run')],
      exempt_admins: ['exemptAdmins', o.getBoolean('exempt_admins')],
      include_bots: ['includeBots', o.getBoolean('include_bots')],
      volume_filter: ['volumeFilter', o.getBoolean('volume_filter')],
      video_filter: ['videoFilter', o.getBoolean('video_filter')],
      video_limit: ['videoLimit', o.getInteger('video_limit')],
      video_window_seconds: ['videoWindowSeconds', o.getInteger('video_window_seconds')],
      video_warnings: ['videoWarnings', o.getInteger('video_warnings')],
      video_warning_hours: ['videoWarningHours', o.getInteger('video_warning_hours')],
      video_timeout_minutes: ['videoTimeoutMinutes', o.getInteger('video_timeout_minutes')],
      log_channel: ['logChannelId', o.getChannel('log_channel')?.id ?? null],
    };
    for (const [key, value] of Object.values(map)) if (value !== null) patch[key] = value;
    if (!Object.keys(patch).length) return reply('Fill in at least one option.\n\n' + describeConfig(guild));

    const next = { ...getConfig(guild.id), ...patch };
    if (next.loudMs > next.windowMs) return reply('`loud_ms` cannot be longer than `window_ms`.');

    updateConfig(guild.id, patch);
    if ('autoJoin' in patch) scheduleAutoJoin(guild);
    return reply('Saved.\n\n' + describeConfig(guild));
  }
}

// ---------------------------------------------------------------- wiring

async function registerCommands(guild) {
  // Per-server registration shows up instantly (global commands can take up to an hour).
  await guild.commands.set(commands).catch((e) => log(`[${guild.name}] couldn't register commands:`, e.message));
}

client.once(Events.ClientReady, async () => {
  log(`Logged in as ${client.user.tag} in ${client.guilds.cache.size} server(s)`);
  startWebServer({
    client,
    sessions,
    getConfig,
    updateConfig,
    checkRights,
    canSeeVideos: () => messageContentEnabled,
    getVideoStrikes,
    profiles: { checkIn: checkInMember, findProfile, memberConfig, updateProfile, forgetProfile, listProfiles },
    setVideoStrike,
    endings: { get: getEnding, set: setEnding },
    onConfigChange: (guild, patch) => {
      log(`[${guild.name}] settings changed from control page: ${JSON.stringify(patch)}`);
      if ('autoJoin' in patch) scheduleAutoJoin(guild);
    },
    port: Number(process.env.WEB_PORT) || 3000,
    log,
  });
  for (const guild of client.guilds.cache.values()) {
    await registerCommands(guild);
    scheduleAutoJoin(guild);
  }
});

client.on(Events.GuildCreate, async (guild) => {
  log(`Added to ${guild.name}`);
  await registerCommands(guild);
  scheduleAutoJoin(guild);
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (oldState.channelId === newState.channelId || newState.id === client.user.id) return;
  const guild = newState.guild;
  const session = sessions.get(guild.id);
  if (session && newState.member) {
    if (newState.channelId === session.channelId) {
      log(`[${guild.name}] ➡️  ${nameOf(newState.member)} joined my channel — ${rightsLabel(newState.member)}`);
      checkInMember(newState.member);
    }
    else if (oldState.channelId === session.channelId) log(`[${guild.name}] ⬅️  ${nameOf(newState.member)} left my channel`);
  }
  if (!newState.member?.user.bot) scheduleAutoJoin(guild);
});

client.on(Events.MessageCreate, async (message) => {
  // Video check first, on the original message; then the fun message ending (which reposts it).
  await onMessage(message).catch((e) => log('onMessage error:', e));
  await applyEnding(message).catch((e) => log('ending error:', e));
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'micguard' || !interaction.inGuild()) return;
  try {
    await onCommand(interaction);
  } catch (err) {
    log('Command error:', err);
    const msg = { content: `Something went wrong: ${err.message}`, flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) interaction.editReply(msg).catch(() => {});
    else interaction.reply(msg).catch(() => {});
  }
});

const shutdown = () => {
  for (const id of sessions.keys()) leaveGuild(id);
  client.destroy().finally(() => {
    closeDb();
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Ask Discord whether the Message Content intent is turned on for this bot. Requesting it while it's
// off makes Discord refuse the login, so only request it when it's allowed.
async function start() {
  try {
    const res = await fetch('https://discord.com/api/v10/applications/@me', {
      headers: { Authorization: `Bot ${token.replace(/^Bot\s+/i, '')}` },
    });
    if (res.ok) {
      const { flags = 0 } = await res.json();
      const GATEWAY_MESSAGE_CONTENT = 1 << 18;
      const GATEWAY_MESSAGE_CONTENT_LIMITED = 1 << 19;
      messageContentEnabled = (flags & (GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0;
    }
  } catch (e) {
    log(`Couldn't check bot settings: ${e.message}`);
  }

  // The client's intents are frozen after it's created: add() returns a new copy, so store it.
  const wanted = [GatewayIntentBits.GuildMessages];
  if (messageContentEnabled) wanted.push(GatewayIntentBits.MessageContent);
  client.options.intents = client.options.intents.add(...wanted);
  log(`Listening for: ${client.options.intents.toArray().join(', ')}`);
  if (!messageContentEnabled) {
    log(
      "⚠️  Message Content intent is off, so the video filter can't see attachments. Turn it on at " +
        'https://discord.com/developers/applications → your app → Bot → Message Content Intent, then restart.',
    );
  }
  await client.login(token);
}

start().catch((e) => {
  console.error('Failed to start:', e.message);
  process.exit(1);
});
