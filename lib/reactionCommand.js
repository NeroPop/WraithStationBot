// lib/reactionCommand.js
//
// The shared engine behind /fixedreact and /randomreact. The two commands work the same way
// and differ only in which list they change, so the code is written once, here.
//
//   /fixedreact on      mark a channel (the one you are in, unless you pick another)
//   /fixedreact off     stop reacting in that channel
//   /fixedreact list    show this server's channels on BOTH lists
//   (/randomreact has the same three)
//
// Only people with the "Manage Channels" permission can see and use these commands.
// Server admins can change that in Server Settings > Integrations.

const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  ChannelType,
  MessageFlags,
} = require('discord.js');
const {
  addChannel,
  removeChannel,
  listChannels,
  missingPermissions,
  settings,
  TYPES,
} = require('../services/reactionChannels');

// The kinds of channel that can be marked (so not threads, forums or categories).
const ALLOWED_CHANNELS = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice, // voice channels have a text chat too
  ChannelType.GuildStageVoice,
];

// Never put more than this many channels on one line of /... list, to stay inside Discord's limit.
const LIST_LIMIT = 40;

// What each kind of channel does, in words.
function describe(type) {
  if (type === 'fixed') {
    return `Every new message there gets ${settings.fixedEmotes.join('')}, in that order.`;
  }
  return (
    `Every new message there gets ${settings.randomMin} to ${settings.randomMax} of ` +
    `${settings.randomEmotes.join('')}, picked at random.`
  );
}

// A private reply (only the person who used the command can see it).
function privately(interaction, content) {
  return interaction.editReply({ content, allowedMentions: { parse: [] } });
}

// The text for /... list: this server's channels, under each of the two headings.
async function buildList(guild) {
  const all = await listChannels();

  return Object.keys(TYPES)
    .map((type) => {
      // Keep only the channels that are in THIS server.
      const here = all.filter((entry) => entry.type === type && guild.channels.cache.has(entry.channelId));

      let names = here.slice(0, LIST_LIMIT).map((entry) => `<#${entry.channelId}>`).join(' ');
      if (here.length > LIST_LIMIT) names += ` and ${here.length - LIST_LIMIT} more`;

      return `**${TYPES[type].label}**\n${names || 'No channels.'}`;
    })
    .join('\n\n');
}

// Makes one of the two commands. "type" is 'fixed' or 'random'.
function createReactionCommand(type) {
  const { label, command } = TYPES[type];

  // The optional "which channel?" box, shared by "on" and "off".
  const addChannelBox = (sub) =>
    sub.addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Which channel? Leave empty for the one you are typing in.')
        .addChannelTypes(...ALLOWED_CHANNELS)
    );

  return {
    // "data" is what Discord shows in its command menu.
    data: new SlashCommandBuilder()
      .setName(command) // must match the file name
      .setDescription(`Control ${label}: the bot reacting to every message in a channel.`)
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels) // who can see and use it
      .setContexts(InteractionContextType.Guild) // servers only, not direct messages
      .addSubcommand((sub) => addChannelBox(sub.setName('on').setDescription(`Turn ${label} on for a channel.`)))
      .addSubcommand((sub) => addChannelBox(sub.setName('off').setDescription(`Turn ${label} off for a channel.`)))
      .addSubcommand((sub) => sub.setName('list').setDescription("Show this server's Fixed React and Random React channels.")),

    // "execute" runs every time someone uses the command.
    async execute(interaction) {
      // Talking to Google takes a moment, and Discord only waits 3 seconds for a reply.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const subcommand = interaction.options.getSubcommand();

      if (subcommand === 'list') {
        await privately(interaction, await buildList(interaction.guild));
        return;
      }

      // The channel they picked, or else the one they are typing in.
      const picked = interaction.options.getChannel('channel');
      const channelId = picked?.id ?? interaction.channelId;
      const mention = `<#${channelId}>`;

      // ---- off -----------------------------------------------------------
      if (subcommand === 'off') {
        const result = await removeChannel(channelId, type);

        if (result.ok) {
          await privately(interaction, `${label} is now off in ${mention}.`);
        } else if (result.currentType) {
          const other = TYPES[result.currentType];
          await privately(interaction, `${mention} has ${other.label}, not ${label}. Use \`/${other.command} off\` to turn it off.`);
        } else {
          await privately(interaction, `${mention} does not have Fixed React or Random React, so there is nothing to turn off.`);
        }
        return;
      }

      // ---- on ------------------------------------------------------------
      const channel = interaction.guild.channels.cache.get(channelId);

      if (!channel) {
        // Threads are not in this list, and nor are channels the bot cannot see at all.
        await privately(interaction, 'I cannot use that channel. Threads and forum posts are not supported.');
        return;
      }

      if (!ALLOWED_CHANNELS.includes(channel.type)) {
        await privately(interaction, `${label} only works in normal channels. Threads and forums are not supported.`);
        return;
      }

      const missing = missingPermissions(channel, interaction.guild.members.me);
      if (missing.length > 0) {
        await privately(interaction, `I cannot react in ${mention}. Please give me **${missing.join(', ')}** there, then try again.`);
        return;
      }

      const result = await addChannel({
        channelId,
        channelName: channel.name,
        serverName: interaction.guild.name,
        addedBy: interaction.user.username,
        type,
      });

      if (result.ok) {
        await privately(interaction, `${label} is now on in ${mention}. ${describe(type)}`);
      } else if (result.currentType === type) {
        await privately(interaction, `${mention} already has ${label}.`);
      } else {
        const other = TYPES[result.currentType];
        await privately(
          interaction,
          `${mention} already has ${other.label}. A channel can only have one of them. Run \`/${other.command} off\` there first.`
        );
      }
    },
  };
}

module.exports = { createReactionCommand };
