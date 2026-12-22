---
status: Accepted
date: 2026-12-22
---

# 0031. Each pull request carries a visual tour

Extends [0014](0014-ibni-runs-setup-and-verify.md) and [0026](0026-run-owns-its-pr-until-ci-is-green.md).

## Context

The description says whether to merge. It does not show how the new code works, so the only way to understand it was to read the diff. GitHub's [pull request artifacts](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts), in public preview since 15 December 2026, give a pull request a tab for Markdown and HTML pages. GitHub's own [sample pull request](https://github.com/github/pr-artifacts-getting-started/pull/1) uses it for a code tour.

The HTML viewer is strict, and most of its limits are known only from [the community discussion](https://github.com/orgs/community/discussions/214960). It runs no `<script>`, blocks links, and loads nothing from another host. People also report failures from about 4 MB. The list hides an artifact once a push moves the pull request to another commit.

## Decision

- **One HTML artifact per pull request, named "Visual tour".** The agent writes one for every github.com pull request, except where the title already explains the change. Publishing again adds a version to the same artifact.
- **The agent writes the explanation; `ibni` supplies the facts.** `ibni publish-tour` reads each code excerpt and the map of changed files from the published commit. The agent names lines and never pastes code.
- **`ibni` refuses what the viewer would break.** Scripts, links, outside resources and oversized pages fail with the fix, as do images without alt text and likely secrets.
- **The lifecycle asks for it.** `ibni mark-pr` asks for the first tour, and `ibni publish` for a fresh one when a push makes it out of date. So a session outside `/wettaq` gets one too.
- **It never blocks delivery.** The preview can change or fail, and the description still stands on its own.
- **It uses `gh api`, not the `gh-pr-artifact` extension.** `ibni` already needs `gh`, so there is nothing more to install.

## Consequences

- You can follow a change without the diff. The words in a tour are still the agent's claim; only the code and counts are proven.
- Each run spends some extra time and tokens on the page.
- GitHub opens an HTML artifact as source, so you press **Preview** once. It has no setting to change that yet.
- Only signed-in people who turned the preview on see the tab. GitLab and GitHub Enterprise Server pull requests get no tour.
- On a public repository the tour is as public as the diff.

## Alternatives considered

- **A Markdown artifact:** it needs no extra press and its links work, but it cannot lay out states side by side or mark the changed parts of a flow.
- **A longer description:** Mermaid and images already work there, but it would bury the merge call.
- **A page the agent styles from scratch:** more freedom, but each would look different and could break one of the viewer's rules unnoticed.
- **A GitHub Actions job that generates it:** it would need a model and a key in every repository, and would lack what the run already knows.
