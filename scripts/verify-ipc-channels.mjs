// Verifies that every channel the preload invokes has a matching handler in the
// main process. Drift between the two files is otherwise invisible until
// Electron throws "No handler registered for '<channel>'" at runtime.
//
// Run: node scripts/verify-ipc-channels.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const electronDir = path.join(here, '..', 'electron');

const read = (name) => fs.readFileSync(path.join(electronDir, name), 'utf8');

const unique = (values) => [...new Set(values)];
const matchAll = (source, pattern) => unique([...source.matchAll(pattern)].map((m) => m[1]));

// preload exposes these to the renderer: invoke is a request/response channel,
// send is one-way.
const preload = read('preload.js');
const invoked = matchAll(preload, /ipcRenderer\.invoke\(\s*'([^']+)'/g);
const sent = matchAll(preload, /ipcRenderer\.send\(\s*'([^']+)'/g);

const main = read('main.js');
const handled = matchAll(main, /ipcMain\.handle\(\s*'([^']+)'/g);
const listened = matchAll(main, /ipcMain\.on\(\s*'([^']+)'/g);

const problems = [];

for (const channel of invoked) {
  if (!handled.includes(channel)) {
    problems.push(`renderer invokes '${channel}' but main has no ipcMain.handle('${channel}')`);
  }
}
for (const channel of sent) {
  if (!listened.includes(channel)) {
    problems.push(`renderer sends '${channel}' but main has no ipcMain.on('${channel}')`);
  }
}
// A handler nobody can reach is dead wiring.
for (const channel of handled) {
  if (!invoked.includes(channel)) {
    problems.push(`main handles '${channel}' but preload never invokes it`);
  }
}
for (const channel of listened) {
  if (!sent.includes(channel)) {
    problems.push(`main listens for '${channel}' but preload never sends it`);
  }
}

console.log(`invoke channels : ${invoked.join(', ') || '(none)'}`);
console.log(`send channels   : ${sent.join(', ') || '(none)'}`);
console.log(`handlers        : ${handled.join(', ') || '(none)'}`);
console.log(`listeners       : ${listened.join(', ') || '(none)'}`);

if (problems.length > 0) {
  console.error('\nIPC channel mismatch:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(`\nAll ${invoked.length + sent.length} renderer channels have a matching main-process handler.`);