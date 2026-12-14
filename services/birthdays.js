// services/birthdays.js
//
// The brain behind the staff birthday announcer. On someone's birthday, at 11am UK time, the bot
// posts a message that pings them, in the channel an admin chose with /birthday on.
//
// EVERYTHING ABOUT PEOPLE LIVES IN THE GOOGLE SHEET, never in the code (the code is public).
// The staff spreadsheet has two tabs for this:
//   "Birthdays"          one row per person: Date, Discord ID, Name/Role, Emotes, Last Announced
//   "Birthday Channels"  one row per server: where to post
// DO NOT ADD ANYONE TO THE BIRTHDAYS TAB WITHOUT SPEAKING TO WRAITH.
//
// HOW IT WORKS
//   - Birthdays repeat every year. The Date is written like "17 January" (or "17/01").
//   - Adding "(2026 only)" after a date makes it happen in that year only (handy for testing).
//   - A 29 February birthday is announced on 28 February in years without a 29th.
//   - Only the birthday person is pinged.
//   - If the bot was offline at 11am, it posts as soon as it is back, on the same day only.
//   - "Last Announced" stops anyone being announced twice. The bot fills it in.
//
// The time and tab names are in config.js.

const { getSheet, ensureHeadings, appendRow } = require('../lib/sheets');
const { sheetIds, birthdays: birthdayConfig } = require('../config');
const { parseDuration, parseTimeOfDay, resolveTimeZone, localMinutes, zonedDateParts, addDays } = require('../lib/timeUtils');
const { createQueue } = require('../lib/taskQueue');

// ---- Settings (read from config.js) --------------------------------------
// Turns the friendly text in config.js into numbers the code can use.
// If something in config.js is wrong, this says exactly which setting and why.
function readSettings() {
  const settings = {
    sheetTab: birthdayConfig.sheetTab,
    channelsTab: birthdayConfig.channelsTab,
    announceMinutes: parseTimeOfDay(birthdayConfig.time), // minutes since midnight
    timezone: resolveTimeZone(birthdayConfig.timezone),
    checkEveryMs: birthdayConfig.checkEverySeconds * 1000,
    sheetRefreshMs: parseDuration(birthdayConfig.sheetRefresh),
    retryAfterErrorMs: parseDuration(birthdayConfig.retryAfterError),
  };

  if (settings.announceMinutes === null) {
    throw new Error(`config.js: birthdays.time "${birthdayConfig.time}" is not a time. Use the 24 hour clock, like "11:00".`);
  }
  if (!settings.timezone) {
    throw new Error(`config.js: birthdays.timezone "${birthdayConfig.timezone}" is not a real time zone. Try "Europe/London".`);
  }
  if (!(settings.checkEveryMs >= 5000)) {
    throw new Error('config.js: birthdays.checkEverySeconds must be at least 5.');
  }
  if (settings.sheetRefreshMs === null || settings.retryAfterErrorMs === null) {
    throw new Error('config.js: birthdays.sheetRefresh and retryAfterError must be lengths of time, like "5m".');
  }

  return settings;
}

const SETTINGS = readSettings();

// The column headings of the two tabs, in order.
const BIRTHDAY_HEADINGS = ['Date', 'Discord ID', 'Name/Role', 'Emotes', 'Last Announced'];
const CHANNEL_HEADINGS = ['Channel ID', 'Channel Name', 'Server', 'Set By', 'Set At'];

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

// ---- Reading dates -------------------------------------------------------

// Turns "January", "Jan" or "jan" into 1 (null if it is not a month).
function monthNumber(word) {
  const start = word.toLowerCase();
  if (start.length < 3) return null;
  const index = MONTH_NAMES.findIndex((name) => name.toLowerCase().startsWith(start));
  return index === -1 ? null : index + 1;
}

// Turns what is in the Date column into { month, day, onlyYear }. Returns null if unreadable.
//   "17 January", "17th Jan", "January 17", "17/01" (day first, as in the UK)
//   "15 December (2026 only)" also sets onlyYear. Any other year is ignored: birthdays repeat.
function parseBirthdayDate(text) {
  let input = String(text ?? '').trim().toLowerCase();
  if (input === '') return null;

  let onlyYear = null;
  const only = input.match(/\(?\s*(\d{4})\s+only\s*\)?$/);
  if (only) {
    onlyYear = Number(only[1]);
    input = input.slice(0, only.index).trim();
  }

  let day;
  let month;
  let found;

  if ((found = input.match(/^(\d{1,2})[/.-](\d{1,2})(?:[/.-]\d{2,4})?$/))) {
    day = Number(found[1]);
    month = Number(found[2]);
  } else if ((found = input.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]+)(?:[\s,-]+\d{2,4})?$/))) {
    day = Number(found[1]);
    month = monthNumber(found[2]);
  } else if ((found = input.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:[\s,]+\d{4})?$/))) {
    month = monthNumber(found[1]);
    day = Number(found[2]);
  } else {
    return null;
  }

  // 2028 is a leap year, so this allows 29 February but refuses things like 31 April.
  if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= new Date(Date.UTC(2028, month, 0)).getUTCDate())) return null;

  return { month, day, onlyYear };
}

// Is this person's birthday on the given date?
function isBirthdayOn(person, date) {
  if (person.onlyYear !== null && person.onlyYear !== date.year) return false;
  if (person.month === date.month && person.day === date.day) return true;

  // 29 February is celebrated on the 28th when there is no 29th.
  const leapYear = new Date(Date.UTC(date.year, 2, 0)).getUTCDate() === 29;
  return person.month === 2 && person.day === 29 && !leapYear && date.month === 2 && date.day === 28;
}

// ---- What the bot remembers ----------------------------------------------
let people = []; // the readable rows of the Birthdays tab
let channels = []; // the rows of the Birthday Channels tab: { channelId, channelName }

let discordClient = null; // the Discord bot, set when the announcer starts
let timer = null; // the repeating check
let lastLoadAt = 0; // when we last read the sheet

const announced = new Set(); // posted since the bot started, in case saving to the sheet fails
const retryAt = new Map(); // failed posts: when to try again
const warnedRows = new Set(); // unreadable rows we have already complained about

// Only one thing may read or change these at a time (a check, or a /birthday command).
const runExclusive = createQueue();

// ---- Reading and writing the sheet ---------------------------------------

async function getBirthdaySheet() {
  const sheet = await getSheet(sheetIds.staffList, SETTINGS.sheetTab);
  await ensureHeadings(sheet, BIRTHDAY_HEADINGS);
  return sheet;
}

async function getChannelSheet() {
  const sheet = await getSheet(sheetIds.staffList, SETTINGS.channelsTab);
  await ensureHeadings(sheet, CHANNEL_HEADINGS);
  return sheet;
}

const cell = (row, heading) => String(row.get(heading) ?? '').trim();

// "Last Announced" looks like "2026: 111, 222": the year, then the channels it was posted in.
function parseLastAnnounced(text) {
  const found = text.match(/^(\d{4}):\s*(.*)$/);
  return found ? { year: Number(found[1]), channelIds: found[2].split(',').map((id) => id.trim()).filter(Boolean) } : null;
}

// Turns one row into a person, or null (with one warning) if something in it cannot be read.
function readPerson(row) {
  const dateText = cell(row, 'Date');
  const userId = cell(row, 'Discord ID');
  if (dateText === '' && userId === '') return null; // an empty row

  const date = parseBirthdayDate(dateText);
  const name = cell(row, 'Name/Role');

  if (!date || !/^\d{15,25}$/.test(userId) || name === '') {
    const problem = `Birthdays row ${row.rowNumber} skipped: ${
      !date ? `"${dateText}" is not a date like "17 January"` : name === '' ? 'Name/Role is empty' : 'Discord ID is not a long number'
    }.`;
    if (!warnedRows.has(problem)) console.warn(problem);
    warnedRows.add(problem);
    return null;
  }

  return { ...date, userId, name, emotes: cell(row, 'Emotes'), lastAnnounced: parseLastAnnounced(cell(row, 'Last Announced')) };
}

// Reads both tabs into memory.
async function loadEverything() {
  lastLoadAt = Date.now(); // set first, so a failure waits a while before trying again

  const birthdayRows = await (await getBirthdaySheet()).getRows();
  const channelRows = await (await getChannelSheet()).getRows();

  people = birthdayRows.map(readPerson).filter(Boolean);
  channels = channelRows
    .map((row) => ({ channelId: cell(row, 'Channel ID'), channelName: cell(row, 'Channel Name') }))
    .filter((channel) => /^\d{15,25}$/.test(channel.channelId));
}

// Has this person already been announced in this channel this year?
function alreadyAnnounced(person, channelId, year) {
  if (announced.has(announcedKey(person, channelId, year))) return true;
  const last = person.lastAnnounced;
  return last !== null && last.year === year && last.channelIds.includes(channelId);
}

function announcedKey(person, channelId, year) {
  return `${year}|${person.month}-${person.day}|${person.userId}|${channelId}`;
}

// Writes "Last Announced" for a person. A failure is logged, not thrown: the bot remembers anyway.
async function saveAnnounced(person, channelId, year) {
  try {
    const rows = await (await getBirthdaySheet()).getRows();
    const row = rows.find((candidate) => {
      const date = parseBirthdayDate(cell(candidate, 'Date'));
      return cell(candidate, 'Discord ID') === person.userId && date?.month === person.month && date?.day === person.day;
    });
    if (!row) return; // the row was removed by hand

    const last = parseLastAnnounced(cell(row, 'Last Announced'));
    const ids = last?.year === year ? last.channelIds : [];
    const value = `${year}: ${[...new Set([...ids, channelId])].join(', ')}`;

    row.set('Last Announced', value);
    await row.save({ raw: true }); // raw: save the text exactly as written
    person.lastAnnounced = parseLastAnnounced(value);
  } catch (error) {
    console.error(`Could not save "Last Announced" for a birthday: ${error.message}`);
  }
}

// ---- The message ---------------------------------------------------------

function buildMessage(person) {
  return [
    `# It’s <@${person.userId}>’s birthday! 🎉`,
    `Everyone please join us in wishing ${person.name} a very happy birthday! ${person.emotes}`.trim(),
  ].join('\n');
}

// Posts one announcement. Returns true if it was sent.
async function announce(person, channelId) {
  try {
    const channel = await discordClient.channels.fetch(channelId);
    if (!channel?.isSendable()) throw new Error('the channel cannot be posted in');

    await channel.send({
      content: buildMessage(person),
      allowedMentions: { users: [person.userId] }, // only the birthday person can be pinged
    });
    return true;
  } catch (error) {
    console.error(`Could not post a birthday message in channel ${channelId}: ${error.message}`);
    return false;
  }
}

// ---- The repeating check -------------------------------------------------

// Posts anything that is due right now.
function tick() {
  return runExclusive(async () => {
    // Re-read the sheet now and then, to pick up changes made by hand.
    if (Date.now() - lastLoadAt >= SETTINGS.sheetRefreshMs) {
      try {
        await loadEverything();
      } catch (error) {
        console.error(`Could not read the birthday sheet: ${error.message}`);
      }
    }

    const now = Date.now();
    if (localMinutes(now, SETTINGS.timezone) < SETTINGS.announceMinutes) return; // not 11am yet

    const today = zonedDateParts(now, SETTINGS.timezone);

    for (const person of people.filter((candidate) => isBirthdayOn(candidate, today))) {
      for (const { channelId, channelName } of channels) {
        const key = announcedKey(person, channelId, today.year);
        if (alreadyAnnounced(person, channelId, today.year) || (retryAt.get(key) ?? 0) > now) continue;

        if (await announce(person, channelId)) {
          announced.add(key);
          console.log(`[birthday] Posted a birthday message in #${channelName}`);
          await saveAnnounced(person, channelId, today.year);
        } else {
          retryAt.set(key, now + SETTINGS.retryAfterErrorMs); // try again later, while it is still today
        }
      }
    }
  });
}

// Starts the announcer. Call this once, when the bot is ready.
// Returns how many birthdays and channels were loaded.
async function startBirthdays(client) {
  discordClient = client;

  // The check starts first, so it also retries if the very first read fails.
  clearInterval(timer);
  timer = setInterval(() => {
    tick().catch((error) => console.error('Birthday check failed:', error));
  }, SETTINGS.checkEveryMs);

  await runExclusive(loadEverything);
  await tick(); // in case the bot was offline at 11am

  return { people: people.length, channels: channels.length };
}

// Stops the repeating check (used by tests).
function stopBirthdays() {
  clearInterval(timer);
  timer = null;
}

// ---- Functions for the /birthday command ---------------------------------

// Sets this server's birthday channel. "details" has: channelId, channelName, serverName, setBy,
// and guildChannelIds (a Set of every channel ID in this server).
// Returns { ok: true } or { ok: false, currentId } if the server already has one.
function setChannel(details) {
  return runExclusive(async () => {
    await loadEverything(); // read the sheet fresh, so hand edits are respected

    const current = channels.find((channel) => details.guildChannelIds.has(channel.channelId));
    if (current) return { ok: false, currentId: current.channelId };

    await appendRow(sheetIds.staffList, SETTINGS.channelsTab, {
      'Channel ID': details.channelId,
      'Channel Name': details.channelName,
      Server: details.serverName,
      'Set By': details.setBy,
      'Set At': new Date().toISOString(),
    });

    channels.push({ channelId: details.channelId, channelName: details.channelName });
    return { ok: true };
  });
}

// Removes this server's birthday channel. Returns the IDs of the channels removed.
function removeChannel(guildChannelIds) {
  return runExclusive(async () => {
    const rows = await (await getChannelSheet()).getRows();
    const matching = rows.filter((row) => guildChannelIds.has(cell(row, 'Channel ID')));
    const removed = matching.map((row) => cell(row, 'Channel ID'));

    // Delete from the bottom up, so deleting one row does not move the others we still want.
    for (const row of matching.reverse()) await row.delete();

    channels = channels.filter((channel) => !removed.includes(channel.channelId));
    return removed;
  });
}

// This server's channel ID (or null), and the next birthday: { person, date } (or null).
function getStatus(guildChannelIds) {
  return runExclusive(async () => {
    await loadEverything();

    const channel = channels.find((candidate) => guildChannelIds.has(candidate.channelId));
    return { channelId: channel?.channelId ?? null, next: findNext(Date.now()) };
  });
}

// The next announcement still to come. Today counts until 11am.
function findNext(now) {
  let date = zonedDateParts(now, SETTINGS.timezone);
  if (localMinutes(now, SETTINGS.timezone) >= SETTINGS.announceMinutes) date = { year: date.year, ...addDays(date, 1) };

  // Look ahead one day at a time, a little over a year.
  for (let offset = 0; offset <= 366; offset++) {
    const day = addDays(date, offset);
    const person = people.find((candidate) => isBirthdayOn(candidate, day));
    if (person) return { person, date: day };
  }
  return null;
}

// "17 January"
function formatDate({ month, day }) {
  return `${day} ${MONTH_NAMES[month - 1]}`;
}

module.exports = {
  startBirthdays,
  stopBirthdays,
  setChannel,
  removeChannel,
  getStatus,
  buildMessage,
  formatDate,
  parseBirthdayDate,
  readSettings,
  tick,
  settings: SETTINGS,
};
