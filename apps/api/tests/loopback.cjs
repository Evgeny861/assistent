// Test-only TCP guard. Also inherited by spawned API fixtures which use a
// synthetic Telegram token for initData and otherwise attempt real polling.
const { Socket } = require('node:net');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' ? first.host : args[1];
  if (host !== '127.0.0.1' && host !== '::1') {
    process.nextTick(() => this.destroy(new Error('Test connection blocked')));
    return this;
  }
  return connect.apply(this, args);
};

// spawn(process.execPath, ...) does not inherit execArgv. Pass the same
// preload to the API and backup children, even when their cwd changes.
process.env.NODE_OPTIONS = '--require=' + JSON.stringify(__filename);
