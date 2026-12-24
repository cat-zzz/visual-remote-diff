'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const buildDir = require('./buildDir');

class FakeVscodeEventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return {
        dispose: () => {
          this.listeners = this.listeners.filter((item) => item !== listener);
        },
      };
    };
  }
  fire(value) {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }
  dispose() {
    this.listeners = [];
  }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return { EventEmitter: FakeVscodeEventEmitter };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { RemoteTerminal, buildCdCommand, shellQuote } = require(
  path.join(buildDir, 'ssh', 'remoteTerminal')
);
Module._load = originalLoad;

function createLogger() {
  const logs = [];
  return {
    logs,
    info: (msg) => logs.push({ level: 'info', msg }),
    warn: (msg) => logs.push({ level: 'warn', msg }),
    error: (msg, err) => logs.push({ level: 'error', msg, err }),
    show: () => undefined,
  };
}

class FakeChannel extends EventEmitter {
  constructor() {
    super();
    this.stderr = new EventEmitter();
    this.written = [];
    this.windows = [];
    this.ended = false;
  }
  write(data) {
    this.written.push(data);
  }
  setWindow(rows, cols, height, width) {
    this.windows.push({ rows, cols, height, width });
  }
  end() {
    this.ended = true;
  }
}

class FakeClient extends EventEmitter {
  constructor(channel, shellErr) {
    super();
    this.channel = channel;
    this.shellErr = shellErr;
    this.shellOptions = undefined;
    this.ended = false;
  }
  shell(options, callback) {
    this.shellOptions = options;
    if (this.shellErr) {
      callback(this.shellErr);
      return;
    }
    callback(null, this.channel);
  }
  end() {
    this.ended = true;
  }
}

const BASE_CONFIG = {
  host: 'example.com',
  port: 22,
  username: 'alice',
  remotePath: '/srv/app',
  connectTimeoutMs: 5000,
};

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('shellQuote escapes single quotes and keeps special chars literal', () => {
  assert.equal(shellQuote('/srv/app'), "'/srv/app'");
  assert.equal(shellQuote("/srv/my app's $HOME `id`"), "'/srv/my app'\\''s $HOME `id`'");
  assert.equal(shellQuote('/srv/项目'), "'/srv/项目'");
});

test('buildCdCommand returns undefined for empty, dot, or tilde roots', () => {
  assert.equal(buildCdCommand(undefined), undefined);
  assert.equal(buildCdCommand(''), undefined);
  assert.equal(buildCdCommand('   '), undefined);
  assert.equal(buildCdCommand('.'), undefined);
  assert.equal(buildCdCommand('~'), undefined);
  assert.equal(buildCdCommand('/srv/my app'), "cd '/srv/my app'\n");
  assert.equal(buildCdCommand(" /opt/it's/$DIR "), "cd '/opt/it'\\''s/$DIR'\n");
});

test('RemoteTerminal opens shell, sends cd, decodes split UTF-8, forwards IO and resize', async () => {
  const channel = new FakeChannel();
  const client = new FakeClient(channel);
  let closedCallbackCount = 0;

  const pty = new RemoteTerminal({
    config: BASE_CONFIG,
    remoteRoot: '/srv/my app',
    logger: createLogger(),
    connect: async () => client,
    onClosed: () => {
      closedCallbackCount++;
    },
  });

  const output = [];
  const exits = [];
  pty.onDidWrite((text) => output.push(text));
  pty.onDidClose((code) => exits.push(code));

  pty.open({ columns: 120, rows: 40 });
  await flush();

  assert.deepEqual(client.shellOptions, { term: 'xterm-256color', cols: 120, rows: 40 });
  assert.deepEqual(channel.written, ["cd '/srv/my app'\n"]);

  // Split a 3-byte UTF-8 character across two stdout chunks.
  const full = Buffer.from('你好', 'utf8');
  channel.emit('data', full.subarray(0, 2));
  channel.emit('data', full.subarray(2));
  channel.stderr.emit('data', Buffer.from('err', 'utf8'));

  assert.equal(output.slice(1).join(''), '你好err');

  pty.handleInput('ls\n');
  assert.equal(channel.written[1], 'ls\n');

  pty.setDimensions({ columns: 100, rows: 30 });
  assert.deepEqual(channel.windows, [{ rows: 30, cols: 100, height: 0, width: 0 }]);

  channel.emit('close');
  assert.deepEqual(exits, [0]);
  assert.equal(client.ended, true);
  assert.equal(closedCallbackCount, 1);
});

test('RemoteTerminal displays connection error and closes on any key', async () => {
  const logger = createLogger();
  const pty = new RemoteTerminal({
    config: BASE_CONFIG,
    remoteRoot: '/srv/app',
    logger,
    connect: async () => {
      throw new Error('auth failed');
    },
  });

  const output = [];
  const exits = [];
  pty.onDidWrite((text) => output.push(text));
  pty.onDidClose((code) => exits.push(code));

  pty.open({ columns: 80, rows: 24 });
  await flush();

  const text = output.join('');
  assert.match(text, /auth failed/);
  assert.match(text, /Press any key to close this terminal\./);
  assert.equal(exits.length, 0);
  assert.equal(logger.logs.length, 1);

  pty.handleInput('x');
  assert.deepEqual(exits, [1]);
});

test('RemoteTerminal ends client cleanly if closed while connecting', async () => {
  const channel = new FakeChannel();
  const client = new FakeClient(channel);
  let resolveConnect;

  const pty = new RemoteTerminal({
    config: BASE_CONFIG,
    remoteRoot: '/srv/app',
    logger: createLogger(),
    connect: () =>
      new Promise((resolve) => {
        resolveConnect = resolve;
      }),
  });

  pty.open({ columns: 80, rows: 24 });
  pty.close();
  resolveConnect(client);
  await flush();

  assert.equal(client.ended, true);
  assert.equal(client.shellOptions, undefined);
});
