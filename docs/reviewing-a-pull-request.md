---
sources:
  - skills/commit-pr-writing/SKILL.md
  - skills/implement-review/SKILL.md
  - skills/test-design/SKILL.md
  - commands/wettaq.md
  - scripts/ibni/lib/tour.mjs
  - scripts/ibni/lib/tour-map.mjs
reviewed: 2026-12-23
---

# Reviewing a mexxi pull request

Checking an agent's work is now the slow part, not writing it. So a pull request from [`/wettaq`](../commands/wettaq.md), the command that builds a change, is written to be reviewed in about a minute. Its first screen tells you whether to merge and what only you can decide. The rest is there when you want to dig in.

You still own the merge. mexxi never merges for you.

## The first screen

The top of the description runs to about 120 words. For most pull requests it is all you need to read.

| Part | What it tells you |
| --- | --- |
| **Lead** | One or two sentences: what changed for the user, and why. |
| **Merge call** | Safe to merge, safe once you take one action, or needs your decision. Whether it is easy or hard to undo, and how. Whether merging deploys it. |
| **Your part** | The decisions only you can make, and the one check worth doing yourself: where to go, what to do, what you should see. |
| **Evidence** | One line listing the [gates](glossary.md#gate) that ran, such as `verify ✓ · rendered QA ✓ · review ✓`, and what did not run. The run waits for CI to pass before it hands the pull request over. |
| **Visual tour** | On GitHub, a link to a page that shows [how the change works](#the-visual-tour). |
| **Before and after** | For a UI change, one pair of screenshots, just below the evidence. |

### Merge call

The [merge call](glossary.md#merge-call) sums up the run and its review. It reads one of three ways:

- **Safe to merge**: the gates passed and nothing needs you.
- **Safe once you …**: merge after the one action it names, such as setting an environment variable.
- **Needs your decision**: a product or one-way call only you can make. Your part says what it is.

"(self-assessed)" after the call means no independent review ran, so the call is the building agent's own. The undo line tells you whether a revert is enough, or whether data, users or other systems would notice.

### Your part

These are product calls the agent could not settle from the code, and the one check that best shows the change works. A check reads like "settings page · open it on a phone · the sync time sits under the title". When it says "Nothing; safe to merge as it is", the agent found nothing that needs you.

### Evidence

Each mark is a gate:

- **verify**: your repository's own checks, `npm run verify` by default, passed on the final code. See [verify](glossary.md#verify).
- **rendered QA**: the agent opened the running app in a real browser and checked it. See [rendered QA](glossary.md#rendered-qa).
- **review**: a separate reviewer agent, which cannot edit code, judged the change.

The line also names what did not run and why, such as no browser check for a change with no UI.

## The visual tour

The first screen helps you decide; the tour helps you understand. It is one page on the pull request's **Artifacts** tab, with a map of the parts involved and the numbered steps between them. Follow the numbers to see how data moves. Select a part or a step, and the map lights up only what it touches and explains it. Code stays folded until you ask for it. A change its title already explains, such as a typo, has no tour.

Pull request artifacts are a GitHub preview, so turn them on once: open your profile menu, choose **Feature preview**, then enable **Pull Request Artifacts**. GitHub opens a tour as source code, so press **Preview** to see the page.

`ibni` reads the code, the line counts and the New or Changed labels from the commit the page names, so those are exact. The explanations around them are the agent's own words. Links don't work inside the page, because GitHub blocks them. After a new push, the agent publishes a fresh version.

## Below the first screen

- **What changed**, grouped by behaviour rather than by file.
- **Decisions and assumptions**: what the agent decided without asking you. Each is worded so you can reverse it cheaply, usually with one follow-up request.
- **After merge**: steps that must run once you merge, such as regenerating data. You don't run them: `/wettaq` with the pull request's link, in a new session, does.
- **Left for later**: what the run chose not to do, one line each. That covers a flow it could not reach, a test it could not write, a small review finding outside the lines it changed, and a browser check worth automating. Ask for any of them with a follow-up request.
- **Details**, collapsed: everything else, such as where the evidence files are. When a review kept asking to rewrite the same lines, both versions are here for you to choose. It lists each new test with the bug it catches and how the agent saw it fail, and what was deliberately left untested.

## A one-minute review

1. Read the merge call and Your part. Make the decisions they ask for.
2. Check any screenshots against what you asked for. Compare the old and new states where the pull request shows both.
3. Check that the tests catch the bugs you care about, and read what did not run and what was left untested.
4. Scan the decisions and assumptions for any you disagree with.
5. Do the one check under Your part, if there is one.

If everything matches, merge it.

## What stays your job

- **Product judgement.** Whether the behaviour is what your users need.
- **Whether the request was the right one.** The agent builds what you asked for; it does not question the goal.
- **Anything one-way.** Deleting or migrating data, security and privacy choices, and breaking a public API or schema cannot be undone by another pull request. The agent stops and asks about these, but the call is yours.
- **The merge itself.**

## When to stop and read the code

Read the diff, or ask someone who knows that area, when:

- the merge call says the change is hard to undo, or that merging deploys it;
- it touches sign-in, permissions, secrets, payments or personal data;
- evidence is missing, or a gate did not run and nothing says why;
- the screenshots do not match what you asked for; or
- an assumption surprises you and you cannot tell what else it affects.

## Asking for changes

Ask with `/wettaq` and the pull request's link in a new session, for example `/wettaq follow up on <pull request URL>: keep the old label as a tooltip`. It picks up the same [worktree](glossary.md#worktree), reads your review comments and the checks, runs the same gates and updates the same pull request. Once you merge, the same command runs any steps listed under **After merge**. For a second look without code changes, [`/ittestja`](../commands/ittestja.md), the command that tests a UI by hand in a browser, returns a findings report. [Commands](../commands/index.md) lists the rest, with the problem each one solves.
