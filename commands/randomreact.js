// commands/randomreact.js
//
// The /randomreact command: the bot adds 2 or 3 RANDOM reactions, in a random order, to every
// new message in a channel. It shares its code with /fixedreact (see lib/reactionCommand.js).
// The emotes are in config.js.

const { createReactionCommand } = require('../lib/reactionCommand');

module.exports = createReactionCommand('random');
