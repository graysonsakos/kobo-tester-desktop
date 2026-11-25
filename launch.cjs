// Started by the Start-menu / desktop shortcut: runs the server in the background
// (no console window) and exits. The server opens the app window, and quits when
// that window is closed. If the app is already running it just opens a new window.
const { spawn } = require('node:child_process');
const path = require('node:path');

const child = spawn(process.execPath, [path.join(__dirname, 'server.cjs'), '--background', ...process.argv.slice(2)], {
  cwd: require('node:os').homedir(), // not the install folder, so it can be removed while running
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
child.unref();
