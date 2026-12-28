---
sources:
  - scripts/install.mjs
  - scripts/lib/claude-settings.mjs
  - scripts/lib/browser.mjs
  - scripts/lib/host-hooks.mjs
  - scripts/hooks/guard-rules.mjs
  - config.schema.json
reviewed: 2026-12-28
---

# Host details

mexxi works with the coding agent you already use, so you need not switch tools. The installer sets up Claude Code, Codex, OpenCode and Antigravity from the same shared files. What differs is how each agent loads its settings and MCP servers, and how it runs hooks (Codex skips hooks until trusted in `/hooks`).

- **Claude Code** merges owned settings and hooks into `~/.claude/settings.json`.
- **Codex** runs commands as `$mexxi-…` skills, with a reviewer that can only read.
- **OpenCode** reads the shared commands, skills and agents, with a rendered `opencode.json`.
- **Antigravity** reads rules, skills and hooks from `~/.gemini/config/`.

## Claude Code

The installer merges only the keys it owns into your `settings.json`: `permissions.deny`, `env.BASH_MAX_TIMEOUT_MS`, `cleanupPeriodDays` and the hook entries. It records what it added, so changing `config.json` later removes only those entries.

## Codex

Start a new session after installing. Codex skips new hooks until you approve them once in `/hooks`. A non-empty `AGENTS.override.md` in Codex's home takes precedence over the installed `AGENTS.md`; remove it if you want the shared guidance. Run commands as `$mexxi-wettaq <request>`.

## OpenCode

Its `opencode.json` is rendered, including the Playwright server and the guard plugin.

## Antigravity

The installer links global rules to `~/.gemini/config/AGENTS.md`, links shared and command skills into `~/.gemini/config/skills/`, and merges a `"mexxi-guard"` entry into `~/.gemini/config/hooks.json`. Any other hooks you keep in `hooks.json` stay untouched. Register Playwright MCP in `~/.gemini/config/mcp_config.json` using the snippet the installer prints.

## Playwright MCP

The pin, browser path and output directory come from the `browser` group in `config.json`. Every session with the server registered starts it with `node` from `~/.local/share/mexxi/playwright-mcp/<version>`, never through `npx`. That saves about 100 MiB per session. Claude Code, Codex and Antigravity keep MCP servers in user-owned files, so the installer prints the registration steps and never edits those files:

```bash
claude mcp add --scope user playwright -- node ~/.local/share/mexxi/playwright-mcp/0.0.86/node_modules/@playwright/mcp/cli.js --headless --isolated --browser=chromium --output-dir=<worktree root>
codex mcp add playwright -- node ~/.local/share/mexxi/playwright-mcp/0.0.86/node_modules/@playwright/mcp/cli.js --headless --isolated --browser=chromium --output-dir=<worktree root>
```

The printed lines spell out your home directory. They use Playwright's own Chromium: install it once with `npx -y @playwright/mcp@0.0.86 install-browser chromium`. With `browser.executablePath` set, they pass `--executable-path` instead. `install --check` fails when the pinned copy is missing or when a registered server drifts.

The output directory stays the worktree root so rendered QA can write into each task's evidence directory beside its worktree. `ibni cleanup` sweeps stale loose Playwright dump files left in that root.

## The guard

Claude Code, Codex and Antigravity run `scripts/hooks/guard.mjs` before shell commands, and OpenCode runs the same code through a plugin. Codex runs it only once you trust it in `/hooks`. The rules in `rules/AGENTS.md` bind the agent; the guard is a backup for some of them, not a substitute. A command it lets through is not thereby allowed.

The guard also backs up everyday shell rules without rewriting commands ([decision 0021](decisions/0021-hooks-refuse-with-the-fix.md)). It skips unquoted-glob and `pipefail` refusals when the host shell already enables `nonomatch` or `pipefail`, and catches self-matching `pgrep -f` wait loops ([decision 0032](decisions/0032-trim-workflow-retire-hares-and-add-antigravity.md)).

A second hook, `post-tool.mjs`, runs the [loop breaker](glossary.md#loop-breaker). When the same shell command fails a third time with no edit in between, it tells the agent to stop retrying and re-diagnose.
