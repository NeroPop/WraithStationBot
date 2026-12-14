// commands/birthday.js
//
// The /birthday command. It controls where staff birthdays are announced.
//
//   /birthday on       announce birthdays in a channel (one channel per server)
//   /birthday off      stop announcing in this server
//   /birthday status   show the channel and whose birthday is next
//   /birthday preview  see the next birthday message privately, without pinging anyone
//
// People are NOT added with a command. They are added in the "Birthdays" tab of the staff
// spreadsheet, and ONLY after speaking to Wraith.
//
// Only people with the "Manage Channels" permission can see and use this command.
// Server admins can change that in Server Settings > Integrations.

const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  ChannelType,
  MessageFlags,
} = require('discord.js');
const { setChannel, removeChannel, getStatus, buildMessage, formatDate, settings } = require('../services/birthdays');
const { formatTimeOfDay } = require('../lib/timeUtils');

// The kinds of channel that can be chosen (so not threads, forums or categories).
const ALLOWED_CHANNELS = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice, // voice channels have a text chat too
  ChannelType.GuildStageVoice,
];

// The permissions the bot is missing in a channel, by name. An empty list means all is well.
function missingPermissions(channel, me) {
  const needed = {
    'View Channel': PermissionFlagsBits.ViewChannel,
    'Send Messages': PermissionFlagsBits.SendMessages,
  };
  const has = channel.permissionsFor(me);
  return Object.keys(needed).filter((name) => !has?.has(needed[name]));
}

// A private reply (only the person who used the command can see it). Pings nobody.
function privately(interaction, content) {
  return interaction.editReply({ content, allowedMentions: { parse: [] } });
}

module.exports = {
  // "data" is what Discord shows in its command menu.
  data: new SlashCommandBuilder()
    .setName('birthday') // must match the file name (birthday.js)
    .setDescription('Control the staff birthday announcements.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels) // who can see and use it
    .setContexts(InteractionContextType.Guild) // servers only, not direct messages
    .addSubcommand((sub) =>
      sub
        .setName('on')
        .setDescription('Announce staff birthdays in a channel.')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Which channel? Leave empty for the one you are typing in.')
            .addChannelTypes(...ALLOWED_CHANNELS)
        )
    )
    .addSubcommand((sub) => sub.setName('off').setDescription('Stop announcing birthdays in this server.'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Show the birthday channel and whose birthday is next.'))
    .addSubcommand((sub) => sub.setName('preview').setDescription('See the next birthday message privately. Pings nobody.')),

  // "execute" runs every time someone uses /birthday.
  async execute(interaction) {
    // Talking to Google takes a moment, and Discord only waits 3 seconds for a reply.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const subcommand = interaction.options.getSubcommand();
    const guildChannelIds = new Set(interaction.guild.channels.cache.keys());
    const time = `${formatTimeOfDay(settings.announceMinutes)} (${settings.timezone})`;

    // ---- on --------------------------------------------------------------
    if (subcommand === 'on') {
      const channelId = interaction.options.getChannel('channel')?.id ?? interaction.channelId;
      const channel = interaction.guild.channels.cache.get(channelId);

      if (!channel || !ALLOWED_CHANNELS.includes(channel.type)) {
        await privately(interaction, 'I cannot use that channel. Threads and forums are not supported.');
        return;
      }

      const missing = missingPermissions(channel, interaction.guild.members.me);
      if (missing.length > 0) {
        await privately(interaction, `I cannot post in <#${channelId}>. Please give me **${missing.join(', ')}** there, then try again.`);
        return;
      }

      const result = await setChannel({
        channelId,
        channelName: channel.name,
        serverName: interaction.guild.name,
        setBy: interaction.user.username,
        guildChannelIds,
      });

      if (result.ok) {
        await privately(interaction, `Staff birthdays will be announced in <#${channelId}> at ${time}.`);
      } else if (result.currentId === channelId) {
        await privately(interaction, `Birthdays are already announced in <#${channelId}>.`);
      } else {
        await privately(
          interaction,
          `Birthdays are already announced in <#${result.currentId}>. A server can only have one birthday channel. Run \`/birthday off\` first.`
        );
      }
      return;
    }

    // ---- off -------------------------------------------------------------
    if (subcommand === 'off') {
      const removed = await removeChannel(guildChannelIds);

      await privately(
        interaction,
        removed.length > 0
          ? `Birthday announcements are now off (they were in <#${removed[0]}>).`
          : 'Birthday announcements were not on in this server, so there is nothing to turn off.'
      );
      return;
    }

    // ---- status and preview ----------------------------------------------
    const { channelId, next } = await getStatus(guildChannelIds);

    if (subcommand === 'preview') {
      await privately(
        interaction,
        next
          ? `Next announcement: **${formatDate(next.date)}** at ${time}. Only you can see this preview.\n\n${buildMessage(next.person)}`
          : 'There are no birthdays in the sheet.'
      );
      return;
    }

    await privately(
      interaction,
      [
        channelId ? `Birthday channel: <#${channelId}>` : 'No birthday channel yet. Use `/birthday on`.',
        next ? `Next birthday: <@${next.person.userId}> on ${formatDate(next.date)}.` : 'There are no birthdays in the sheet.',
      ].join('\n')
    );
  },
};
