# Working in the mexxi repository

Shared cross-project engineering, communication, and Git delivery rules live
in [`rules/AGENTS.md`](rules/AGENTS.md), which the installer links for every
configured host. Do not duplicate them here.

## Repository layout and checks

- **Hosts supported:** Claude Code (`~/.claude`), Codex (`~/.codex`), OpenCode
  (`~/.config/opencode`), and Antigravity (`~/.gemini/config`). Shared
  behavioural instructions live in `rules/`, `commands/`, `agent/`, and
  `skills/`; host-specific rendering and adapters live in `claude/`, `codex/`,
  `opencode/`, `scripts/lib/`, and `scripts/install.mjs`.
- **Install and verify:** run `npm ci` to install dependencies, and
  `npm run verify` (which runs `verifika --all`) as the full deterministic
  gate. Regenerate derived documentation with `node scripts/generate-docs.mjs`
  when sources change.
- **Host installation:** run `node scripts/install.mjs` and
  `node scripts/install.mjs --check` only from the primary checkout on `main`,
  never from an unmerged feature worktree.
- **Repository-only workflow helpers:** `/sewwi` lives in
  [`.claude/commands/sewwi.md`](.claude/commands/sewwi.md), and `ibda`,
  `docs-writing`, and `workflow-for-alex` carry `install: false` so they stay
  scoped to mexxi instead of being installed globally.

## Architecture decisions in mexxi

When you work in the mexxi repository itself, read the records in
[`docs/decisions/`](docs/decisions/) that touch your change before changing
its architecture, and follow them:

- [0001 One shared workflow, thin host adapters](docs/decisions/0001-shared-workflow-host-adapters.md)
- [0002 One user config file; host files rendered at install](docs/decisions/0002-one-config-rendered-host-files.md)
- [0003 The installer owns only what it records](docs/decisions/0003-installer-owns-what-it-records.md)
- [0004 One isolated worktree per task, run by ibni](docs/decisions/0004-isolated-worktree-per-task.md) (superseded by 0014)
- [0005 `npm run verify` is each repository's deterministic contract](docs/decisions/0005-verify-is-the-contract.md) (superseded by 0010)
- [0006 Rules stay rules; deterministic layers back them up](docs/decisions/0006-rules-stay-rules-guard-backs-up.md)
- [0007 Implementers implement, reviewers judge](docs/decisions/0007-implementers-implement-reviewers-judge.md)
- [0008 Jev triage runs in shadow, from metadata only](docs/decisions/0008-jev-shadow-metadata-only.md) (superseded by 0022)
- [0009 Docs are generated from the files they describe](docs/decisions/0009-docs-generated-from-sources.md)
- [0010 Each repository names its verify command](docs/decisions/0010-repository-names-its-verify-command.md) (superseded by 0014)
- [0011 segwi: an opt-in launcher for mexxi runs, with a web app and MCP](docs/decisions/0011-segwi.md) (superseded by 0032)
- [0012 segwi: three permissions modes, auto by default](docs/decisions/0012-segwi-permission-modes.md) (superseded by 0016)
- [0013 segwi: a browser and extra hosts for a run's checks, without loosening the sandbox](docs/decisions/0013-segwi-run-browser-and-hosts.md) (superseded by 0032)
- [0014 ibni installs dependencies and runs the verify command](docs/decisions/0014-ibni-runs-setup-and-verify.md)
- [0015 Every test names the break it catches](docs/decisions/0015-tests-name-the-break-they-catch.md)
- [0016 segwi runs are trusted like your own sessions](docs/decisions/0016-segwi-runs-trusted-like-own-sessions.md) (superseded by 0032)
- [0017 Each workspace gets a block of ports, and ibni hands it to setup and verify](docs/decisions/0017-workspace-port-blocks.md)
- [0018 Setup and verify wait for one of a few machine-wide slots](docs/decisions/0018-machine-wide-run-slots.md)
- [0019 Setup and verify run in a systemd scope where one can start](docs/decisions/0019-runs-in-a-systemd-scope.md)
- [0020 segwi serves local extensions behind its own sign-in](docs/decisions/0020-segwi-local-extensions.md) (superseded by 0032)
- [0021 Hooks refuse with the fix; they never rewrite](docs/decisions/0021-hooks-refuse-with-the-fix.md) (amended by 0032)
- [0022 Retire Jev triage and cross-family review](docs/decisions/0022-retire-jev-and-cross-family-review.md)
- [0023 Runs decide reversible choices and record them](docs/decisions/0023-decide-and-record.md)
- [0024 Review findings carry a proven severity, and fixes stay bounded](docs/decisions/0024-review-severity-and-bounded-fixes.md)
- [0025 test-design loads the first time a session edits a test](docs/decisions/0025-test-design-loads-on-first-test-edit.md) (superseded by 0032)
- [0026 A run owns its pull request until CI is green](docs/decisions/0026-run-owns-its-pr-until-ci-is-green.md)
- [0027 segwi reads GitHub, read-only, to say whether a pull request is ready](docs/decisions/0027-segwi-reads-github-for-readiness.md) (superseded by 0032)
- [0028 ħares follows herdr's sessions instead of running its own](docs/decisions/0028-hares-herdr-sessions.md) (superseded by 0032)
- [0029 An agent's review is comment-only](docs/decisions/0029-agent-review-is-comment-only.md) (superseded by 0032)
- [0030 Delivery reuses the checks it already has](docs/decisions/0030-delivery-reuses-its-checks.md)
- [0031 Each pull request carries a visual tour](docs/decisions/0031-visual-tour-on-each-pull-request.md)
- [0032 Trim unused workflow surface, retire ħares and add Antigravity](docs/decisions/0032-trim-workflow-retire-hares-and-add-antigravity.md)

To change a decision, add a new record that supersedes it and change only the
old record's status; never rewrite its reasoning.
