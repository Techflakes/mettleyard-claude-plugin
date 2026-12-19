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

- Your prompts and Claude's replies, with secrets masked by the server before they are stored.
- One line per tool step, such as `Edited login.tsx` or `Ran pnpm test`. Never file contents or command output.
- Test counts read from test runner output (Vitest, Jest, Playwright, pytest).
- The branch name and the folder name (not the full path).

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
