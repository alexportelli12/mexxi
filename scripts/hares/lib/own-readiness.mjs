// Readiness for a pull request no session made: there is no run, review pass or
// approval to wait for, so GitHub's own facts decide. It is ready when every
// check is green, it merges cleanly, it is open and not a draft, and nobody's
// latest review asks for changes. The board (github-board.mjs) and a pull
// request's detail (readiness.mjs) both read it from here, so the list and the
// detail page can't disagree. Fail-closed: a fact that is unknown fails its rule.

const short = (sha) => String(sha ?? "").slice(0, 7);
const list = (names, max = 5) => (names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", "));

/**
 * Who asks for changes now: each reviewer's latest review that is a verdict (approved, changes requested or
 * dismissed), so an approval after a change request clears it. A comment-only review is no verdict. Null when
 * the reviews couldn't be read.
 * @param {Array<{ user?: { login?: string } | null, state?: string, id?: number }> | null} reviews
 */
export function changesRequestedBy(reviews) {
  if (!Array.isArray(reviews)) return null;
  const verdicts = new Map();
  for (const review of [...reviews].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
    const login = review.user?.login ?? review.author?.login;
    if (!login || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    verdicts.set(login, review.state);
  }
  return [...verdicts].filter(([, state]) => state === "CHANGES_REQUESTED").map(([login]) => login);
}

/**
 * @param {{ unknown?: string, state?: string, merged?: boolean, draft?: boolean, mergeable?: boolean | null, headSha?: string | null,
 *   checks: { state: string, failing?: string[], pending?: string[], count?: number } | null,
 *   changesRequested: string[] | null }} facts
 *   checks is summarizeChecks's answer (state passing, failing, pending or none), or null when it couldn't be read.
 *   unknown is why the pull request itself couldn't be read: then every rule fails with it.
 * @returns {{ ready: boolean, checks: { name: string, pass: boolean, detail: string }[], headSha: string | null, canAccept: false }}
 */
export function ownReadiness(facts) {
  if (facts.unknown) {
    const detail = `Can't tell: ${facts.unknown}`;
    return { ready: false, checks: ["checks-green", "no-merge-conflicts", "not-draft", "no-changes-requested"].map((name) => ({ name, pass: false, detail })), headSha: null, canAccept: false };
  }
  const sha = short(facts.headSha);
  const on = sha ? ` on ${sha}` : "";
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });
  const ci = facts.checks;
  if (!ci || ci.state === "unknown") add("checks-green", false, "Can't tell: GitHub didn't return the checks.");
  else if (ci.state === "passing") add("checks-green", true, `Every check is green${on}.`);
  else if (ci.state === "failing") add("checks-green", false, `Not green${on}: ${list(ci.failing ?? [])}.`);
  else if (ci.state === "pending") add("checks-green", false, `Still running${on}: ${list(ci.pending ?? [])}.`);
  else add("checks-green", false, `No check has reported${on}, so nothing shows it is green.`);

  if (facts.mergeable === true) add("no-merge-conflicts", true, "It merges without conflicts.");
  else if (facts.mergeable === false) add("no-merge-conflicts", false, "It conflicts with its base branch.");
  else add("no-merge-conflicts", false, "Can't tell: GitHub hasn't worked out yet whether it merges cleanly.");

  if (facts.merged) add("not-draft", false, "It is already merged.");
  else if (facts.state && facts.state !== "open") add("not-draft", false, "It is closed.");
  else if (facts.draft) add("not-draft", false, "It is a draft.");
  else add("not-draft", true, "It is open and not a draft.");

  const asking = facts.changesRequested;
  if (asking === null || asking === undefined) add("no-changes-requested", false, "Can't tell: GitHub didn't return the reviews.");
  else if (asking.length) add("no-changes-requested", false, `${list(asking)} asked for changes.`);
  else add("no-changes-requested", true, "Nobody has asked for changes.");

  return { ready: checks.every((check) => check.pass), checks, headSha: facts.headSha ?? null, canAccept: false };
}
