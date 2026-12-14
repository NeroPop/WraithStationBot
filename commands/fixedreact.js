// commands/fixedreact.js
//
// The /fixedreact command: the bot adds the SAME reactions, in the same order, to every new
// message in a channel. It shares its code with /randomreact (see lib/reactionCommand.js).
// The emotes are in config.js.

const { createReactionCommand } = require('../lib/reactionCommand');

module.exports = createReactionCommand('fixed');
