/**
 * Tests for what happens to a tmux window when its VS Code tab closes.
 *
 * The rule is intent-based: only a deliberate close of that one tab kills the
 * tmux window. A window/workspace teardown must leave it running so the next
 * activation can re-adopt it.
 *
 * Every test here runs with `isDeactivating: () => false`, i.e. the extension
 * is never deactivated — this reproduces a Remote-SSH host that drops the
 * workbench connection without shutting the extension host down. The previous
 * implementation raced `close()` against `deactivate()` on a 300ms timer and
 * in exactly that situation killed every window in the session, taking the
 * session (and the user's running processes) with it.
 */
const assert = require('node:assert/strict');
const events = require('node:events');
const Module = require('node:module');
const test = require('node:test');

class Disposable {
  dispose() {}
}

class VscodeEventEmitter {
  constructor() {
    this.emitter = new events.EventEmitter();
    this.event = (listener) => {
      this.emitter.on('event', listener);
      return new Disposable();
    };
  }

  fire(value) {
    this.emitter.emit('event', value);
  }
}

// Mirrors vscode.TerminalExitReason.
const TerminalExitReason = {
  Unknown: 0,
  Shutdown: 1,
  Process: 2,
  User: 3,
  Extension: 4,
};

// The kill-or-keep dialog: each test sets the button the user "clicks"
// (undefined = Cancel / Esc) and can inspect the questions asked.
const dialog = { answer: undefined, asked: [] };
const window = {
  async showWarningMessage(message, options, ...buttons) {
    dialog.asked.push({ message, options, buttons });
    return dialog.answer;
  },
};

const vscodeMock = { Disposable, EventEmitter: VscodeEventEmitter, TerminalExitReason, window };
const originalLoad = Module._load;
Module._load = function loadMockedModule(request, parent, isMain) {
  if (request === 'vscode') {
    return vscodeMock;
  }
  return originalLoad(request, parent, isMain);
};
const { TmuxTerminal, KILL_WINDOW, KEEP_RUNNING } = require('../out/tmuxTerminalProvider.js');
Module._load = originalLoad;

class FakeTmuxClient extends events.EventEmitter {
  versionAtLeast() { return false; }
  constructor() {
    super();
    this.commands = [];
    this.connected = true;
  }

  isConnected() {
    return this.connected;
  }

  async sendCommand(command) {
    this.commands.push(command);
    return [];
  }

  async sendCommandList(commands) {
    this.commands.push(...commands);
    return commands.map(() => []);
  }

  async newWindow() {
    return { windowId: '@7', paneId: '%9', windowIndex: 5 };
  }

  async getWindowIndex() {
    return 5;
  }

  async getWindowName() {
    return 'tmux:5';
  }

  async getWindowAutomaticRename() {
    return true;
  }

  async resizeWindowForClient() {}

  async clearWindowSize() {}

  async capturePane() {
    return '';
  }

  async getPaneCursor() {
    return { x: 0, y: 0 };
  }

  removePaneDecoder() {}
}

async function openTerminal(client, { isDeactivating = () => false } = {}) {
  const pty = new TmuxTerminal(
    client,
    undefined,
    {},
    '/bin/bash',
    false,
    undefined,
    undefined,
    isDeactivating,
    () => {},
  );
  await pty.open(undefined);
  client.commands.length = 0;
  dialog.answer = undefined;
  dialog.asked.length = 0;
  return pty;
}

const killedWindows = (client) => client.commands.filter((c) => c.startsWith('kill-window'));

// Let the async dialog round-trip (name lookup → answer → kill) finish.
async function settle() {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('user closing the tab asks, and Kill Window kills the tmux window', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = KILL_WINDOW;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  await settle();

  assert.equal(dialog.asked.length, 1);
  assert.equal(dialog.asked[0].message, 'Kill tmux window "tmux:5"?');
  assert.equal(dialog.asked[0].options.modal, true);
  assert.deepEqual(dialog.asked[0].buttons, [KILL_WINDOW, KEEP_RUNNING]);
  assert.deepEqual(killedWindows(client), ['kill-window -t @7']);
});

test('Keep Running leaves the tmux window alive', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = KEEP_RUNNING;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  await settle();

  assert.equal(dialog.asked.length, 1);
  assert.deepEqual(killedWindows(client), []);
});

test('Cancel or Esc leaves the tmux window alive', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = undefined;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  await settle();

  assert.equal(dialog.asked.length, 1);
  assert.deepEqual(killedWindows(client), []);
});

test('an extension disposing the terminal asks too', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = KILL_WINDOW;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.Extension);
  await settle();

  assert.equal(dialog.asked.length, 1);
  assert.deepEqual(killedWindows(client), ['kill-window -t @7']);
});

test('a shutdown while the dialog is open does not kill', async () => {
  const client = new FakeTmuxClient();
  let deactivating = false;
  const pty = await openTerminal(client, { isDeactivating: () => deactivating });
  dialog.answer = KILL_WINDOW;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  deactivating = true; // VS Code went away before the user answered
  await settle();

  assert.deepEqual(killedWindows(client), []);
});

test('window reload / workspace switch leaves the tmux window alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.Shutdown);
  t.mock.timers.tick(60_000);

  await settle();
  assert.equal(dialog.asked.length, 0);
  assert.deepEqual(killedWindows(client), []);
});

test('no exit reason at all leaves the tmux window alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);

  // The workbench connection died before telling us why the tab closed.
  pty.close();
  t.mock.timers.tick(60_000);

  await settle();
  assert.equal(dialog.asked.length, 0);
  assert.deepEqual(killedWindows(client), []);
});

test('an unknown exit reason leaves the tmux window alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.Unknown);
  t.mock.timers.tick(60_000);

  await settle();
  assert.equal(dialog.asked.length, 0);
  assert.deepEqual(killedWindows(client), []);
});

test('a window tmux already closed is not killed again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);

  // The shell exited: tmux closes the window and the tab follows.
  client.emit('window-close', '@7');
  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.Process);
  t.mock.timers.tick(60_000);

  await settle();
  assert.equal(dialog.asked.length, 0);
  assert.deepEqual(killedWindows(client), []);
});

test('the exit reason is honoured even when it arrives before close()', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = KILL_WINDOW;

  pty.noteTerminalExitReason(TerminalExitReason.User);
  pty.close();
  await settle();

  assert.deepEqual(killedWindows(client), ['kill-window -t @7']);
});

test('a deactivating extension never asks and never kills a window', async () => {
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client, { isDeactivating: () => true });
  dialog.answer = KILL_WINDOW;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  await settle();

  assert.equal(dialog.asked.length, 0);
  assert.deepEqual(killedWindows(client), []);
});

test('the user is asked once and the window is killed at most once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new FakeTmuxClient();
  const pty = await openTerminal(client);
  dialog.answer = KILL_WINDOW;

  pty.close();
  pty.noteTerminalExitReason(TerminalExitReason.User);
  pty.noteTerminalExitReason(TerminalExitReason.User);
  t.mock.timers.tick(60_000);
  await settle();

  assert.equal(dialog.asked.length, 1);
  assert.deepEqual(killedWindows(client), ['kill-window -t @7']);
});
