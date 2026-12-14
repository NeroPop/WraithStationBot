// stims/notaduck.js
//
// A stim. It says "that is NOT a duck" exactly like that every time, with no variations.
//
// (The bot adds the small text formatting "-#" by itself, so you will see it in small text.)

module.exports = {
  generate() {
    return 'that is NOT a duck';
  },

  pattern: /^that is NOT a duck$/,
};
