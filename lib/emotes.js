// lib/emotes.js
//
// Reads a line of emojis, like "🔥🎉 🍿 <:wraith:123456789012345678>", into a list.
// Used by /fixedreact and /randomreact, and when reading the Emotes column of the sheet.
// Spaces and commas between emojis are fine.

// Matches exactly one standard emoji (the "v" flag is what allows \p{RGI_Emoji}).
const ONE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');

// Splits text into the things a person sees as one character. An emoji such as 🧙‍♂️ is really
// several characters stuck together, and this keeps them together.
const segmenter = new Intl.Segmenter();

// The parts of the text that need special handling:
//   1. a server's own emoji, which Discord writes as <:name:ID> (or <a:name:ID> if animated)
//   2. an emoji name typed by hand, like :wraith:
//   3. spaces and commas
const SPECIAL = /(<a?:\w{2,32}:\d{17,20}>)|(:\w{2,32}:)|([\s,]+)/g;

// Returns the emoji if the text is exactly one standard emoji, otherwise null.
// Some are often typed without the invisible "show as emoji" mark, so we try adding it.
function asEmoji(text) {
  if (ONE_EMOJI.test(text)) return text;
  return ONE_EMOJI.test(`${text}️`) ? `${text}️` : null;
}

// Returns { emotes, bad }: the emojis in order with repeats removed, and the bits of text
// that are not emojis. "findCustom" (optional) is used to check a server's own emojis. It is
// given { id } or { name } and returns the emoji's full <:name:ID> form, or null if the server
// does not have it. Without it, full <:name:ID> forms are accepted as they are.
function parseEmotes(text, findCustom) {
  const emotes = [];
  const bad = [];

  const addPlain = (chunk) => {
    let unreadable = '';
    for (const { segment } of segmenter.segment(chunk)) {
      const emoji = asEmoji(segment);
      if (emoji) emotes.push(emoji);
      else unreadable += segment;
    }
    if (unreadable) bad.push(unreadable);
  };

  const input = String(text ?? '');
  let position = 0;

  for (const match of input.matchAll(SPECIAL)) {
    addPlain(input.slice(position, match.index)); // whatever came before this part
    position = match.index + match[0].length;

    const [found, custom, named] = match;
    if (custom) {
      const emoji = findCustom ? findCustom({ id: custom.match(/(\d+)>$/)[1] }) : custom;
      if (emoji) emotes.push(emoji);
      else bad.push(found);
    } else if (named) {
      const emoji = findCustom?.({ name: named.slice(1, -1) });
      if (emoji) emotes.push(emoji);
      else bad.push(found);
    }
  }

  addPlain(input.slice(position)); // whatever is left at the end

  return { emotes: [...new Set(emotes)], bad };
}

module.exports = { parseEmotes };
