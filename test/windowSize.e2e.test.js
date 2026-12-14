const assert = require('node:assert/strict');
const events = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
    ? { EventEmitter, TerminalExitReason: { Unknown: 0, Shutdown: 1, Process: 2, User: 3, Extension: 4 } }
    : originalLoad(request, parent, isMain);
};
const { TmuxTerminal } = require('../out/tmuxTerminalProvider.js');
const { TmuxControlClient } = require('../out/tmuxControlClient.js');
Module._load = originalLoad;

function recordingClient(version) {
  const client = new TmuxControlClient('sizes', 'tmux', __dirname);
  client.setVersion(version);
  client.commands = [];
  client.sendCommand = async (command) => { client.commands.push(command); return []; };
  return client;
}

test('tmux 3.2+ gets a per-window size next to the client size, and can clear it', async () => {
  const client = recordingClient('tmux 3.8');
  await client.resizeWindowForClient(100, 30, '@4');
  await client.clearWindowSize('@4');
  assert.deepEqual(client.commands,
    ['refresh-client -C 100,30', 'refresh-client -C @4:100x30', 'refresh-client -C @4:']);
});

test('tmux before 3.2 only gets the client size', async () => {
  const client = recordingClient('tmux 3.1c');
  await client.resizeWindowForClient(100, 30, '@4');
  await client.clearWindowSize('@4');
  assert.deepEqual(client.commands, ['refresh-client -C 100,30']);
});

let available = false;
try {
  available = /tmux (?:3\.[2-9]|[4-9]\.)/.test(execFileSync('tmux', ['-V'], { encoding: 'utf8' }));
  require('node-pty');
} catch { /* test requires real tmux and a loadable PTY */ }

test('real tmux sizes each window to its own tab, and drops the size when the tab closes',
  { skip: available ? false : 'requires tmux >= 3.2 and node-pty', timeout: 15000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-sizes-e2e-'));
    const wrapper = path.join(dir, 'tmux');
    fs.writeFileSync(wrapper,
      `#!/bin/sh\nexec tmux -f /dev/null -L tmux-sizes-e2e-${process.pid} "$@"\n`,
      { mode: 0o755 });
    const client = new TmuxControlClient('sizes', wrapper, path.resolve(__dirname, '..'));
    client.setVersion(execFileSync('tmux', ['-V'], { encoding: 'utf8' }));
    const terminals = [];
    t.after(() => {
      for (const pty of terminals) { pty.close(); }
      client.disconnect();
      try { execFileSync(wrapper, ['kill-server'], { stdio: 'ignore' }); } catch { /* stopped */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const size = async (windowId) =>
      (await client.sendCommand(`display-message -p -t ${windowId} '#{window_width}x#{window_height}'`))[0].trim();

    await client.connect({ startDirectory: dir });
    const open = async (name, columns, rows) => {
      const win = await client.newWindow({ shell: '/bin/sh', startDirectory: dir });
      const pty = new TmuxTerminal(client, dir, {}, '/bin/sh', false,
        { ...win, name, automaticRename: false }, undefined, () => true);
      terminals.push(pty);
      await pty.open({ columns, rows });
      return { pty, windowId: win.windowId };
    };
    const editor = await open('editor', 150, 40);
    const panel = await open('panel', 90, 15);

    assert.equal(await size(editor.windowId), '150x40');
    assert.equal(await size(panel.windowId), '90x15');

    panel.pty.setDimensions({ columns: 100, rows: 20 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await size(panel.windowId), '100x20');
    assert.equal(await size(editor.windowId), '150x40', 'resizing one tab must not resize the other');

    // Closing the editor tab leaves its window to the client-wide size (the last one sent).
    editor.pty.close();
    terminals.splice(terminals.indexOf(editor.pty), 1);
    await client.sendCommand('display-message -p closed');
    assert.equal(await size(editor.windowId), '100x20');
  });
