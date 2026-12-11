---
status: Accepted
date: 2026-12-10
---

# 0030. Delivery reuses the checks it already has

Supersedes the shell-read refusal in [0021](0021-hooks-refuse-with-the-fix.md).
Supersedes the separate publication receipt in [0014](0014-ibni-runs-setup-and-verify.md).

## Context

The November and December retrospective found many shell reads interrupted
without a corresponding edit. It also found repeated verification of an
unchanged tree. The separate publication receipt checked the same passing
result that `ibni publish` checked again.

## Decision

- Allow plain shell inspection. Claude Code still requires its Read tool
  before an edit, and its own instructions explain that requirement.
- Cite an exact-base green CI check where configured. After review, verify
  again only if the resulting committed tree lacks a recorded pass.
- `ibni publish` checks the verified tree and records the receipt for the
  confirmed push. Older clients may still call `ibni record-evidence`.
- Take a before-shot only when comparison helps judge the change. Keep the
  final rendered QA pass for user-facing work.

## Consequences

Agents can inspect files, finish a review and publish with fewer calls.
Publication still needs a passing result on the tree it pushes. An upstream
change to that tree still requires fresh evidence.
