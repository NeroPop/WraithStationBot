// commands/react.js
//
// The /react command. "/react list" shows this server's Fixed React and Random React channels.
// (Channels are turned on and off with /fixedreact and /randomreact.)
//
// Only people with the "Manage Channels" permission can see and use this command.
// Server admins can change that in Server Settings > Integrations.

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } = require('discord.js');
const { listChannels, TYPES } = require('../services/reactionChannels');

// A little under Discord's limit of 2000 characters for one message.
const MESSAGE_LIMIT = 1900;

// This server's channels and their emojis, under each of the two headings.
async function buildList(guild) {
  const all = await listChannels();

  const lines = Object.keys(TYPES).flatMap((type) => {
    // Keep only the channels that are in THIS server.
    const here = all.filter((entry) => entry.type === type && guild.channels.cache.has(entry.channelId));
    const channelLines = here.map((entry) => `<#${entry.channelId}> ${entry.emotes.join('')}`);

    return [`**${TYPES[type].label}**`, ...(channelLines.length > 0 ? channelLines : ['No channels.']), ''];
  });

  // If it is too long for one message, leave lines off the end and say so.
  let shown = lines.length;
  while (shown > 1 && lines.slice(0, shown).join('\n').length > MESSAGE_LIMIT) shown--;

  const text = lines.slice(0, shown).join('\n').trim();
  return shown < lines.length ? `${text}\n...and more.` : text;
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
