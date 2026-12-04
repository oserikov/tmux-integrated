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
    ? { EventEmitter }
    : originalLoad(request, parent, isMain);
};
const { TmuxTerminal } = require('../out/tmuxTerminalProvider.js');
const { TmuxControlClient, shellescape } = require('../out/tmuxControlClient.js');
Module._load = originalLoad;

let available = false;
try {
  available = /tmux (?:3\.[5-9]|[4-9]\.)/.test(execFileSync('tmux', ['-V'], { encoding: 'utf8' }));
  execFileSync('python3', ['--version']);
  require('node-pty');
} catch { /* test requires real tmux, Python and a loadable PTY */ }

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the real pane colour probe');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('real tmux returns the renderer palette once, across attach and theme changes',
  { skip: available ? false : 'requires tmux >= 3.5, Python and node-pty', timeout: 15000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-colors-e2e-'));
    const wrapper = path.join(dir, 'tmux');
    fs.writeFileSync(wrapper,
      `#!/bin/sh\nexec tmux -f /dev/null -L tmux-colors-e2e-${process.pid} "$@"\n`,
      { mode: 0o755 });
    const probe = path.join(dir, 'probe.py');
    fs.writeFileSync(probe, `import os, select, sys, termios, time, tty
fd = sys.stdin.fileno()
saved = termios.tcgetattr(fd)
result = b''
try:
    tty.setraw(fd)
    for query in (b'\\x1b]10;?\\x1b\\\\', b'\\x1b]11;?\\x1b\\\\'):
        os.write(fd, query[:4])
        time.sleep(0.01)
        os.write(fd, query[4:])
    until = time.monotonic() + 0.4
    while time.monotonic() < until:
        if select.select([fd], [], [], max(0, until - time.monotonic()))[0]:
            result += os.read(fd, 4096)
finally:
    termios.tcsetattr(fd, termios.TCSANOW, saved)
print('PALETTE_RESULT=' + result.hex(), flush=True)
`);

    const client = new TmuxControlClient('colors', wrapper, path.resolve(__dirname, '..'));
    client.setVersion(execFileSync('tmux', ['-V'], { encoding: 'utf8' }));
    let pty;
    t.after(() => {
      pty?.close();
      client.disconnect();
      try { execFileSync(wrapper, ['kill-server'], { stdio: 'ignore' }); } catch { /* stopped */ }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await client.connect({ startDirectory: dir });
    const win = await client.newWindow({ shell: '/bin/bash --noprofile --norc', startDirectory: dir });
    // Reproduce a pane that survived a previous light terminal attachment.
    await client.sendCommand(`refresh-client -r ${shellescape(win.paneId + ':\x1b]11;rgb:ffff/ffff/ffff\x1b\\')}`);
    pty = new TmuxTerminal(client, dir, {}, '/bin/bash', false,
      { ...win, name: 'colors', automaticRename: false }, undefined, () => true);
    let palette = { 10: 'd4d4/d4d4/d4d4', 11: '1e1e/1e1e/1e1e' };
    let output = '';
    let pendingRendererOutput = '';
    pty.onDidWrite((data) => {
      output += data;
      pendingRendererOutput += data;
      pendingRendererOutput = pendingRendererOutput.replace(/\x1b\](10|11);\?(?:\x07|\x1b\\)/g,
        (_query, code) => {
          // Model xterm's colour response; all transport and pane I/O are real.
          pty.handleInput(`\x1b]${code};rgb:${palette[code]}\x1b\\`);
          return '';
        });
    });
    await pty.open(undefined);
    for (const colors of [palette,
      { 10: '2222/2222/2222', 11: 'ffff/ffff/ffff' },
      { 10: 'd4d4/d4d4/d4d4', 11: '1e1e/1e1e/1e1e' }]) {
      palette = colors;
      pty.refreshTerminalColors();
      // The report commands precede this marker on the same control channel.
      await client.sendCommand('display-message -p palette-ready');
      output = '';
      pty.handleInput(`python3 ${shellescape(probe)}\r`);
      await waitFor(() => /PALETTE_RESULT=([0-9a-f]+)/.test(output));
      const received = Buffer.from(/PALETTE_RESULT=([0-9a-f]+)/.exec(output)[1], 'hex').toString();
      assert.equal(received,
        `\x1b]10;rgb:${palette[10]}\x1b\\\x1b]11;rgb:${palette[11]}\x1b\\`,
        'the application must receive exactly one reply per colour, using the current palette');
      assert.ok(!/\x1b\]1[01];rgb:/.test(output), 'colour replies leaked into display output');
    }
  });
