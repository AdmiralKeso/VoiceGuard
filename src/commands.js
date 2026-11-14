const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, InteractionContextType } = require('discord.js');

const micguard = new SlashCommandBuilder()
  .setName('micguard')
  .setDescription('Automatically remove people who are way too loud in voice')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((s) => s.setName('join').setDescription('Join the voice channel you are in and start listening'))
  .addSubcommand((s) => s.setName('leave').setDescription('Leave voice and turn auto-join off'))
  .addSubcommand((s) => s.setName('status').setDescription('Show current settings'))
  .addSubcommand((s) => s.setName('levels').setDescription('Show how loud everyone has been in the last 10 seconds (for tuning)'))
  .addSubcommand((s) =>
    s
      .setName('exempt')
      .setDescription('Toggle a role that the bot will never act on')
      .addRoleOption((o) => o.setName('role').setDescription('Role to toggle').setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName('videouser')
      .setDescription('Choose which members have their messages checked for videos')
      .addUserOption((o) => o.setName('user').setDescription('Member to add or remove'))
      .addBooleanOption((o) => o.setName('clear').setDescription('Remove everyone from the list (then nobody is checked)')),
  )
  .addSubcommand((s) =>
    s
      .setName('videowarnings')
      .setDescription("Show or clear a member's video spam warnings")
      .addUserOption((o) => o.setName('user').setDescription('Member to check').setRequired(true))
      .addBooleanOption((o) => o.setName('reset').setDescription('Clear their warnings')),
  )
  .addSubcommand((s) =>
    s
      .setName('set')
      .setDescription('Change settings (only the options you fill in are changed)')
      .addNumberOption((o) =>
        o.setName('threshold_db').setDescription('Loudness that counts as too loud, -60 to 0 (default -14; closer to 0 = louder)').setMinValue(-60).setMaxValue(0),
      )
      .addIntegerOption((o) =>
        o.setName('loud_ms').setDescription('Milliseconds of loud audio needed to trigger (default 1500)').setMinValue(100).setMaxValue(30000),
      )
      .addIntegerOption((o) =>
        o.setName('window_ms').setDescription('Rolling window the loud time is counted in (default 3000)').setMinValue(200).setMaxValue(60000),
      )
      .addStringOption((o) =>
        o
          .setName('action')
          .setDescription('What to do when triggered')
          .addChoices(
            { name: 'Disconnect from voice', value: 'disconnect' },
            { name: 'Timeout (and disconnect)', value: 'timeout' },
            { name: 'Kick from server', value: 'kick' },
          ),
      )
      .addIntegerOption((o) => o.setName('timeout_minutes').setDescription('Length of the timeout action').setMinValue(1).setMaxValue(40320))
      .addIntegerOption((o) => o.setName('warnings').setDescription('Warnings before acting (0 = act immediately)').setMinValue(0).setMaxValue(10))
      .addBooleanOption((o) => o.setName('auto_join').setDescription('Automatically join whichever voice channel people are in'))
      .addBooleanOption((o) => o.setName('dry_run').setDescription('Only log what would happen, never actually act'))
      .addBooleanOption((o) => o.setName('exempt_admins').setDescription('Never act on administrators'))
      .addBooleanOption((o) => o.setName('volume_filter').setDescription('Act on people who are too loud'))
      .addBooleanOption((o) => o.setName('include_bots').setDescription('Also act on other bots, e.g. music bots (useful for testing)'))
      .addBooleanOption((o) => o.setName('video_filter').setDescription('Warn, then time out, chosen members who spam videos in chat'))
      .addIntegerOption((o) => o.setName('video_limit').setDescription('Videos allowed within the time window (default 3)').setMinValue(1).setMaxValue(50))
      .addIntegerOption((o) =>
        o.setName('video_window_seconds').setDescription('Time window for the video limit, in seconds (default 60)').setMinValue(5).setMaxValue(3600),
      )
      .addIntegerOption((o) =>
        o.setName('video_warnings').setDescription('Warnings before a timeout for video spam (default 1, 0 = timeout right away)').setMinValue(0).setMaxValue(10),
      )
      .addIntegerOption((o) =>
        o.setName('video_warning_hours').setDescription('How long a video warning counts, in hours (default 24, 0 = forever)').setMinValue(0).setMaxValue(8760),
      )
      .addIntegerOption((o) =>
        o.setName('video_timeout_minutes').setDescription('Length of the video spam timeout (default 60, max 40320 = 28 days)').setMinValue(1).setMaxValue(40320),
      )
      .addChannelOption((o) =>
        o.setName('log_channel').setDescription('Text channel for warnings and logs').addChannelTypes(ChannelType.GuildText),
      ),
  );

module.exports = { commands: [micguard.toJSON()] };
