const { spawnSync, spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const CANDIDATE_BINARIES = [
  'yt-dlp',
  'yt-dlp.exe',
  'youtube-dl',
  'youtube-dl.exe'
];

const PYTHON_CANDIDATES = ['python', 'python3', 'py'];

let cachedProbe;

/**
 * The children that are running right now.
 *
 * The app can be closed while a lookup is in flight, and the child would be
 * left running with nobody waiting for it: a yt-dlp that sat there for eight
 * hours after the app was closed was found that way. Every child is registered
 * here, and they are all killed when the app goes.
 */
const runningChildren = new Set();

/**
 * Kills a child and everything it started.
 *
 * yt-dlp spawns ffmpeg for anything that has to be merged or converted, so
 * killing the child alone leaves the ffmpeg behind. Windows takes the tree down
 * with taskkill; on the other platforms the child runs as its own process
 * group and the group is killed.
 *
 * `sync` is for the exit handler, which has to finish before the process goes.
 */
function killTree(child, { sync = false } = {}) {
  const pid = child?.pid;
  if (!pid) return;

  if (process.platform === 'win32') {
    const args = ['/pid', String(pid), '/T', '/F'];
    if (sync) spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    else spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' });
    return;
  }

  try {
    // The negative pid is the whole process group, which is why the child is
    // spawned detached.
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * Kills every lookup still running.
 *
 * Called when the app goes. A child left behind after the window closes is a
 * process nobody waits for, and it keeps working long after the app that
 * asked for it is gone.
 */
function killRunningChildren() {
  for (const child of runningChildren) killTree(child, { sync: true });
  runningChildren.clear();
}

process.on('exit', killRunningChildren);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    killRunningChildren();
    process.exit(0);
  });
}

/** How many lookups are running. Used by the checks in this file. */
function runningChildCount() {
  return runningChildren.size;
}

// spawnSync throws rather than returning an error for some failures - EPERM
// from endpoint-protection policy, ENOENT when the resolver itself is missing,
// EBUSY on Windows. A throw here would escape every caller and surface as an
// unexplained failure, so probing always degrades to "not found".
function whichSync(binary) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  let probe;
  try {
    probe = spawnSync(finder, [binary], { encoding: 'utf8', windowsHide: true });
  } catch (error) {
    console.warn(`[ytDlp] Probing ${finder} for ${binary} failed:`, error.message);
    return null;
  }
  if (!probe || probe.status !== 0) return null;
  const first = String(probe.stdout || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  return first || null;
}

// Locates a usable yt-dlp in this order:
//   1. SIDDTIFY_YT_DLP env override (explicit path or command)
//   2. yt-dlp / youtube-dl binary on PATH
//   3. python -m yt_dlp / py -m yt_dlp (common on Windows after `pip install yt-dlp`)
// It deliberately does NOT run the binary to confirm it works. That check used
// to be `yt-dlp --version`, and it cost 1.5 seconds: yt-dlp.exe is a frozen
// PyInstaller bundle that unpacks itself on every launch, so even `--version`
// pays the whole startup. That probe sat on the critical path of the first track
// of every session, for a version string nothing in playback reads. Locating the
// binary is a PATH lookup instead, and the version is read separately and only
// when someone asks for it - see readYtDlpVersion.
//
// The trade this accepts: a binary that is on PATH but broken now reports as
// installed until a real run fails. That failure already has a path - runYtDlp
// returns spawn-failed and the resolver falls through to Invidious and Piped -
// so nothing is lost but the timing of when the problem surfaces.
//
// Never throws: an unexpected probe failure reports "not installed" so callers
// can surface an actionable message instead of an unexplained error. The probe
// result is deliberately left uncached on failure so a transient block (a
// locked-down AV rule, say) can recover on the next attempt.
function resolveYtDlpCommand({ force = false } = {}) {
  if (!force && cachedProbe) return cachedProbe;

  let result = null;
  try {
    const envOverride = process.env.SIDDTIFY_YT_DLP?.trim();
    if (envOverride) {
      if (path.isAbsolute(envOverride) && fs.existsSync(envOverride)) {
        result = { kind: 'binary', command: envOverride, args: [], version: 'env-override', label: `yt-dlp (${path.basename(envOverride)})` };
      } else {
        const located = whichSync(envOverride);
        if (located) result = { kind: 'binary', command: located, args: [], version: null, label: 'yt-dlp (env)' };
      }
    }

    if (!result) {
      for (const binary of CANDIDATE_BINARIES) {
        const located = whichSync(binary);
        const command = located || (process.platform === 'win32' ? null : binary);
        if (!command) continue;
        result = { kind: 'binary', command, args: [], version: null, label: 'yt-dlp' };
        break;
      }
    }

    if (!result) {
      for (const python of PYTHON_CANDIDATES) {
        if (!whichSync(python)) continue;
        // Python starts in tens of milliseconds rather than seconds, and whether
        // the module is really installed is answered by the first real run.
        result = { kind: 'python', command: python, args: ['-m', 'yt_dlp'], version: null, label: `yt-dlp via ${python}` };
        break;
      }
    }
  } catch (error) {
    console.warn('[ytDlp] Probe failed unexpectedly:', error.message);
    return null;
  }

  cachedProbe = result;
  return result;
}

// Reading the version costs a full yt-dlp startup, so it is async - never
// spawnSync, which would block the main process for that same second and a half
// while tools:status answered. Callers that only need to run yt-dlp never touch
// this.
let cachedVersion = null;
let versionInflight = null;

function readYtDlpVersion(resolved = resolveYtDlpCommand()) {
  if (!resolved) return Promise.resolve(null);
  if (cachedVersion !== null) return Promise.resolve(cachedVersion);
  if (versionInflight) return versionInflight;

  versionInflight = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cachedVersion = value;
      resolve(value);
    };

    let child;
    try {
      const invocation = buildInvocation(resolved, ['--version']);
      child = spawn(invocation.command, invocation.args, {
        windowsHide: true,
        detached: process.platform !== 'win32'
      });
    } catch {
      finish(null);
      return;
    }

    // Registered like any other lookup: the app can be closed while the
    // version is being read, and the child must not be left behind.
    runningChildren.add(child);
    const forget = () => runningChildren.delete(child);
    child.on('close', forget);
    child.on('error', forget);

    const timer = setTimeout(() => {
      killTree(child);
      finish(null);
    }, 20000);
    timer.unref();

    let out = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (text) => { out += text; });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0 ? out.trim() || null : null);
    });
  }).finally(() => {
    versionInflight = null;
  });

  return versionInflight;
}

// On Windows, Node cannot spawn .cmd/.bat directly (EINVAL). Those shims must go
// through the command interpreter, which is how several yt-dlp installers
// (pip/conda/scoop shims) expose the binary.
function buildInvocation(resolved, args) {
  const full = [resolved.command, ...resolved.args, ...args].map(quoteArg);
  const target = resolved.command.toLowerCase();

  if (process.platform === 'win32' && (target.endsWith('.cmd') || target.endsWith('.bat'))) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    // Node escapes embedded quotes unless the command line is passed verbatim,
    // which would corrupt the `cmd /s /c` wrapper. Wrap the whole line in an
    // extra pair of quotes so /s keeps the program path intact.
    const line = `"${full.join(' ')}"`;
    return {
      command: comspec,
      args: ['/d', '/s', '/c', line],
      options: { windowsVerbatimArguments: true }
    };
  }

  return { command: resolved.command, args: [...resolved.args, ...args], options: {} };
}

function quoteArg(value) {
  const str = String(value);
  if (!/[\s"^&|<>()]/.test(str)) return str;
  return `"${str.replace(/"/g, '\\"')}"`;
}

// `onStdout` receives each stdout chunk as it arrives. A download reports its
// percentage there, so a caller that shows progress cannot wait for the run to
// finish; without it stdout is still buffered and returned whole.
//
// `signal` makes a lookup cancellable. Search races two providers and kills the
// loser, and a child left running after nobody wants its answer is the same
// orphan problem the exit handler exists for.
function runYtDlp(args, { timeoutMs = 45000, input, onStdout, signal } = {}) {
  const resolved = resolveYtDlpCommand();
  if (!resolved) {
    return Promise.resolve({ ok: false, reason: 'yt-dlp-not-installed', stderr: '' });
  }
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, reason: 'aborted', stderr: '' });
  }

  // Force UTF-8 on everything yt-dlp writes.
  //
  // On Windows the child inherits the console code page, so a title containing
  // "øneheart" is written as a single cp850 byte that Node then decodes as UTF-8
  // and turns into U+FFFD - the character is silently destroyed. PYTHONIOENCODING
  // does not help: yt-dlp.exe is a frozen binary that sets its own stdio and
  // ignores the variable. `--encoding` is yt-dlp's own switch and does work, and
  // it belongs here rather than at each call site so no caller can forget it.
  // `--dump-json` callers were already safe, since json.dumps escapes non-ASCII.
  const withEncoding = args.includes('--encoding') ? args : ['--encoding', 'utf-8', ...args];

  const invocation = buildInvocation(resolved, withEncoding);

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group, so the whole group can be killed at once.
        detached: process.platform !== 'win32',
        ...invocation.options
      });
    } catch (error) {
      resolve({ ok: false, reason: 'spawn-failed', stderr: error.message });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    runningChildren.add(child);
    const forget = () => runningChildren.delete(child);
    child.on('close', forget);
    child.on('error', forget);

    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      killTree(child);
      finish({ ok: false, reason: 'aborted', stderr, stdout });
    };

    timer = setTimeout(() => {
      // The whole tree, not just the child: yt-dlp may have an ffmpeg of its
      // own, and killing the child alone would leave that running too.
      killTree(child);
      finish({ ok: false, reason: 'timeout', stderr, stdout });
    }, timeoutMs);
    // A pending timeout must not hold the app open: the child keeps the event
    // loop alive on its own while the lookup is still going.
    timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });

    // setEncoding before listening: it hands each chunk to the StringDecoder,
    // which holds back an incomplete multi-byte sequence and prepends it to the
    // next one. Decoding chunks independently instead turned any non-ASCII
    // character that straddled a chunk boundary into U+FFFD, permanently
    // mangling titles and artists like "Jalão" on their way into the library.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', text => {
      stdout += text;
      try { onStdout?.(text); } catch { /* a bad listener must not fail the run */ }
    });
    child.stderr.on('data', text => { stderr += text; });

    child.on('error', (error) => {
      cachedProbe = null;
      finish({ ok: false, reason: 'spawn-failed', stderr: error.message });
    });

    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true, stdout, stderr });
        return;
      }
      const unsupported = /Unsupported URL|does not support/i.test(stderr);
      finish({ ok: false, reason: unsupported ? 'unsupported-url' : `exit-${code}`, stderr, stdout });
    });

    if (input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

function getYtDlpStatus() {
  const resolved = resolveYtDlpCommand();
  return {
    installed: Boolean(resolved),
    label: resolved?.label || null,
    version: resolved?.version || null,
    command: resolved?.command || null,
    args: resolved?.args || []
  };
}

// The same status with the version filled in, which is the shape the tool
// readout in the import dialog shows. Only this reaches for `yt-dlp --version`;
// anything on the playback path must use the synchronous getYtDlpStatus instead.
async function getYtDlpStatusAsync() {
  const status = getYtDlpStatus();
  if (!status.installed) return status;

  const version = await readYtDlpVersion();
  if (!version) return status;

  // Rebuild the same wording the synchronous probe used to produce, so the tool
  // readout in the import dialog is byte-for-byte what it was. The env override
  // forms never carried a version and still do not; the parenthesis is what
  // distinguishes them from a binary found on PATH or a python module.
  let label = status.label;
  if (!label.includes('(')) {
    label = status.args.length ? `yt-dlp via ${status.command} ${version}` : `yt-dlp ${version}`;
  }

  return { ...status, version, label };
}

/**
 * Stable identity for a track discovered through yt-dlp.
 *
 * Two producers build song records - playlist imports and live search - and
 * they must agree, or the same video ends up with two ids: it then highlights
 * two rows at once, is stored twice in a playlist, and misses the resolved
 * stream cached under the other key.
 *
 * Flat entries carry `ie_key` (e.g. "Youtube", "Soundcloud"), not
 * `extractor_key`; both are accepted because the top-level playlist object uses
 * the latter.
 */
// `yt` for YouTube: that is the prefix already used by every id written to
// existing playlists, so it must not drift. Other extractors stay distinct so
// the same track from two services does not collapse into one id.
const ID_PREFIXES = { youtube: 'yt', yt: 'yt', youtubetab: 'yt' };

function ytDlpTrackId(entry, fallbackIndex) {
  const raw = entry?.id;
  if (!raw) return fallbackIndex === undefined ? null : `ytdlp-${fallbackIndex}`;
  const source = String(entry?.ie_key || entry?.extractor_key || 'yt').toLowerCase();
  return `${ID_PREFIXES[source] || source}:${raw}`;
}

module.exports = {
  resolveYtDlpCommand,
  runYtDlp,
  getYtDlpStatus,
  getYtDlpStatusAsync,
  readYtDlpVersion,
  ytDlpTrackId,
  killTree,
  killRunningChildren,
  runningChildCount
};

// Run: node electron/ytDlp.js
if (require.main === module) {
  const assert = require('node:assert');
  const { spawn: spawnChild } = require('node:child_process');

  // The whole point of splitting the probe: locating yt-dlp must not run it.
  // A frozen yt-dlp.exe takes ~1.5s to start, even for --version, so a probe
  // that spawns it puts 1.5s in front of the first track of every session.
  //
  // The budget below is deliberately loose - `where` alone measured ~130ms - and
  // is here as a guard against the spawn creeping back in, not as a benchmark.
  const started = Date.now();
  const resolved = resolveYtDlpCommand();
  const elapsed = Date.now() - started;

  assert.ok(!(resolved instanceof Promise), 'locating yt-dlp must stay synchronous');
  if (resolved) {
    assert.ok(typeof resolved.command === 'string' && resolved.command.length > 0,
      'a located yt-dlp has to carry the command to run');
    assert.deepStrictEqual(Array.isArray(resolved.args) ? resolved.args : null, resolved.args,
      'args must be an array');
    assert.ok(elapsed < 600, `locating yt-dlp took ${elapsed}ms; it is running the binary again`);
  }

  // A child left behind after the app is closed is a process nobody waits
  // for: a yt-dlp that sat there for eight hours was found that way.
  const checks = async () => {
    const sleeper = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      windowsHide: true,
      stdio: 'ignore',
      detached: process.platform !== 'win32'
    });
    const pid = sleeper.pid;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(pid, 'the test process must have a pid');

    killTree(sleeper);
    await new Promise((resolve) => setTimeout(resolve, 600));

    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.strictEqual(alive, false, 'killTree must leave nothing running');

    // A lookup that runs out of time has to take its child with it.
    if (resolved) {
      const before = runningChildCount();
      const outcome = await runYtDlp(['--sleep-requests', '30', '-J', 'https://example.com/'], {
        timeoutMs: 800
      });
      assert.strictEqual(outcome.ok, false, 'a lookup that times out must not report success');
      assert.strictEqual(outcome.reason, 'timeout', 'a lookup that times out says so');

      // The child is killed, so it closes and drops out of the registry.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.strictEqual(runningChildCount(), before,
        'a timed out lookup must not leave a process running');

      // Aborting a lookup has to stop it at once, not leave it until its own
      // timeout, and the child has to go with it.
      const controller = new AbortController();
      const abortedRun = runYtDlp(['--sleep-requests', '30', '-J', 'https://example.com/'], {
        timeoutMs: 5000,
        signal: controller.signal
      });
      setTimeout(() => controller.abort(), 200);
      const abortedOutcome = await abortedRun;
      assert.strictEqual(abortedOutcome.reason, 'aborted',
        'an aborted lookup must report the abort rather than its timeout');

      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.strictEqual(runningChildCount(), before,
        'an aborted lookup must not leave a process running');
    }

    // The version reader is the only thing allowed to spawn, and it must not
    // throw or hang when there is nothing installed.
    const version = await readYtDlpVersion(resolved);
    assert.ok(version === null || typeof version === 'string',
      'the version must be a string or null, never anything else');
  };

  checks().then(() => {
    console.log('ytDlp ok');
  }).catch((error) => {
    console.error('ytDlp FAILED:', error.message);
    process.exitCode = 1;
  });
}
