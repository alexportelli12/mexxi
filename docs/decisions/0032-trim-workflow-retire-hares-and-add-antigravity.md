---
status: Accepted
date: 2026-12-28
---

# 0032. Trim unused workflow surface, retire ħares and add Antigravity

Supersedes [0011](0011-segwi.md), [0013](0013-segwi-run-browser-and-hosts.md), [0016](0016-segwi-runs-trusted-like-own-sessions.md), [0020](0020-segwi-local-extensions.md), [0025](0025-test-design-loads-on-first-test-edit.md), [0027](0027-segwi-reads-github-for-readiness.md), [0028](0028-hares-herdr-sessions.md) and [0029](0029-agent-review-is-comment-only.md). Amends [0021](0021-hooks-refuse-with-the-fix.md). Extends [0001](0001-shared-workflow-host-adapters.md), [0002](0002-one-config-rendered-host-files.md) and [0003](0003-installer-owns-what-it-records.md).

## Context

An audit of over 208,000 tool calls across Claude Code, Codex and OpenCode on two machines (`atlas` and `titan`) showed where mexxi helped and where it got in the way:

- **False-positive guard refusals:** Once `~/.zshrc` enabled `setopt no_nomatch no_equals pipefail`, the guard still refused over 900 safe commands. Many were unquoted globs or piped inspection commands such as `verifika --help | head` and `vfk logs --failed | tail`.
- **Unprotected wait hangs:** Agents ran 102 `while` and `until` loops with plain `pgrep -f` (4.2 hours total, 12 hitting the 900-second timeout). Each loop matched its own shell command line.
- **Redundant hooks:** The `test-design` post-tool nudge fired in 88 sessions, yet the skill was already loaded in 71 of them (81%). Running the guard on every edit tool existed only for `/irrevedi`'s review mode.
- **Unused surface:** `/irrevedi`, `/ittestja`, `/fassal`, the four legacy English aliases, `ibni record-evidence`, `ibni stats`, `ibni review` and the `ui-designer` agent saw almost no active use. Neither did `skill-creator`, `ux-principles`, `repo-context` or `playwright-tests`. Meanwhile 386 `ibni --help` calls showed the CLI flags were hard to recall.
- **Cold caches and serial checks:** `ibni` warmed `.next/cache` but not `.angular/cache` or `node_modules/.vite`. Mexxi's own verify suite ran serially at 1.2 average cores.
- **Global context leakage:** Linking mexxi's repository `AGENTS.md` globally injected 23 internal decision links into every repository and loaded the same rules twice inside mexxi. Mexxi-only skills (`docs-writing`, `workflow-for-alex`, `ibda`) also loaded in every repository.
- **Superseded cockpit:** T3 Code replaced ħares and the Claude Code `run-pane` mod for driving sessions, approvals and pull request watches. Antigravity also joined Claude Code, Codex and OpenCode as an active host.

## Decision

- **Add Antigravity as a fourth host alongside Claude Code, Codex and OpenCode.** The OpenCode adapter stays intact. The installer renders Antigravity skills for commands and `code-reviewer`, links global rules (`~/.gemini/config/AGENTS.md`) and skills (`~/.gemini/config/skills/`), merges `"mexxi-guard"` into `~/.gemini/config/hooks.json` using Antigravity's `camelCase` `stdout` JSON contract, and checks Playwright MCP in `~/.gemini/config/mcp_config.json`.
- **Retire ħares, `claude/mods/run-pane`, `/irrevedi` and review mode.** Remove `scripts/hares/`, `claude/mods/`, `ibni review`, `scripts/hooks/review-mode.mjs` and `scripts/hooks/test-design-nudge.mjs`. Retired config keys (`hares`, `segwi`, `mods`, `claude.contextNudgePercent`, `models.*.uiDesigner`) still load through `withoutRetiredKeys()`, and the installer asks you to delete them.
- **Trim commands, skills, agents and `ibni`.** Keep `/wettaq` and `/lesti` as global commands, move `/sewwi` to `.claude/commands/`, and keep `scripts/retro/retro.mjs` as a CLI script. Keep `code-reviewer` as the sole shared agent, merge `frontend-design` into `ui-designer` with an explicit visual-craft bar, and drop unused skills. Mark mexxi-only skills (`ibda`, `docs-writing`, `workflow-for-alex`) as `install: false` so they stay out of global skill catalogues. Split cross-project rules (`rules/AGENTS.md`) from mexxi's own `AGENTS.md`.
- **Make `ibni` lower-friction and faster.** Remove `record-evidence`, `stats` and `review`, and infer `--session` from `cwd` inside an owned worktree or evidence directory. Warm `.angular/cache` and `node_modules/.vite`, check `.env.example` parity in `prepare`, auto-compress oversized tour images with `ffmpeg` when available, and sweep stale loose Playwright dump files in `cleanup`.
- **Make guard help refusals shell-aware and guard `pgrep -f` loops.** Skip unquoted-glob and `pipefail` refusals when the host shell enables `nonomatch` or `pipefail`, and exclude `--help`, `vfk logs` and `vfk plan` from check detection. Recognise isolated non-default-branch task worktrees under `worktreeRoot` or `~/.t3/`, and add a help refusal for self-matching `pgrep -f` wait loops.

## Consequences

- Agents pay far less global instruction and skill catalogue overhead across repositories, and avoid hundreds of false-positive guard refusals.
- `PreToolUse` hooks no longer spawn Node before file edits, and mexxi's own verify suite runs checks concurrently.
- Users migrating from ħares or `run-pane` keep a clean upgrade path: `node scripts/install.mjs` removes old links and reports retired keys without failing.
- Antigravity sessions get the same shared rules, skills, command workflows and guard backup as Claude Code, Codex and OpenCode.

## Alternatives considered

- **Drop OpenCode at the same time:** rejected; the OpenCode adapter stays supported alongside Claude Code, Codex and Antigravity.
- **Keep `test-design-nudge` gated on transcript inspection:** rejected; reading transcripts on every edit hook adds overhead when agents already load `test-design` proactively in over 80% of sessions.
