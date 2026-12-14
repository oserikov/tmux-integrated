const assert = require('node:assert/strict');
const events = require('node:events');
const Module = require('node:module');
const test = require('node:test');

class EventEmitter {
  constructor() {
    this.emitter = new events.EventEmitter();
    this.event = (listener) => {
      this.emitter.on('event', listener);
      return { dispose: () => this.emitter.off('event', listener) };
    };
  }
  fire(value) { this.emitter.emit('event', value); }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  return request === 'vscode'
    ? { EventEmitter }
    : originalLoad(request, parent, isMain);
};
const { TmuxTerminal } = require('../out/tmuxTerminalProvider.js');
Module._load = originalLoad;

class Client extends events.EventEmitter {
  constructor(modern = true) {
    super();
    this.modern = modern;
    this.commands = [];
  }
  versionAtLeast() { return this.modern; }
  isConnected() { return true; }
  async sendCommand(command) { this.commands.push(command); return []; }
  async sendCommandList(commands) { this.commands.push(...commands); return []; }
  async newWindow() { return { windowId: '@7', paneId: '%9', windowIndex: 5, name: 'tmux:5' }; }
  async getWindowName() { return 'tmux:5'; }
  removePaneDecoder() {}
  async clearWindowSize() {}
}

async function terminal(modern = true) {
  const client = new Client(modern);
  const pty = new TmuxTerminal(client, undefined, {}, '/bin/bash', false,
    undefined, undefined, () => true);
  const output = [];
  pty.onDidWrite((data) => output.push(data));
  await pty.open(undefined);
  return { client, pty, output };
}

const queries = '\x1b]10;?\x1b\\\x1b]11;?\x1b\\';
const foreground = '\x1b]10;rgb:d4d4/d4d4/d4d4\x1b\\';
const background = '\x1b]11;rgb:1e1e/1e1e/1e1e\x07';

test('attach probes the renderer and reports colours to tmux without typing replies', async () => {
  const { client, pty, output } = await terminal();
  assert.ok(output.join('').includes(queries));
  client.commands.length = 0;
  pty.handleInput(foreground + background + 'hello');
  assert.deepEqual(client.commands.slice(0, 2), [
    `refresh-client -r '%9:${foreground}'`,
    `refresh-client -r '%9:${background}'`,
  ]);
  assert.deepEqual(client.commands.slice(2), ['send-keys -lt %9 hello']);
  pty.close();
});

test('pane colour queries and colour changes survive, while RGB replies stay hidden', async () => {
  const { client, pty, output } = await terminal();
  output.length = 0;
  client.emit('output', { paneId: '%9', data: queries + '\x1b]11;#123456\x07' });
  client.emit('output', { paneId: '%9', data: 'before' + foreground + background + 'after' });
  assert.equal(output.join(''), queries + '\x1b]11;#123456\x07beforeafter');
  pty.close();
});

test('colour sequences remain correct across every output chunk boundary', async () => {
  const { client, pty, output } = await terminal();
  for (const sequence of [queries, foreground, background]) {
    for (let split = 1; split < sequence.length; split++) {
      output.length = 0;
      client.emit('output', { paneId: '%9', data: 'before' + sequence.slice(0, split) });
      client.emit('output', { paneId: '%9', data: sequence.slice(split) + 'after' });
      assert.equal(output.join(''), 'before' + (sequence === queries ? sequence : '') + 'after',
        `split at ${split} in ${JSON.stringify(sequence)}`);
    }
  }
  pty.close();
});

test('older tmux receives application colour replies through the existing input path', async () => {
  const { client, pty, output } = await terminal(false);
  assert.ok(!output.join('').includes(queries));
  client.commands.length = 0;
  pty.handleInput(background);
  assert.ok(client.commands[0].startsWith('send-keys -t %9 0x1b 0x5d'));
  assert.ok(!client.commands.some((command) => command.startsWith('refresh-client -r')));
  pty.close();
});

test('filtering a fragmented colour reply preserves a surrounding CRLF', async () => {
  const { client, pty, output } = await terminal();
  output.length = 0;
  for (const data of ['before\r', background.slice(0, 7), background.slice(7), '\nafter']) {
    client.emit('output', { paneId: '%9', data });
  }
  assert.equal(output.join(''), 'before\r\nafter');
  pty.close();
});

