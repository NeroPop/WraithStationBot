// services/reactionChannels.js
//
// The brain behind "Fixed React" and "Random React" channels. In those channels the bot adds
// emoji reactions to EVERY new message.
//
//   Fixed React   the same emotes on every message, always in the same order
//   Random React  2 or 3 different emotes picked at random, in a random order
//
// Which channels are which is saved in the "Reactions" tab of a Google Sheet, one row per
// channel, so a channel can only ever be one of the two and a restart loses nothing.
// The /fixedreact and /randomreact commands add and remove channels.
//
// GOOD TO KNOW
//   - Everyone's messages get reactions: people, other bots, and this bot's own posts.
//   - Threads and forum posts are ignored.
//   - "Someone joined" and "someone boosted" messages get reactions. Other Discord notices
//     (such as "pinned a message") do not.
//
// The emotes and numbers are in config.js. The sheet's ID is there too.

const { MessageFlags, MessageType, PermissionFlagsBits } = require('discord.js');
const { getSheet, ensureHeadings, appendRow } = require('../lib/sheets');
const { sheetIds, reactionChannels: reactionConfig } = require('../config');
const { parseDuration } = require('../lib/timeUtils');
const { randomInt } = require('../lib/random');
const { createQueue } = require('../lib/taskQueue');

// The two kinds of channel. "label" is the word written in the sheet's Type column.
const TYPES = {
  fixed: { label: 'Fixed React', command: 'fixedreact' },
  random: { label: 'Random React', command: 'randomreact' },
};

// ---- Settings (read from config.js) --------------------------------------
// Checks the settings and turns "5m" into a number the code can use. If something in
// config.js is wrong, this says exactly which setting and why.
function readSettings() {
  const emoteList = (list, label) => {
    // Discord allows at most 20 different reactions on one message.
    const usable =
      Array.isArray(list) &&
      list.length >= 1 &&
      list.length <= 20 &&
      list.every((emote) => typeof emote === 'string' && emote.trim() !== '') &&
      new Set(list).size === list.length;

    if (!usable) {
      throw new Error(`config.js: reactionChannels.${label} must be a list of 1 to 20 different emojis.`);
    }
    return [...list];
  };

  const settings = {
    sheetTab: reactionConfig.sheetTab,
    fixedEmotes: emoteList(reactionConfig.fixedEmotes, 'fixedEmotes'),
    randomEmotes: emoteList(reactionConfig.randomEmotes, 'randomEmotes'),
    randomMin: reactionConfig.randomCount?.min,
    randomMax: reactionConfig.randomCount?.max,
    sheetRefreshMs: parseDuration(reactionConfig.sheetRefresh),
  };

  const { randomMin: min, randomMax: max } = settings;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || min > max || max > settings.randomEmotes.length) {
    throw new Error(
      'config.js: reactionChannels.randomCount needs a min of at least 1, and a max that is not smaller ' +
        'than the min or bigger than the number of randomEmotes.'
    );
  }

  if (settings.sheetRefreshMs === null) {
    throw new Error(`config.js: reactionChannels.sheetRefresh "${reactionConfig.sheetRefresh}" is not a length of time, like "5m".`);
  }

  return settings;
}

const SETTINGS = readSettings();

// The column headings of the Reactions tab, in order. The bot writes them itself if the tab is empty.
const HEADINGS = ['Channel ID', 'Channel Name', 'Server', 'Type', 'Added By', 'Added At'];

// ---- What the bot remembers ----------------------------------------------
// Channel ID -> 'fixed' or 'random'. This is a copy of the sheet, so the bot does not have to
// ask Google every time somebody sends a message.
let channels = new Map();

let timer = null; // the repeating re-read of the sheet
const warnedChannels = new Set(); // channels we have already complained about, so we only do it once

// Only one thing may read or change the list at a time.
const runExclusive = createQueue();

// ---- Reading and writing the sheet ---------------------------------------

// Opens the Reactions tab, writing the headings first if the tab is empty.
async function getReactionSheet() {
  const sheet = await getSheet(sheetIds.reactionChannels, SETTINGS.sheetTab);
  await ensureHeadings(sheet, HEADINGS);
  return sheet;
}

// Turns the word in the Type column back into 'fixed' or 'random' (null if it is neither).
function typeFromLabel(text) {
  const word = text.trim().toLowerCase();
  return Object.keys(TYPES).find((type) => TYPES[type].label.toLowerCase() === word) ?? null;
}

// Reads the whole tab into memory. Returns the rows too, so a removal can delete them.
async function loadChannels() {
  const sheet = await getReactionSheet();
  const rows = await sheet.getRows();

  const loaded = new Map();
  for (const row of rows) {
    const channelId = String(row.get('Channel ID') ?? '').trim();
    const type = typeFromLabel(String(row.get('Type') ?? ''));

    // Skip blank or unreadable rows. If a channel is listed twice, the first row wins.
    if (/^\d{15,25}$/.test(channelId) && type && !loaded.has(channelId)) loaded.set(channelId, type);
  }

  channels = loaded;
  return rows;
}

// ---- Functions for the commands ------------------------------------------

// Marks a channel. "details" has: channelId, channelName, serverName, addedBy, type.
// Returns { ok: true } or, if the channel is already on a list, { ok: false, currentType }.
function addChannel(details) {
  return runExclusive(async () => {
    await loadChannels(); // read the sheet fresh, so hand edits are respected

    const currentType = channels.get(details.channelId);
    if (currentType) return { ok: false, currentType };

    // Save first. If saving fails, the command reports a problem and nothing changes.
    await appendRow(sheetIds.reactionChannels, SETTINGS.sheetTab, {
      'Channel ID': details.channelId,
      'Channel Name': details.channelName,
      Server: details.serverName,
      Type: TYPES[details.type].label,
      'Added By': details.addedBy,
      'Added At': new Date().toISOString(),
    });

    channels.set(details.channelId, details.type);
    warnedChannels.delete(details.channelId); // if it breaks again, say so again
    return { ok: true };
  });
}

// Removes a channel's row, but only if it is on the list asked for.
// Returns { ok: true } or { ok: false, currentType } (currentType is null if it is on neither).
function removeChannel(channelId, type) {
  return runExclusive(async () => {
    const rows = await loadChannels();

    const currentType = channels.get(channelId) ?? null;
    if (currentType !== type) return { ok: false, currentType };

    // Delete from the bottom up, so deleting one row does not move the others we still want.
    const matching = rows.filter((row) => String(row.get('Channel ID') ?? '').trim() === channelId);
    for (const row of matching.reverse()) await row.delete();

    channels.delete(channelId);
    return { ok: true };
  });
}

// Every marked channel, as a list of { channelId, type }.
function listChannels() {
  return runExclusive(async () => {
    await loadChannels();
    return [...channels].map(([channelId, type]) => ({ channelId, type }));
  });
}

// ---- Adding the reactions ------------------------------------------------

// The kinds of message that get reactions. Anything else is a Discord notice we leave alone.
const REACTABLE_MESSAGES = [
  MessageType.Default, // an ordinary message
  MessageType.Reply,
  MessageType.ChatInputCommand, // a bot's public answer to a slash command
  MessageType.ContextMenuCommand,
  MessageType.UserJoin, // "Say hi to ..."
  MessageType.GuildBoost,
  MessageType.GuildBoostTier1,
  MessageType.GuildBoostTier2,
  MessageType.GuildBoostTier3,
];

// Discord error codes where there is nothing to do but stop:
//   10008  the message was deleted before we could react
//   90001  the person has blocked the bot's reactions
//   30010  the message already has the maximum number of different reactions
const HARMLESS_ERRORS = [10008, 90001, 30010];

// Missing Access and Missing Permissions.
const PERMISSION_ERRORS = [50001, 50013];

// Which emotes to add, in order.
function pickEmotes(type) {
  if (type === 'fixed') return SETTINGS.fixedEmotes;

  // Shuffle a copy of the list, then take the first 2 or 3. That gives different emotes in a random order.
  const shuffled = [...SETTINGS.randomEmotes];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(0, i);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, randomInt(SETTINGS.randomMin, SETTINGS.randomMax));
}

// Called for every new message. Does nothing unless the channel is on a list.
// It never throws: problems are written to the console.
async function reactToMessage(message) {
  const type = channels.get(message.channelId);
  if (!type) return;

  if (message.channel?.isThread?.()) return; // threads and forum posts are ignored
  if (!REACTABLE_MESSAGES.includes(message.type)) return;
  if (message.flags?.has(MessageFlags.Ephemeral)) return; // "only you can see this" messages

  // One at a time, waiting for each, so they appear in the right order.
  for (const emote of pickEmotes(type)) {
    try {
      await message.react(emote);
    } catch (error) {
      if (HARMLESS_ERRORS.includes(error.code)) return;

      if (PERMISSION_ERRORS.includes(error.code)) {
        if (!warnedChannels.has(message.channelId)) {
          warnedChannels.add(message.channelId);
          console.warn(
            `Cannot react in #${message.channel?.name ?? message.channelId}. ` +
              'The bot needs View Channel, Read Message History and Add Reactions there.'
          );
        }
        return;
      }

      console.error(`Could not add a reaction in #${message.channel?.name ?? message.channelId}: ${error.message}`);
      return;
    }
  }
}

// The permissions the bot is missing in a channel, by name. An empty list means all is well.
function missingPermissions(channel, me) {
  const needed = {
    'View Channel': PermissionFlagsBits.ViewChannel,
    'Read Message History': PermissionFlagsBits.ReadMessageHistory,
    'Add Reactions': PermissionFlagsBits.AddReactions,
  };
  const has = channel.permissionsFor(me);
  return Object.keys(needed).filter((name) => !has?.has(needed[name]));
}

// ---- Starting ------------------------------------------------------------

// Starts the reaction channels. Call this once, when the bot is ready.
// Returns how many channels are marked (0 if the sheet could not be read yet).
async function startReactionChannels() {
  // Re-read the sheet now and then, to pick up changes made by hand.
  // (This starts first, so it also retries if the very first read fails.)
  clearInterval(timer);
  timer = setInterval(() => {
    runExclusive(loadChannels).catch((error) => console.error(`Could not read the Reactions sheet: ${error.message}`));
  }, SETTINGS.sheetRefreshMs);

  await runExclusive(loadChannels);
  return channels.size;
}

// Stops the repeating re-read (used by tests).
function stopReactionChannels() {
  clearInterval(timer);
  timer = null;
}

module.exports = {
  startReactionChannels,
  stopReactionChannels,
  reactToMessage,
  addChannel,
  removeChannel,
  listChannels,
  missingPermissions,
  readSettings,
  settings: SETTINGS,
  TYPES,
};
