// Pure helpers for the Mettleyard session hook. No dependencies: Claude Code runs this with the
// Node it already has.

import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const one = (s, max = 200) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** The server keeps 20 000 characters of a prompt or reply; more is never sent. */
const TEXT_MAX = 20_000;

const file = (p) => (p ? basename(String(p).replace(/\\/g, '/')) : '');

/** One line for a tool step, and the files it touched. Never the file's content. */
export function describeTool(name, input = {}) {
  const tool = String(name ?? '');
  const i = input && typeof input === 'object' ? input : {};
  switch (tool) {
    case 'Edit':
    case 'MultiEdit':
      return { text: `Edited ${file(i.file_path)}`, files: i.file_path ? [i.file_path] : [] };
    case 'Write':
      return { text: `Wrote ${file(i.file_path)}`, files: i.file_path ? [i.file_path] : [] };
    case 'NotebookEdit':
      return {
        text: `Edited ${file(i.notebook_path)}`,
        files: i.notebook_path ? [i.notebook_path] : [],
      };
    case 'Read':
      return { text: `Read ${file(i.file_path)}`, files: [] };
    case 'Bash':
    case 'PowerShell':
      return { text: `Ran ${one(i.command, 160)}`, files: [] };
    case 'Grep':
      return { text: `Searched for ${one(i.pattern, 80)}`, files: [] };
    case 'Glob':
      return { text: `Looked for files ${one(i.pattern, 80)}`, files: [] };
    case 'WebFetch': {
      let host = '';
      try {
        host = new URL(String(i.url)).host;
      } catch {
        /* not a URL */
      }
      return { text: `Read a web page${host ? ` on ${host}` : ''}`, files: [] };
    }
    case 'WebSearch':
      return { text: `Searched the web for ${one(i.query, 80)}`, files: [] };
    case 'Task':
    case 'Agent':
      return { text: `Started a helper: ${one(i.description, 80)}`, files: [] };
    case 'TodoWrite':
      return { text: 'Updated the to-do list', files: [] };
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
      if (mcp) return { text: `Used ${mcp[1]}: ${mcp[2].replace(/_/g, ' ')}`, files: [] };
      return { text: `Used ${one(tool, 60) || 'a tool'}`, files: [] };
    }
  }
}

/** Test counts in a command's output (Vitest, Jest, Playwright, pytest), or null. */
export function parseTests(output) {
  // eslint-disable-next-line no-control-regex -- colour codes in terminal output
  const out = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  const num = (re) => {
    const m = re.exec(out);
    return m ? Number(m[1]) : null;
  };
  // Vitest: "Tests  1 failed | 12 passed (13)"
  const vitest = /^\s*Tests\s+(.+\(\d+\))\s*$/m.exec(out);
  if (vitest) {
    return {
      passed: num(/^\s*Tests\s+.*?(\d+) passed/m) ?? 0,
      failed: num(/^\s*Tests\s+.*?(\d+) failed/m) ?? 0,
    };
  }
  // Jest: "Tests:       1 failed, 12 passed, 13 total"
  if (/^Tests:\s/m.test(out)) {
    return {
      passed: num(/^Tests:.*?(\d+) passed/m) ?? 0,
      failed: num(/^Tests:.*?(\d+) failed/m) ?? 0,
    };
  }
  // pytest: "==== 1 failed, 12 passed in 0.12s ===="
  const py = /^=+ (.*) in [\d.]+s/m.exec(out);
  if (py && /passed|failed/.test(py[1])) {
    return {
      passed: Number(/(\d+) passed/.exec(py[1])?.[1] ?? 0),
      failed: Number(/(\d+) failed/.exec(py[1])?.[1] ?? 0),
    };
  }
  // Playwright: "  12 passed (30s)" and "  1 failed"
  const pwPassed = num(/^\s+(\d+) passed \(/m);
  if (pwPassed !== null) return { passed: pwPassed, failed: num(/^\s+(\d+) failed\s*$/m) ?? 0 };
  return null;
}

/** The text a tool's result holds, whatever its shape. */
export function toolOutput(response) {
  if (!response) return '';
  if (typeof response === 'string') return response;
  if (typeof response !== 'object') return '';
  return [response.stdout, response.stderr, response.output, response.content]
    .filter((x) => typeof x === 'string')
    .join('\n');
}

/** The checked-out branch of the repository `cwd` is in, read from .git (no git needed). */
export function gitBranch(cwd) {
  let dir = resolve(cwd || '.');
  for (let i = 0; i < 40; i++) {
    const dotGit = join(dir, '.git');
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        const head = join(gitDir, 'HEAD');
        if (!existsSync(head)) {
          // A worktree or submodule: .git is a file naming the real directory.
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
          if (!m) return null;
          gitDir = resolve(dir, m[1].trim());
        }
        const ref = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
        const m = /^ref:\s*refs\/heads\/(.+)$/.exec(ref);
        return m ? m[1] : null;
      } catch {
        return null;
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** The event the server stores for one hook call, or null when there is nothing to send. */
export function eventFor(kind, hook, env = {}) {
  const sessionId = String(hook.session_id ?? '').slice(0, 200);
  if (!sessionId) return null;
  const base = {
    sessionId,
    kind,
    at: new Date().toISOString(),
    ...(hook.cwd && { folder: String(hook.cwd).slice(0, 1000) }),
    // Within the server's limits, so a long branch or a stray value never loses the event.
    ...(env.branch && { branch: String(env.branch).slice(0, 250) }),
    ...(env.item && /^[A-Za-z][A-Za-z0-9]{1,9}-\d{1,7}$/.test(env.item) && { item: env.item }),
  };
  const long = (t) => String(t ?? '').slice(0, TEXT_MAX);
  switch (kind) {
    case 'start':
      return base;
    case 'prompt':
      return { ...base, text: long(hook.prompt) };
    case 'reply':
      return { ...base, text: long(hook.last_assistant_message) };
    case 'notice':
      return { ...base, text: one(hook.message, 500) };
    case 'end':
      return { ...base, text: one(hook.reason, 100) };
    case 'tool': {
      const { text, files } = describeTool(hook.tool_name, hook.tool_input);
      const tests =
        hook.tool_name === 'Bash' || hook.tool_name === 'PowerShell'
          ? parseTests(toolOutput(hook.tool_response))
          : null;
      return {
        ...base,
        tool: String(hook.tool_name ?? '').slice(0, 120),
        text,
        ...(files.length && { files }),
        ...(tests && { tests }),
      };
    }
    default:
      return null;
  }
}

/**
 * The sign-in link to open, or null: only http(s) on the configured server. The link comes from
 * the server's answer and is never passed through a shell.
 */
export function safeLink(url, server) {
  try {
    const link = new URL(String(url));
    if (!/^https?:$/.test(link.protocol)) return null;
    if (link.origin !== new URL(String(server)).origin) return null;
    return link.href;
  } catch {
    return null;
  }
}
