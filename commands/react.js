// commands/react.js
//
// The /react command. "/react list" shows this server's Fixed React and Random React channels.
// (Channels are turned on and off with /fixedreact and /randomreact.)
//
// Only people with the "Manage Channels" permission can see and use this command.
// Server admins can change that in Server Settings > Integrations.

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } = require('discord.js');
const { listChannels, TYPES } = require('../services/reactionChannels');

// Never put more than this many channels on one line, to stay inside Discord's message limit.
const LIST_LIMIT = 40;

// This server's channels, under each of the two headings.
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

module.exports = {
  // "data" is what Discord shows in its command menu.
  data: new SlashCommandBuilder()
    .setName('react') // must match the file name (react.js)
    .setDescription('See the channels where the bot reacts to every message.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels) // who can see and use it
    .setContexts(InteractionContextType.Guild) // servers only, not direct messages
    .addSubcommand((sub) => sub.setName('list').setDescription("Show this server's Fixed React and Random React channels.")),

  // "execute" runs every time someone uses /react.
  async execute(interaction) {
    // Talking to Google takes a moment, and Discord only waits 3 seconds for a reply.
    // "Ephemeral" means only the person who used the command can see the reply.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    await interaction.editReply({ content: await buildList(interaction.guild), allowedMentions: { parse: [] } });
  },
};
