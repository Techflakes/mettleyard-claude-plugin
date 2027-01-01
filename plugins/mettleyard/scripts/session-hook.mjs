#!/usr/bin/env node
// Mettleyard session hook for Claude Code. Each hook call sends one event (what you asked, a
// one-line summary of a tool step, the reply, a notice, the end) to your Mettleyard workspace.
// The first session asks you to connect: open the link it shows and approve the code.
//
// It never blocks Claude Code: every failure is swallowed, it exits 0, and it prints nothing
// except the connect message at the start of a session, and messages from the web when you
// turned those on.

import { spawn } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  readdirSync,
  renameSync,
  statSync,
  rmSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  addTranscriptUsage,
  eventFor,
  gitBranch,
  helperLaunch,
  helperTranscripts,
  injectOutput,
  listenMs,
  memoryContext,
  optionOn,
  safeLink,
  sumUsage,
  transcriptTexts,
} from './lib.mjs';

const kind = process.argv[2] ?? '';
const server = (
  process.env.CLAUDE_PLUGIN_OPTION_SERVER ||
  process.env.METTLEYARD_SERVER ||
  'http://localhost:3000'
).replace(/\/+$/, '');
const dataDir = process.env.CLAUDE_PLUGIN_DATA || join(homedir(), '.mettleyard', 'claude-code');
const configFile = join(dataDir, 'connection.json');
const queueFile = join(dataDir, 'queue.jsonl');
const QUEUE_MAX = 500;

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function save(conn) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify(conn, null, 2), { mode: 0o600 });
}

async function readStdin() {
  if (process.stdin.isTTY) return {};
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
}

async function post(path, body, key, timeoutMs = 5000) {
  return fetch(`${server}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key && { authorization: `Bearer ${key}` }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

function openBrowser(url) {
  if (process.env.METTLEYARD_NO_BROWSER) return;
  try {
    // Only a link on the configured server, and never through a shell.
    const safe = safeLink(url, server);
    if (!safe) return;
    const [cmd, args] =
      process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', safe]]
        : process.platform === 'darwin'
          ? ['open', [safe]]
          : ['xdg-open', [safe]];
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    /* no browser here: the link is in the message */
  }
}

/** Start the device sign-in: the person approves the code at the link the server gives. */
async function startConnect() {
  const res = await post('/api/v1/cli/device', {
    clientName: `Claude Code on ${hostname()}`.slice(0, 60),
    scopes: ['sessions'],
  });
  if (!res.ok) return null;
  const { data } = await res.json();
  const pending = {
    server,
    deviceCode: data.deviceCode,
    userCode: data.userCode,
    url: data.verificationUrl,
    expiresAt: Date.now() + data.expiresIn * 1000,
  };
  save({ pending });
  openBrowser(pending.url);
  return pending;
}

/** One poll: the key and workspace once the person approved, else nothing. */
async function finishConnect(conn) {
  const res = await post('/api/v1/cli/device/token', { deviceCode: conn.pending.deviceCode });
  if (res.status === 404) {
    save({});
    return null;
  }
  if (!res.ok) return null;
  const { data } = await res.json();
  if (data.status !== 'approved' || !data.workspace) return null;
  const done = { server, key: data.key, workspace: data.workspace };
  save(done);
  return done;
}

function queue(event) {
  try {
    mkdirSync(dataDir, { recursive: true });
    const lines = existsSync(queueFile) ? readFileSync(queueFile, 'utf8').split('\n') : [];
    if (lines.filter(Boolean).length >= QUEUE_MAX) return;
    appendFileSync(queueFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

/** Send one event; false when it should be tried again later (server down or failing). */
async function send(conn, event) {
  let res;
  try {
    res = await post(
      `/api/v1/workspaces/${encodeURIComponent(conn.workspace)}/sessions/events`,
      event,
      conn.key,
    );
  } catch {
    return false;
  }
  // A revoked key, a workspace left or renamed: connect again at the next session.
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    save({});
    return true;
  }
  // Refused as invalid: retrying would not help.
  if (res.status >= 400 && res.status < 500 && res.status !== 429) return true;
  // MTLYRD-242: a start answers with what the workspace remembers about the work.
  if (res.ok && event.kind === 'start') {
    try {
      startMemory = (await res.json())?.data?.memory ?? null;
    } catch {
      startMemory = null;
    }
  }
  return res.ok;
}

/** What the server remembered about the work, from this hook's start event (MTLYRD-242). */
let startMemory = null;
/** Hand Claude what is remembered when a session starts, unless turned off on this computer. */
const recallAtStart = !/^(false|0|off|no)$/i.test(
  String(
    process.env.CLAUDE_PLUGIN_OPTION_RECALL_AT_START ??
      process.env.METTLEYARD_RECALL_AT_START ??
      '',
  ).trim(),
);

/** At SessionStart: the remembered facts as context for Claude, when there are any. */
function giveStartMemory() {
  const context = recallAtStart ? memoryContext(startMemory) : '';
  if (!context) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
    }),
  );
}

/** How long one hook may spend resending; hooks get 15 seconds, the start hook waits for none. */
const FLUSH_BUDGET_MS = kind === 'start' ? 0 : 7000;
const started = Date.now();

/** Send in order after what is waiting; keep the event on this computer if it cannot go now. */
async function sendOrKeep(conn, event) {
  await flushQueue(conn);
  if (existsSync(queueFile) || !(await send(conn, event))) queue(event);
}

function readQueue(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** Put events back at the front of the queue, in order. */
function requeue(events) {
  if (!events.length) return;
  const later = existsSync(queueFile) ? readFileSync(queueFile, 'utf8') : '';
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(queueFile, events.map((e) => `${JSON.stringify(e)}\n`).join('') + later, {
    mode: 0o600,
  });
}

/** Queues claimed by a hook that was stopped midway (older than a minute) go back in line. */
function adoptLeftovers() {
  try {
    for (const name of readdirSync(dataDir)) {
      if (!/^queue\.jsonl\.\d+$/.test(name)) continue;
      const path = join(dataDir, name);
      if (Date.now() - statSync(path).mtimeMs < 60_000) continue;
      const events = readQueue(path);
      rmSync(path, { force: true });
      requeue(events);
    }
  } catch {
    /* best effort */
  }
}

async function flushQueue(conn) {
  if (Date.now() - started >= FLUSH_BUDGET_MS) return;
  adoptLeftovers();
  if (!existsSync(queueFile)) return;
  // Claim the queue first, so two hooks running at once never send it twice.
  const claimed = `${queueFile}.${process.pid}`;
  try {
    renameSync(queueFile, claimed);
  } catch {
    return;
  }
  // A rename keeps the old mtime: mark the claim as fresh, or a hook running
  // alongside would take it for an abandoned one and send it a second time.
  try {
    const now = new Date();
    utimesSync(claimed, now, now);
  } catch {
    /* best effort */
  }
  const events = readQueue(claimed);
  let i = 0;
  while (i < events.length && Date.now() - started < FLUSH_BUDGET_MS) {
    if (!(await send(conn, events[i]))) break;
    i++;
    // What is left stays on disk, so a hook stopped midway loses nothing.
    writeFileSync(
      claimed,
      events
        .slice(i)
        .map((e) => `${JSON.stringify(e)}\n`)
        .join(''),
    );
  }
  rmSync(claimed, { force: true });
  requeue(events.slice(i));
}

/** Wait for the lock up to `waitMs`; a lock older than 30 seconds was left by a stopped hook. */
async function lock(dir, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(dir);
      return true;
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > 30_000)
          rmSync(dir, { recursive: true, force: true });
      } catch {
        /* gone already */
      }
    }
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * What Claude wrote between steps since the last hook, as `say` events (MTLYRD-238). A tool step
 * sends text up to its tool call; Stop sends the rest, less the final reply it sends itself.
 */
async function saysFor(hook, env, step) {
  if (!['tool', 'pre', 'ask', 'reply'].includes(kind) || !hook.transcript_path || !hook.session_id)
    return [];
  const id = String(hook.session_id)
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, 120);
  const marks = join(dataDir, 'marks');
  const markFile = join(marks, `${id}.json`);
  const lockDir = join(marks, `${id}.lock`);
  try {
    mkdirSync(marks, { recursive: true });
    if (!(await lock(lockDir, kind === 'reply' ? 3000 : 0))) return [];
    try {
      const mark = readJsonFile(markFile);
      const path = String(hook.transcript_path);
      const from = mark && mark.path === path ? Number(mark.offset) || 0 : 0;
      const { texts, offset } = transcriptTexts(path, from, kind === 'reply');
      writeFileSync(markFile, JSON.stringify({ path, offset }), { mode: 0o600 });
      const final = String(hook.last_assistant_message ?? '').trim();
      const kept = kind === 'reply' && final ? texts.filter((t) => t.text !== final) : texts;
      // Never after the step or reply it came before, whatever the clocks say.
      const at = (t) => (t.at && Date.parse(t.at) < Date.parse(step.at) ? t.at : step.at);
      return kept
        .map((t) => eventFor('say', { ...hook, text: t.text, at: at(t) }, env))
        .filter(Boolean);
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  } catch {
    return [];
  }
}

/** Token counts go with replies and the end, unless turned off on this computer (MTLYRD-243). */
const reportTokens = !/^(false|0|off|no)$/i.test(
  String(
    process.env.CLAUDE_PLUGIN_OPTION_REPORT_TOKENS ?? process.env.METTLEYARD_REPORT_TOKENS ?? '',
  ).trim(),
);

/**
 * The session's running token totals per model, from its transcript and its helper agents'
 * (MTLYRD-243). Each file is read from where the last call stopped. Numbers only.
 */
function usageFor(hook) {
  if (!reportTokens || !['reply', 'end'].includes(kind) || !hook.transcript_path) return null;
  if (!hook.session_id) return null;
  const id = String(hook.session_id)
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, 120);
  const marks = join(dataDir, 'marks');
  const stateFile = join(marks, `${id}.usage.json`);
  try {
    mkdirSync(marks, { recursive: true });
    const saved = readJsonFile(stateFile) ?? {};
    const files = saved.files && typeof saved.files === 'object' ? saved.files : {};
    const path = String(hook.transcript_path);
    const list = (dir) => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    };
    const next = {};
    for (const f of [path, ...helperTranscripts(path, list)]) {
      next[f] = addTranscriptUsage(f, files[f]);
    }
    writeFileSync(stateFile, JSON.stringify({ files: next }), { mode: 0o600 });
    const usage = sumUsage(Object.values(next).map((s) => s.totals));
    return Object.keys(usage).length ? usage : null;
  } catch {
    return null;
  }
}

/** Messages from the web are taken only when the person turned them on on this computer. */
const webMessages = optionOn(
  process.env.CLAUDE_PLUGIN_OPTION_WEB_MESSAGES ?? process.env.METTLEYARD_WEB_MESSAGES,
);
const listenFor = listenMs(
  process.env.CLAUDE_PLUGIN_OPTION_LISTEN_MINUTES ?? process.env.METTLEYARD_LISTEN_MINUTES,
);
/** Keep listening after every turn until a message comes or the person presses Esc. */
const listenAlways = optionOn(
  process.env.CLAUDE_PLUGIN_OPTION_LISTEN_ALWAYS ?? process.env.METTLEYARD_LISTEN_ALWAYS,
);
/** When the terminal closes, a watcher resumes the session for messages from the web. */
const backgroundResume = optionOn(
  process.env.CLAUDE_PLUGIN_OPTION_BACKGROUND_RESUME ?? process.env.METTLEYARD_BACKGROUND_RESUME,
);
/** Set for a session the watcher resumed: it never listens or starts another watcher. */
const inBackground = process.env.METTLEYARD_BACKGROUND === '1';
/** Poll every 3 seconds at first, then every 10 seconds, for as long as `ms`. */
async function listen(conn, sessionId, ms) {
  const start = Date.now();
  let messages = [];
  while (!messages.length && Date.now() - start < ms) {
    await new Promise((r) => setTimeout(r, Date.now() - start < 600_000 ? 3000 : 10_000));
    messages = await takeMessages(conn, sessionId);
  }
  return messages;
}
const safeId = (id) =>
  String(id ?? '')
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, 120);

/** One ask for the messages waiting for this session; an empty list when it cannot ask. */
async function takeMessages(conn, sessionId) {
  try {
    const res = await post(
      `/api/v1/workspaces/${encodeURIComponent(conn.workspace)}/sessions/messages/take`,
      { sessionId },
      conn.key,
      3000,
    );
    if (!res.ok) return [];
    const { data } = await res.json();
    return Array.isArray(data?.messages) ? data.messages : [];
  } catch {
    return [];
  }
}

/**
 * MTLYRD-240: hand messages typed on the session's page to Claude. A tool step asks at most every
 * 5 seconds; a prompt always asks; Stop asks, then keeps listening as long as the person chose.
 * Prints nothing when messages are off, not connected or nothing is waiting.
 */
async function inject(hook) {
  if (!webMessages || !hook.session_id) return;
  const conn = readJsonFile(configFile) ?? {};
  if (!conn.key || !conn.workspace || (conn.server && conn.server !== server)) return;
  const event = String(hook.hook_event_name ?? '');
  const id = String(hook.session_id)
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, 120);
  const marks = join(dataDir, 'marks');
  const asked = join(marks, `${id}.asked`);
  if (event === 'PostToolUse') {
    try {
      if (Date.now() - statSync(asked).mtimeMs < 5000) return;
    } catch {
      /* never asked yet */
    }
  }
  try {
    mkdirSync(marks, { recursive: true });
    writeFileSync(asked, '');
  } catch {
    /* best effort */
  }
  const sessionId = String(hook.session_id).slice(0, 200);
  let messages = await takeMessages(conn, sessionId);
  const wait = inBackground ? 0 : listenAlways ? Infinity : listenFor;
  if (!messages.length && event === 'Stop' && wait > 0) {
    messages = await listen(conn, sessionId, wait);
  }
  const out = injectOutput(event, messages);
  if (out) process.stdout.write(JSON.stringify(out));
}

/**
 * Claude is about to ask the person a question (AskUserQuestion). The page already shows it;
 * when messages from the web are on and the person chose to keep listening, wait that long for an
 * answer typed there. An answer stops the terminal question and goes to Claude instead; none
 * lets the question show in the terminal as usual.
 */
async function answerFromWeb(conn, hook) {
  // Resumed in the background nobody sees the terminal: wait up to 30 minutes for the web.
  const wait = inBackground ? 30 * 60_000 : listenFor;
  if (!webMessages || wait <= 0 || !hook.session_id) return;
  const sessionId = String(hook.session_id).slice(0, 200);
  let messages = await takeMessages(conn, sessionId);
  if (!messages.length) messages = await listen(conn, sessionId, wait);
  const out = injectOutput('PreToolUse', messages);
  if (out) process.stdout.write(JSON.stringify(out));
}

const WATCH_LIFE_MS = Number(process.env.METTLEYARD_WATCH_MS) || 24 * 3_600_000;
const WATCH_POLL_MS = Number(process.env.METTLEYARD_WATCH_POLL_MS) || 10_000;
const watchFile = (id) => join(dataDir, 'marks', `${safeId(id)}.watch`);

/** The terminal closed: start a watcher for this session, detached from Claude Code. */
function startWatcher(hook) {
  const id = String(hook.session_id ?? '');
  if (!/^[A-Za-z0-9-]{1,200}$/.test(id)) return;
  if (String(hook.reason ?? '') === 'clear') return; // the terminal goes on with a new session
  try {
    mkdirSync(join(dataDir, 'marks'), { recursive: true });
    const child = spawn(process.execPath, [process.argv[1], 'watch'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        METTLEYARD_WATCH_SESSION: id,
        METTLEYARD_WATCH_CWD: String(hook.cwd || process.cwd()),
      },
    });
    child.unref();
  } catch {
    /* best effort */
  }
}

/** The session is open again in a terminal: its watcher stops. */
function stopWatcher(id) {
  const file = watchFile(id);
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    rmSync(file, { force: true });
    if (pid > 0 && pid !== process.pid) process.kill(pid);
  } catch {
    /* no watcher */
  }
}

/** Resume the session without a terminal (`claude -p --resume`), the message on stdin. */
function runClaude(id, cwd, text) {
  const custom = process.env.METTLEYARD_CLAUDE;
  const args = ['-p', '--resume', id];
  const [cmd, argv] =
    custom && /\.m?js$/.test(custom)
      ? [process.execPath, [custom, ...args]]
      : [custom || 'claude', args];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, argv, {
        cwd,
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
        // On Windows `claude` is a .cmd shim; the arguments are fixed and the id is checked.
        shell: process.platform === 'win32' && !custom,
        env: { ...process.env, METTLEYARD_BACKGROUND: '1', METTLEYARD_FROM_WEB: '1' },
      });
    } catch {
      resolve();
      return;
    }
    const kill = setTimeout(() => child.kill(), 2 * 3_600_000);
    child.on('error', () => {
      clearTimeout(kill);
      resolve();
    });
    child.on('exit', () => {
      clearTimeout(kill);
      resolve();
    });
    child.stdin.end(text);
  });
}

/**
 * The watcher: while the terminal is closed, ask for messages every 10 seconds; each one resumes
 * the session in the background, and its steps and reply show on the page through these hooks.
 * It stops when the session opens in a terminal again, another watcher takes over, or a day
 * passes without a message.
 */
async function watch() {
  const id = String(process.env.METTLEYARD_WATCH_SESSION ?? '');
  const cwd = String(process.env.METTLEYARD_WATCH_CWD ?? process.cwd());
  if (!/^[A-Za-z0-9-]{1,200}$/.test(id)) return;
  const conn = readJsonFile(configFile) ?? {};
  if (!conn.key || !conn.workspace || (conn.server && conn.server !== server)) return;
  const file = watchFile(id);
  const mine = () => {
    try {
      return readFileSync(file, 'utf8') === String(process.pid);
    } catch {
      return false;
    }
  };
  writeFileSync(file, String(process.pid));
  let until = Date.now() + WATCH_LIFE_MS;
  while (Date.now() < until && mine()) {
    const messages = await takeMessages(conn, id);
    if (messages.length) {
      const texts = messages.map((m) => String(m?.text ?? '').trim()).filter(Boolean);
      if (texts.length) await runClaude(id, cwd, texts.join('\n\n'));
      until = Date.now() + WATCH_LIFE_MS;
      continue;
    }
    await new Promise((r) => setTimeout(r, WATCH_POLL_MS));
  }
  if (mine()) rmSync(file, { force: true });
}

/** MTLYRD-273: helpers launched in the background in this session: agent id -> the id of its start. */
function helpersFile(sessionId) {
  const id = String(sessionId ?? '')
    .replace(/[^A-Za-z0-9-]/g, '_')
    .slice(0, 120);
  return id ? join(dataDir, 'helpers', `${id}.json`) : null;
}
function helpersSeen(sessionId) {
  const file = helpersFile(sessionId);
  return (file && readJsonFile(file)) || {};
}
function rememberHelper(sessionId, launch) {
  const file = helpersFile(sessionId);
  if (!file) return;
  try {
    mkdirSync(join(dataDir, 'helpers'), { recursive: true });
    const seen = helpersSeen(sessionId);
    // A long session starts many helpers: keep the newest two hundred.
    const kept = Object.entries({ ...seen, [launch.agentId]: launch.id }).slice(-200);
    writeFileSync(file, JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 });
  } catch {
    /* the helper still shows; only its end may not be matched to its start */
  }
}

async function main() {
  if (process.env.METTLEYARD_SESSIONS === 'off') return;
  if (kind === 'watch') {
    await watch();
    return;
  }
  const hook = await readStdin();
  if (kind === 'start' && !inBackground && hook.session_id) stopWatcher(hook.session_id);
  if (kind === 'end' && webMessages && backgroundResume && !inBackground && hook.session_id) {
    startWatcher(hook);
  }
  // A prompt the watcher gave: the server recorded it already as a message from the web.
  if (kind === 'prompt' && process.env.METTLEYARD_FROM_WEB === '1') return;
  if (kind === 'inject') {
    await inject(hook);
    return;
  }
  const env = { branch: gitBranch(hook.cwd || process.cwd()), item: process.env.METTLEYARD_ITEM };
  if (kind === 'pre') {
    // A step is starting: what Claude said before it goes now, not when the step ends.
    if (hook.tool_name === 'AskUserQuestion') return; // the `ask` hook sends those
    const conn = readJsonFile(configFile) ?? {};
    if (!conn.key || !conn.workspace || (conn.server && conn.server !== server)) return;
    const says = await saysFor(hook, env, { at: new Date().toISOString() });
    for (const e of says) await sendOrKeep(conn, e);
    // MTLYRD-273: a helper's start goes out now, so it shows as working while it runs.
    const started = eventFor('helper-start', hook, env);
    if (started) await sendOrKeep(conn, started);
    return;
  }
  // MTLYRD-273: which helper a step belongs to, and the helpers launched in the background.
  env.helpers = helpersSeen(hook.session_id);
  const launch = helperLaunch(hook);
  if (launch) rememberHelper(hook.session_id, launch);
  const found = eventFor(kind, hook, env);
  if (!found) return;
  const usage = usageFor(hook);
  const event = usage ? { ...found, usage } : found;
  const says = await saysFor(hook, env, event);

  let conn = readJsonFile(configFile) ?? {};
  // Another address in the settings: the old key belongs to another server.
  if ((conn.server && conn.server !== server) || (conn.pending && conn.pending.server !== server)) {
    conn = {};
  }
  if (conn.key && conn.workspace) {
    for (const e of [...says, event]) await sendOrKeep(conn, e);
    if (kind === 'ask') await answerFromWeb(conn, hook);
    if (kind === 'start') giveStartMemory();
    return;
  }
  if (conn.pending && conn.pending.expiresAt > Date.now()) {
    const done = await finishConnect(conn);
    if (done) {
      for (const e of [...says, event]) await sendOrKeep(done, e);
      return;
    }
    for (const e of [...says, event]) queue(e);
    if (kind === 'start') {
      process.stdout.write(
        JSON.stringify({
          systemMessage: `Mettleyard: approve code ${conn.pending.userCode} at ${conn.pending.url} to show your sessions there.`,
        }),
      );
    }
    return;
  }
  // Not connected: only a new session asks, so a busy session is not interrupted.
  if (kind !== 'start') return;
  rmSync(queueFile, { force: true });
  const pending = await startConnect();
  if (!pending) return;
  queue(event);
  process.stdout.write(
    JSON.stringify({
      systemMessage: `Mettleyard: to show your Claude Code sessions there, open ${pending.url} and approve code ${pending.userCode}. Only you see them until you share one.`,
    }),
  );
}

// Exit 0 whatever happened. Let Node finish on its own: process.exit() while a connection is
// still closing can crash Node on Windows (a libuv assertion). Open keep-alive connections
// would hold it up, so a timer ends it soon after.
main()
  .catch(() => {})
  .finally(() => {
    process.exitCode = 0;
    setTimeout(() => process.exit(0), 1500).unref();
  });
