// Drives the running app through the Chrome DevTools Protocol and measures
// whether the line the app highlights is the line that is being sung.
//
// The app is started with --remote-debugging-port, so the renderer can be
// read and clicked from here. What is checked:
//
//   1. the "Good Evening" grid is clicked, exactly as a click on a card does
//   2. the lyrics view is opened
//   3. the highlighted line and the player's clock are read together, over
//      several seconds
//   4. the highlighted line is looked up in the sheet the app fetched, and the
//      gap between when the app shows it and when the sheet says it is sung is
//      the lag
//
// Run: node scripts/drive-app.mjs [song fragment]

import fs from 'node:fs';

const PORT = process.env.CDP_PORT || 9222;
const wanted = (process.argv[2] || 'addiction').toLowerCase();
const dir = 'C:/Users/siddi/AppData/Roaming/SiddTify/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The devtools endpoint, and the page of the app.
let targets = [];
for (let attempt = 0; attempt < 20; attempt++) {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json`);
    targets = await res.json();
    if (targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break;
  } catch {}
  await sleep(500);
}
const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) {
  console.log('no app window to drive');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
};

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (result.result?.exceptionDetails) {
    return { error: result.result.exceptionDetails.text };
  }
  return result.result?.result?.value;
}

await send('Runtime.enable');

// 0. leave the lyrics view and go back to the home screen, so the grid is
//    there to be clicked.
await evaluate(`
  (() => {
    const close = document.querySelector('[aria-label="Close lyrics"]');
    if (close) close.click();
    const explore = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Explore');
    if (explore) explore.click();
    return true;
  })()
`);
await sleep(1500);

// 1. the grid, and the card for the song.
const grid = await evaluate(`
  Array.from(document.querySelectorAll('.home-recent-card')).map((card) => ({
    title: card.querySelector('.home-recent-title')?.textContent || '',
    artist: card.querySelector('.home-recent-artist')?.textContent || '',
    cover: card.querySelector('.home-recent-cover')?.getAttribute('src') || ''
  }))
`);
console.log('the grid:');
for (const card of grid || []) console.log(`  ${card.title} / ${card.artist}  [${String(card.cover).slice(0, 64)}]`);

const clicked = await evaluate(`
  (() => {
    const cards = Array.from(document.querySelectorAll('.home-recent-card'));
    const card = cards.find((c) => (c.querySelector('.home-recent-title')?.textContent || '').toLowerCase().includes(${JSON.stringify(wanted)}));
    if (!card) return 'not found: ' + cards.map((c) => c.querySelector('.home-recent-title')?.textContent).join(' | ');
    card.click();
    return 'clicked: ' + card.querySelector('.home-recent-title')?.textContent;
  })()
`);
console.log(`\n${clicked}`);

if (typeof clicked === 'string' && clicked.startsWith('not found')) {
  ws.close();
  process.exit(0);
}

// 2. the lyrics view.
await sleep(6000);
const opened = await evaluate(`
  (() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Lyrics');
    if (!button) return 'no lyrics button';
    button.click();
    return 'opened';
  })()
`);
console.log(`lyrics view: ${opened}`);
await sleep(5000);

// 3. the sheet the app is showing, and the entry it came from.
//
// The app renders every word as its own element, so the text of a line comes
// back with the spaces taken out. The entry is found by matching that text
// against the sheets LRCLIB holds, so the times belong to the sheet that is
// really on screen.
const shown = await evaluate(`
  (() => {
    const all = Array.from(document.querySelectorAll('.lyric-line'));
    const active = document.querySelector('.lyric-line.active');
    return {
      lines: all.map((l) => l.textContent),
      activeIndex: active ? all.indexOf(active) : -1
    };
  })()
`);

const { parseLrc } = await import('../electron/lyricsService.js');
const history = JSON.parse(fs.readFileSync(dir + 'listen_history.json', 'utf8'));
const played = history.played.find((p) => p.title.toLowerCase().includes(wanted));
const squeeze = (text) => String(text || '').replace(/[^a-z0-9]/gi, '').toLowerCase();

let sheet = [];
if (played) {
  const queries = [
    `${played.title} ${played.artist}`.trim(),
    `${played.artist} ${played.title}`.trim().replace(/\([^)]*\)/g, ''),
    played.title.replace(/\([^)]*\)/g, '')
  ];
  const entries = new Map();
  for (const query of queries) {
    const url = new URL('https://lrclib.net/api/search');
    url.searchParams.set('q', query);
    try {
      const res = await fetch(url.href, { headers: { 'User-Agent': 'SiddTify/1.0' } });
      if (!res.ok) continue;
      for (const entry of await res.json()) {
        if (!entry.syncedLyrics) continue;
        const lines = parseLrc(entry.syncedLyrics);
        if (lines.length) entries.set(entry.id, { entry, lines });
      }
    } catch {}
  }
  // The sheet whose lines read the same as the ones on screen.
  for (const { entry, lines } of entries.values()) {
    const same = lines.slice(0, 5).every((l, i) => squeeze(l.text) === squeeze(shown.lines[i]));
    if (!same) continue;
    sheet = lines;
    console.log(`the app shows the sheet of [${entry.id}] "${entry.trackName}" / ${entry.artistName} (${entry.duration}s)`);
    break;
  }
}
if (!sheet.length) console.log('the sheet on screen was not found among the entries LRCLIB holds');
console.log(`the app shows ${shown.lines.length} lines`);

const toSeconds = (text) => {
  const parts = String(text || '0:00').split(':').map(Number);
  return parts.length === 2 ? parts[0] * 60 + parts[1] : 0;
};

// 4. Watch the highlight, and time every change.
//
// The lag is the moment the app moves to a line against the moment the sheet
// says the line is sung. Sampling "now minus the line's time" would measure
// how long the line stays on screen, not the lag.
const samples = [];
let previousIndex = -1;
let previousAt = 0;
for (let i = 0; i < 220; i++) {
  const sample = await evaluate(`
    (() => {
      const all = Array.from(document.querySelectorAll('.lyric-line'));
      const active = document.querySelector('.lyric-line.active');
      const times = Array.from(document.querySelectorAll('.player-bar-time')).map((t) => t.textContent);
      return {
        index: active ? all.indexOf(active) : -1,
        time: times[0] || null,
        duration: times[1] || null,
        sync: document.querySelector('.lyrics-offset-display')?.textContent || null,
        note: document.querySelector('.lyrics-master-note')?.textContent || null
      };
    })()
  `);
  const at = toSeconds(sample.time);
  if (sample.index !== previousIndex && previousIndex !== -1 && sample.index >= 0) {
    samples.push({ ...sample, at, switchedAt: at, from: previousIndex, previousAt });
  }
  previousIndex = sample.index;
  previousAt = at;
  await sleep(120);
}

console.log('\nthe app, line by line:');
const lags = [];
for (const s of samples) {
  const line = sheet[s.index];
  const lag = line ? s.switchedAt - line.time : null;
  if (lag !== null) lags.push(lag);
  console.log(
    `  moved to line ${String(s.index).padStart(2)} at ${String(s.time).padStart(6)} ` +
    `the sheet says ${line ? String(line.time) + 's' : '  -  '} ` +
    `lag=${lag === null ? '  -' : String(lag.toFixed(2)).padStart(6) + 's'}  "${String(s.line).slice(0, 30)}"`
  );
}
if (lags.length) {
  const sorted = [...lags].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  console.log(`\nlag when the app moves to a line: median ${median.toFixed(2)}s ` +
    `(min ${sorted[0].toFixed(2)}s, max ${sorted[sorted.length - 1].toFixed(2)}s) over ${lags.length} changes`);
  console.log(median > 0.6
    ? 'the app moves to the line AFTER it is sung - the lyrics lag'
    : median < -0.6
      ? 'the app moves to the line BEFORE it is sung - the lyrics run early'
      : 'the app moves to the line as it is sung - in sync');
}
if (samples[0]?.note) console.log(`\nnote: ${samples[0].note}`);

ws.close();
