#!/usr/bin/env node
// Mettleyard session hook for Claude Code. Each hook call sends one event (what you asked, a
// one-line summary of a tool step, the reply, a notice, the end) to your Mettleyard workspace.
// The first session asks you to connect: open the link it shows and approve the code.
//
// It never blocks Claude Code: every failure is swallowed, it exits 0, and it prints nothing
// except the connect message at the start of a session.

import { spawn } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  renameSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { eventFor, gitBranch } from './lib.mjs';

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

async function post(path, body, key) {
  return fetch(`${server}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key && { authorization: `Bearer ${key}` }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

function openBrowser(url) {
  if (process.env.METTLEYARD_NO_BROWSER) return;
  try {
    const [cmd, args] =
      process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : process.platform === 'darwin'
          ? ['open', [url]]
          : ['xdg-open', [url]];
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
  // A revoked key, or a workspace left: connect again at the next session (nothing to retry).
  if (res.status === 401 || res.status === 403) {
    save({});
    return true;
  }
  // Refused as invalid: retrying would not help.
  if (res.status >= 400 && res.status < 500 && res.status !== 429) return true;
  return res.ok;
}

/** Send, keeping the event on this computer when the server cannot take it now. */
async function sendOrKeep(conn, event) {
  if (await send(conn, event)) {
    await flushQueue(conn);
    return;
  }
  queue(event);
}

async function flushQueue(conn) {
  if (!existsSync(queueFile)) return;
  // Claim the queue first, so two hooks running at once never send it twice.
  const claimed = `${queueFile}.${process.pid}`;
  try {
    renameSync(queueFile, claimed);
  } catch {
    return;
  }
  const events = readFileSync(claimed, 'utf8')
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
  rmSync(claimed, { force: true });
  for (const [i, e] of events.entries()) {
    if (!(await send(conn, e))) {
      // Still down: keep this one and the rest for the next hook.
      for (const rest of events.slice(i)) queue(rest);
      return;
    }
  }
}

async function main() {
  if (process.env.METTLEYARD_SESSIONS === 'off') return;
  const hook = await readStdin();
  const event = eventFor(kind, hook, {
    branch: gitBranch(hook.cwd || process.cwd()),
    item: process.env.METTLEYARD_ITEM,
  });
  if (!event) return;

  let conn = readJsonFile(configFile) ?? {};
  // Another address in the settings: the old key belongs to another server.
  if ((conn.server && conn.server !== server) || (conn.pending && conn.pending.server !== server)) {
    conn = {};
  }
  if (conn.key && conn.workspace) {
    await sendOrKeep(conn, event);
    return;
  }
  if (conn.pending && conn.pending.expiresAt > Date.now()) {
    const done = await finishConnect(conn);
    if (done) {
      await flushQueue(done);
      await sendOrKeep(done, event);
      return;
    }
    queue(event);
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

main()
  .catch(() => {})
  .finally(() => process.exit(0));
