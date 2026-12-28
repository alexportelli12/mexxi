---
status: Superseded by 0032
date: 2026-11-29
---

# 0029. An agent's review is comment-only

Extends [0006](0006-rules-stay-rules-guard-backs-up.md), [0007](0007-implementers-implement-reviewers-judge.md) and [0028](0028-hares-herdr-sessions.md).

## Context

ħares can now hand a pull request to a coding agent for review. A button on the pull request starts a session that runs `/irrevedi`, which leaves its findings on the pull request. The session building that pull request can then read them with `/wettaq <pull request URL>`.

A reviewer runs as a normal agent session with a shell. Left alone, it could fix what it finds, push to the branch, approve its own reading of the change or merge it. Each of those takes the judgement away from the person, and a review that changes the code is no longer independent of it ([0007](0007-implementers-implement-reviewers-judge.md)).

## Decision

- **The reviewer never changes anything but the review.** It never edits files, commits, pushes, approves, requests changes or merges. Its only write is one GitHub review with event `COMMENT` on that pull request, with inline comments on the lines and the agent's name in the signature.
- **The guard backs it up.** The command's rules bind the reviewer, as [0006](0006-rules-stay-rules-guard-backs-up.md) says; the guard is the deterministic layer behind them. A session that works in a review worktree is in review mode, latched for the rest of the session. The guard then allows reads and the `COMMENT` review only. It refuses an approval, a change request, any other GitHub write, every Git write and every file edit tool, and each refusal names the review to post instead ([0021](0021-hooks-refuse-with-the-fix.md)). The hosts run the guard before their edit tools for this; outside review mode an edit passes untouched. ħares also starts Claude Code without its edit tools.
- **It reads only the pull request's own repository.** The command says so, and in review mode the guard backs it up by refusing `gh` calls that name another repository, `gh api` routes outside `repos/<owner>/<repo>/`, `gh api graphql` and searches. A plain shell read of another folder, such as `git -C` or `cat`, is not caught.
- **The review worktree comes from `ibni review`, not a branch.** It is a worktree under `paths.worktreeRoot`, detached at the pull request's head. Its metadata records the pull request and no session, so no lifecycle command can take it. `ibni cleanup` removes it once the pull request has merged or closed.
- **Starting a review is a web-app action, and it is audited.** MCP cannot start one, and ħares's generic "start a command" path refuses `irrevedi`.
- **Antigravity is shown as unavailable.** `agy` 1.5.13 has `--print` and `-i` modes, so it can run headless. But it is not a mexxi host: it has no mexxi commands and no guard hook, so no rules would bind it and nothing would back them up. Claude Code, Codex and OpenCode are offered when installed.

## Consequences

- The person decides what happens with the findings. "Address review" in ħares starts `/wettaq` on the same pull request.
- A reviewer that finds a one-line fix still only describes it.
- The guard runs before every edit in every session. Outside review mode it reads a few files to find out, and starts no process.
- **Known gap:** the guard reads shell commands, not what they write. A redirect, `sed -i` or a script can still change a file in the review worktree. The reviewer's instructions forbid it, and the worktree is never pushed, so such a change cannot reach the pull request.

## Alternatives considered

- **Let the reviewer run on a branch of its own:** a branch is something to commit to and push, which is exactly what the reviewer must never do.
- **Trust the command's instructions alone:** a reviewer that disagrees with a finding's fix is the one most tempted to make it. Rules stay rules, and the guard backs them up ([0006](0006-rules-stay-rules-guard-backs-up.md)).
- **Offer Antigravity anyway:** the one rule that makes an agent's review safe could not be enforced.
