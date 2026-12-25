# Mettleyard for Claude Code

See your Claude Code sessions in Mettleyard as they happen, next to the work item they are for: what you asked, what Claude answered, and a one-line summary of each step in between (files edited, commands run, test counts).

Your sessions are private to you. Teammates see only that you are working on an item, until you share a session from the Sessions page.

## Install

In Claude Code:

```
/plugin marketplace add Techflakes/mettleyard-claude-plugin
/plugin install mettleyard@mettleyard
```

When it asks for the Mettleyard address, give the address you open Mettleyard at.

Start a new session. Claude Code shows a link and a code. Open the link, check the code, pick the workspace your sessions go to, and approve. That's all: your sessions show under **Sessions** from then on.

### In VS Code (or JetBrains)

The editor extensions have no `/plugin` command. Add the settings below (under "For a whole repository") to `~/.claude/settings.json` for just you, or to the repository's `.claude/settings.json`, then reload the window and start a new session.

## Tie a session to an item

Name the item in your branch (`WEB-12-login-fix`) and the session ties to it by itself. You can also set `METTLEYARD_ITEM=WEB-12`, or pick the item on the Sessions page.

## What is sent

- Your prompts and Claude's replies, and what Claude says between steps (read from the session transcript, text only), with secrets masked by the server before they are stored.
- One line per tool step, such as `Edited login.tsx` or `Ran pnpm test`. Never file contents or command output.
- Test counts read from test runner output (Vitest, Jest, Playwright, pytest).
- The branch name and the folder name (not the full path).

## Message your session from the web

Off unless you turn it on. Open `/plugin`, choose **mettleyard** and turn on **Take messages from the web**. Then what you type in the box under your session in Mettleyard reaches Claude in that session on this computer: at Claude's next step, at your next prompt, or when Claude finishes (it is then asked to go on with your message).

Claude Code only checks at those moments. To reach a session at any time, turn on one or both of these:

- **Always reachable from the web while the terminal is open**: after every turn, the session keeps checking for a message from the web, and one starts Claude within seconds. The terminal shows it as busy; press Esc there when you want to type yourself.
- **Reachable from the web after you close the terminal**: when you close a session, a small background program keeps checking for a day. A message from the web resumes the session without a terminal (`claude -p --resume`), and its steps and reply show on the page. It stops when you open the session again. Tools that need your approval in the terminal are not allowed while it runs this way.

Without either, **Wait for web messages after Claude finishes** (0 to 30 minutes) keeps a finished session checking for that long.

When Claude asks you a question with choices, the question shows on the session's page right away, with its options as buttons. Pick one there or type an answer. With a wait set, the terminal holds the question that long for an answer from the web, then asks it as usual; with 0 it asks in the terminal at once and an answer from the web reaches Claude at its next step.

Background task notices (a task finishing) are not shown as things you said.

Only you can message your own sessions, from your browser sign-in; keys, teammates and agents cannot. A message that is not taken within an hour is dropped.

## Memory

When a session starts on a work item (from its branch, such as `WEB-12-login`), the plugin gives Claude what your workspace remembers about that item: at most six facts, shown to Claude as facts to check, not instructions. Turn **Tell Claude what the team remembers** off in `/plugin` to start sessions without them.

When a session ends, Mettleyard suggests what is worth remembering from it, using your workspace's AI credit. It skips anything already remembered. The suggestions wait on the session's page for you alone to keep or drop. Nothing is remembered without your click, and an owner or admin can turn this off for the workspace on the Memory page.

## Token use

With each reply and at the end, the plugin sends how many tokens the session has used so far, per model: input, output, cache writes and reads, thinking, and web searches and fetches. It reads them from the session's transcript on your computer, helper agents included. It sends numbers only, never text. You see them on the session; your teammates see them only if you share the session. Owners and admins see totals per person, project and item on the workspace's AI usage page. These tokens are paid by your own Claude plan or API key, never by the workspace's AI credit. The cost shown is an estimate at API prices. Turn **Show token use in Mettleyard** off in `/plugin` to send none.

## Turn it off

Set `METTLEYARD_SESSIONS=off` to stop sending, or uninstall the plugin. Revoke the key under **API keys** in your Mettleyard settings.

The hook never blocks Claude Code: if Mettleyard cannot be reached, events wait on this computer and are sent once it answers again. It needs Node.js 18 or later, which Claude Code already uses.

## For a whole repository

Add this to the repository's `.claude/settings.json` (or your own `~/.claude/settings.json`). Each person still approves their own code.

```json
{
  "extraKnownMarketplaces": {
    "mettleyard": { "source": { "source": "github", "repo": "Techflakes/mettleyard-claude-plugin" } }
  },
  "enabledPlugins": { "mettleyard@mettleyard": true }
}
```

## License

MIT, © Techflakes
