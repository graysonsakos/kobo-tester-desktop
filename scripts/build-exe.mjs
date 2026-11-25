// Builds "dist/Kobo Tester.exe" (or "dist/kobo-tester" on macOS/Linux): a single
// executable containing Node.js, server.cjs and every file in public/.
// Run with the Node.js you want to bundle (22+ with --build-sea support, e.g. Node 26):
//   node scripts/build-exe.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const win = process.platform === 'win32';
const exeName = win ? 'Kobo Tester.exe' : 'kobo-tester';
const output = path.join(dist, exeName);

fs.mkdirSync(dist, { recursive: true });
fs.rmSync(output, { force: true });

// Embed every UI file as an asset named "public/<relative path>".
const assets = {};
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (!e.name.startsWith('__')) assets['public/' + path.relative(path.join(root, 'public'), full).split(path.sep).join('/')] = full;
  }
})(path.join(root, 'public'));
const versionFile = path.join(dist, 'version.txt');
fs.writeFileSync(versionFile, pkg.version);
assets.version = versionFile;

const configFile = path.join(dist, 'sea-config.json');
fs.writeFileSync(configFile, JSON.stringify({
  main: path.join(root, 'server.cjs'),
  output,
  assets,
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
}, null, 2));

console.log(`Bundling Node ${process.version} + ${Object.keys(assets).length} assets → ${path.relative(root, output)}`);
execFileSync(process.execPath, ['--build-sea', configFile], { stdio: 'inherit' });

if (win) {
  // Mark the program as a Windows GUI app so double-clicking it doesn't open a console window.
  const buf = fs.readFileSync(output);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('Not a PE file');
  const subsystemOffset = pe + 4 + 20 + 68;
  buf.writeUInt16LE(2, subsystemOffset); // IMAGE_SUBSYSTEM_WINDOWS_GUI
  fs.writeFileSync(output, buf);
}
fs.rmSync(configFile);
fs.rmSync(versionFile);
console.log(`Built ${path.relative(root, output)} (${(fs.statSync(output).size / 1048576).toFixed(1)} MB), version ${pkg.version}`);
