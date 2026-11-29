---
description: Review a pull request in its own worktree and post the findings as one comment-only GitHub review
why: A pull request deserves an independent review before you read it, but an agent that can edit, push or approve while reviewing can do harm.
summary: >-
  Use it to have an agent review a GitHub pull request, mostly from ħares's "Ask an agent to review"
  button. You get one GitHub review that only comments: a summary and an inline comment on each
  finding's line, each with a severity, signed with the agent's name. It never edits, commits,
  pushes, approves, requests changes or merges, and the guard backs that up.
---

# Review: $ARGUMENTS

Review the pull request whose URL starts `$ARGUMENTS`, and post the findings as
one GitHub review with event `COMMENT`. Any text after a blank line in
`$ARGUMENTS` is the person's note on what to focus on.

This is a review, not a change. Never edit a file, commit, push, approve,
request changes, merge, or write to GitHub in any way except that one review,
and read only the pull request's own repository. Decision 0029 records why;
the mexxi guard refuses everything else once the session works in the review
worktree, and a refusal is final: report it rather than route around it.

## Get The Review Worktree

Run `ibni review --pr <url>` from the current directory: the review worktree
ħares started this session in, or any clone of the pull request's repository.
It prints `worktreePath`, `slug`, `number` and `headSha`: a worktree
detached at the pull request's head, with no branch. When the pull request
already has one, it is reused and moved to the current head. Run every later
command there (`cd <worktreePath> && ...`). If `ibni review` refuses (the
pull request is not open, or this clone has no remote for it), report its
message and stop.

## Read The Pull Request

Read its description, its diff against the base branch
(`git diff origin/<base>...HEAD` in the worktree, or `gh pr diff <number>`),
its checks (`gh pr checks <number>`) and its existing comments
(`gh pr view <number> --comments`). Read the code around each change in the
worktree. Do not open other repositories, issues elsewhere or search beyond this
one.

## Review

Load `implement-review` and run its independent review: invoke
`code-reviewer` in `discovery` mode on the worktree, with the branch range
`origin/<base>...HEAD` as the target. Pass its background in the invocation
itself rather than in a file, since this session writes no files: the pull
request's purpose from its description, the person's focus note, and the checks'
state. The review tool is `none`: the reviewer reads the diff itself. There
is no root-cause list, so every finding is keyed `unclassified`.

Keep the reviewer's rules for every finding: its severity (`blocker`,
`major`, `minor` or `nit`), its root-cause key, its location
(`path:line`) and its evidence. Drop nothing for being small, and invent
nothing to fill the review.

## Post One Comment Review

Post every finding at once, as one review, with `gh api` and a quoted heredoc
so no file is written:

```bash
gh api --method POST repos/<slug>/pulls/<number>/reviews --input - <<'EOF'
{
  "commit_id": "<headSha>",
  "event": "COMMENT",
  "body": "<summary: what was reviewed, the merge-danger call, the count per grade>\n\n— reviewed by <agent> via /irrevedi",
  "comments": [
    { "path": "<path>", "line": <line>, "side": "RIGHT", "body": "[major] root-cause: unclassified | evidence: <...>\n\n<impact and a bounded recommendation>" }
  ]
}
EOF
```

- `event` is always `COMMENT`. Never `APPROVE` or `REQUEST_CHANGES`,
  whatever the findings say: the merge decision stays with the person.
- An inline comment goes on a line the diff shows, on its new side. A finding
  about a line outside the diff, or about the pull request as a whole, goes in
  the body with its `path:line`.
- Sign the body with the host you run on: `— reviewed by Claude Code via
  /irrevedi`, `— reviewed by Codex via $mexxi-irrevedi` or `— reviewed by
  OpenCode via /irrevedi`.
- With no findings, post the review anyway, saying what was reviewed and that
  nothing was found.
- `gh pr review <number> --repo <slug> --comment --body-file -`, with the body in a quoted heredoc, is the
  other allowed form, for a review with no inline comments.

If the post fails (GitHub rejects a line that is not in the diff, say), move
that comment into the body and post again. Never post a second review for the
same run.

## Report

Say where the review was posted (its URL from the response), the count per
grade, and anything the guard refused. Then stop: fixes belong to
`/wettaq <pull request URL>`, which reads review comments and updates the same
pull request.
