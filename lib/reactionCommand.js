// lib/reactionCommand.js
//
// The shared engine behind /fixedreact and /randomreact. The two commands work the same way
// and differ only in which list they change, so the code is written once, here.
//
//   /fixedreact on      mark a channel (the one you are in, unless you pick another).
//                       Add "emotes" to choose its emojis. Run it again to change them.
//   /fixedreact off     stop reacting in that channel
//   (/randomreact has the same two)
//
// To see which channels are marked, use /react list (see commands/react.js).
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
const { addChannel, removeChannel, missingPermissions, settings, TYPES, MAX_EMOTES } = require('../services/reactionChannels');
const { parseEmotes } = require('./emotes');

// The kinds of channel that can be marked (so not threads, forums or categories).
const ALLOWED_CHANNELS = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildVoice, // voice channels have a text chat too
  ChannelType.GuildStageVoice,
];

// What a channel does, in words.
function describe(type, emotes) {
  if (type === 'fixed') {
    return `Every new message there gets ${emotes.join('')}, in that order.`;
  }
  const min = Math.min(settings.randomMin, emotes.length);
  const max = Math.min(settings.randomMax, emotes.length);
  const howMany = min === max ? `${min}` : `${min} to ${max}`;
  return `Every new message there gets ${howMany} of ${emotes.join('')}, picked at random.`;
}

// Reads the "emotes" box. Returns { emotes } (null if the box was left empty) or { problem }.
async function readEmotesOption(interaction, type) {
  const text = interaction.options.getString('emotes');
  if (text === null) return { emotes: null };

  // Get this server's own emojis fresh, so ones added today work too.
  const serverEmojis = text.includes(':') ? await interaction.guild.emojis.fetch() : null;
  const findCustom = ({ id, name }) =>
    (id ? serverEmojis?.get(id) : serverEmojis?.find((emoji) => emoji.name === name))?.toString() ?? null;

  const { emotes, bad } = parseEmotes(text, findCustom);

  if (bad.length > 0) {
    return {
      problem:
        `I could not use: \`${bad.join(' ')}\`\nPick emojis from the emoji menu. ` +
        "Server emojis must be from this server.",
    };
  }
  if (emotes.length === 0) return { problem: 'There were no emojis in the `emotes` box.' };
  if (emotes.length > MAX_EMOTES) return { problem: `Discord allows at most ${MAX_EMOTES} reactions on a message.` };
  if (type === 'random' && emotes.length < settings.randomMin) {
    return { problem: `Random React needs at least ${settings.randomMin} different emojis to choose from.` };
  }

  return { emotes };
}

// A private reply (only the person who used the command can see it).
function privately(interaction, content) {
  return interaction.editReply({ content, allowedMentions: { parse: [] } });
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
      .addSubcommand((sub) =>
        addChannelBox(sub.setName('on').setDescription(`Turn ${label} on for a channel, or change its emojis.`)).addStringOption(
          (option) => option.setName('emotes').setDescription('Which emojis? Leave empty for the usual ones.')
        )
      )
      .addSubcommand((sub) => addChannelBox(sub.setName('off').setDescription(`Turn ${label} off for a channel.`))),

    // "execute" runs every time someone uses the command.
    async execute(interaction) {
      // Talking to Google takes a moment, and Discord only waits 3 seconds for a reply.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const subcommand = interaction.options.getSubcommand();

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

      const { emotes, problem } = await readEmotesOption(interaction, type);
      if (problem) {
        await privately(interaction, problem);
        return;
      }

      const result = await addChannel({
        channelId,
        channelName: channel.name,
        serverName: interaction.guild.name,
        addedBy: interaction.user.username,
        type,
        emotes,
      });

      if (result.ok) {
        const change = result.updated ? `${label} in ${mention} has new emojis.` : `${label} is now on in ${mention}.`;
        await privately(interaction, `${change} ${describe(type, result.emotes)}`);
      } else if (result.currentType === type) {
        await privately(interaction, `${mention} already has ${label}. Fill in \`emotes\` to change which emojis it uses.`);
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
