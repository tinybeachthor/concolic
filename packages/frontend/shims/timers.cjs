"use strict";
// The engine's prelude provides virtual timers as globals.
module.exports = {
  setTimeout: (...a) => globalThis.setTimeout(...a),
  clearTimeout: (...a) => globalThis.clearTimeout(...a),
  setInterval: (...a) => globalThis.setInterval(...a),
  clearInterval: (...a) => globalThis.clearInterval(...a),
  setImmediate: (...a) => globalThis.setImmediate(...a),
  clearImmediate: (...a) => globalThis.clearImmediate(...a),
};
module.exports.promises = {
  setTimeout: (ms, value) => new Promise((r) => globalThis.setTimeout(() => r(value), ms)),
  setImmediate: (value) => new Promise((r) => globalThis.setImmediate(() => r(value))),
};
