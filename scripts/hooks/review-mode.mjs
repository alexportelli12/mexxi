// Review mode (decision 0029): a session that works in a review worktree,
// which ibni review makes at a pull request's head, may only read and post one
// COMMENT review on that pull request. guard-rules.mjs calls in here after the
// red lines; this file only knows what review mode allows.
//
// A session enters review mode when a tool call runs in, cds into or edits a
// file inside a review worktree, and stays in it for the rest of the session:
// the mode is latched per session id under ~/.local/share/mexxi/state/review-mode/,
// so working from another directory afterwards does not lift it.
//
// Known gap, as for the rest of the guard: a write through the shell itself
// (a redirect, sed -i, tee, a script) is not seen. The reviewer runs without
// edit tools and its instructions forbid edits; the guard backs that up.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LEGACY_METADATA_FILE, METADATA_FILE } from "../ibni/lib/metadata.mjs";
import { pruneStale, sessionFile, sessionStateDirectory } from "./session-state.mjs";
import { editedFiles } from "./test-design-nudge.mjs";

// The tools that write files, per host: Claude Code's, Codex's apply_patch
// and OpenCode's, which its plugin passes on under their own names.
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "edit", "write", "patch", "multiedit"]);

function canonical(value) {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// The review worktree holding directory (or file), from the files alone: the
// nearest .git above it must be a linked worktree's pointer file whose Git
// directory holds ibni's review metadata for exactly that worktree. No Git
// process starts, since this runs before every edit in every session.
export function reviewWorktreeAt(start) {
  for (let directory = path.resolve(start); ; directory = path.dirname(directory)) {
    let pointer = null;
    try {
      pointer = readFileSync(path.join(directory, ".git"), "utf8");
    } catch (error) {
      // A .git directory is a primary checkout, never a review worktree.
      if (error.code === "EISDIR") return null;
    }
    if (pointer !== null) {
      const gitDirectory = pointer.match(/^gitdir: (.+)$/m)?.[1]?.trim();
      if (!gitDirectory) return null;
      const absolute = path.resolve(directory, gitDirectory);
      const metadata = readJson(path.join(absolute, METADATA_FILE)) ?? readJson(path.join(absolute, LEGACY_METADATA_FILE));
      const review = metadata?.review;
      if (metadata?.version !== 1 || !review || typeof review.slug !== "string" || !Number.isInteger(review.number)) return null;
      if (!metadata.worktreePath || canonical(metadata.worktreePath) !== canonical(directory)) return null;
      return { worktreePath: metadata.worktreePath, slug: review.slug, number: review.number, prUrl: review.prUrl, headSha: review.headSha };
    }
    if (path.dirname(directory) === directory) return null;
  }
}

const latchDirectory = (home) => sessionStateDirectory("review-mode", home);

// The review this session is latched to, or the first review worktree among
// places (directories or files), which then latches the session. The first
// latch holds: a session never moves on to another pull request.
export function reviewFor({ sessionId, places, home }) {
  const directory = latchDirectory(home);
  const file = sessionId ? sessionFile(directory, sessionId) : null;
  const latched = file ? readJson(file) : null;
  if (latched?.slug && Number.isInteger(latched.number)) return latched;
  for (const place of places) {
    const review = reviewWorktreeAt(place);
    if (!review) continue;
    if (file) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(file, JSON.stringify(review), { mode: 0o600 });
      pruneStale(directory).catch(() => {});
    }
    return review;
  }
  return null;
}

// The files an edit tool call writes, resolved against cwd.
export function editPlaces(toolInput, cwd) {
  return editedFiles(toolInput).map((file) => path.resolve(cwd, file));
}

const where = (review) => `in review mode for ${review.slug}#${review.number}`;

// The fix every refusal names: the one write a review makes.
export function commentReview(review) {
  return `the only write a review makes is one COMMENT review on that pull request: gh pr review ${review.number} --repo ${review.slug} --comment --body-file - with a quoted heredoc, or, with inline comments, gh api --method POST repos/${review.slug}/pulls/${review.number}/reviews --input - with a quoted heredoc holding {"event": "COMMENT", "body": ..., "comments": [...]}`;
}

export function reviewEditReason(review) {
  return `${where(review)}, files are never edited: a review changes no code. Put each finding in the review instead; ${commentReview(review)}`;
}

// Git subcommands that only read. Anything else writes to the repository
// (commit, push, merge, rebase, reset, checkout, fetch, tag, ...).
const GIT_READS = new Set([
  "log", "show", "diff", "status", "blame", "annotate", "rev-parse", "rev-list", "ls-files", "ls-tree", "cat-file",
  "grep", "describe", "shortlog", "merge-base", "name-rev", "for-each-ref", "show-ref", "show-branch", "range-diff",
  "diff-tree", "diff-files", "diff-index", "whatchanged", "version", "help", "var", "check-ignore", "count-objects",
]);
const GIT_GLOBAL_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

function gitReason(argv) {
  let index = 1;
  while (index < argv.length && argv[index].startsWith("-")) index += GIT_GLOBAL_VALUES.has(argv[index]) ? 2 : 1;
  const [subcommand, ...args] = argv.slice(index);
  if (!subcommand || GIT_READS.has(subcommand)) return null;
  const positional = args.filter((arg) => !arg.startsWith("-"));
  if (subcommand === "branch" && (args.some((arg) => ["--list", "-l", "--show-current"].includes(arg)) || !positional.length) &&
      !args.some((arg) => /^-(?:[dDmMcC]|-delete|-move|-copy|-force|-set-upstream-to|-unset-upstream|-edit-description)/.test(arg) || arg === "-f" || arg === "-u")) return null;
  if (subcommand === "config" && args.some((arg) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg))) return null;
  if (subcommand === "stash" && ["list", "show"].includes(args[0])) return null;
  if (subcommand === "remote" && (!args.length || ["-v", "--verbose", "show", "get-url"].includes(args[0]))) return null;
  if (subcommand === "worktree" && args[0] === "list") return null;
  return `git ${subcommand} writes to the repository, and a review only reads the code`;
}

// A GitHub repository named in a gh argument, as owner/repo, or null.
function repositoryIn(value) {
  const url = value.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
  if (url) return `${url[1]}/${url[2].replace(/\.git$/i, "")}`;
  return null;
}

const sameRepository = (a, b) => a.toLowerCase() === b.toLowerCase();

// gh's options that take a value, for finding its words and a review's target.
const GH_VALUES = new Set(["-R", "--repo", "--hostname", "-b", "--body", "-F", "--body-file", "-X", "--method", "-H", "--header",
  "-f", "--raw-field", "--field", "--input", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview", "-L", "--limit",
  "-s", "--state", "-A", "--author", "-l", "--label", "-B", "--base", "--head", "-S", "--search", "--json"]);
// The options gh pr review may carry in review mode, all of which take a value.
const REVIEW_VALUE_OPTIONS = new Set(["-b", "--body", "-F", "--body-file", "-R", "--repo"]);
const GH_READS = { pr: ["view", "diff", "checks", "list", "status"], issue: ["view", "list", "status"], run: ["view", "list"], repo: ["view"], workflow: ["view", "list"], release: ["view", "list"] };

function ghWords(argv) {
  const words = [];
  const values = {};
  // Short options run together (-iXDELETE is -i -X DELETE to gh): the guard reads them only one at a time.
  const clusters = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    let [option, inline] = arg.split(/=(.*)/s);
    // gh also takes a short option with its value attached: -XPOST, -fevent=APPROVE.
    const attached = /^-([A-Za-z])(.+)$/s.exec(arg);
    if (attached && GH_VALUES.has(`-${attached[1]}`)) [option, inline] = [`-${attached[1]}`, attached[2].replace(/^=/, "")];
    else if (/^-[A-Za-z]{2,}/.test(arg)) clusters.push(arg);
    if (arg.startsWith("-") && GH_VALUES.has(option)) {
      const value = inline ?? argv[index + 1];
      (values[option] ??= []).push(value);
      if (inline === undefined) index += 1;
    } else if (!arg.startsWith("-")) words.push(arg);
  }
  return { words, values, clusters };
}

// The review's event from the fields or the JSON body a gh api call sends, or
// undefined when it names none, or null when the body cannot be read.
function apiEvent(values, simple, directory) {
  const fields = [...(values["-f"] ?? []), ...(values["--raw-field"] ?? []), ...(values["-F"] ?? []), ...(values["--field"] ?? [])];
  const field = fields.map((value) => value?.match(/^event=(.*)$/s)?.[1]).find((value) => value !== undefined);
  const input = values["--input"]?.at(-1);
  if (input === undefined) return field;
  let text;
  if (input === "-") {
    if (simple.stdin === undefined || simple.stdinExpanded) return null;
    text = simple.stdin;
  } else {
    try {
      text = readFileSync(path.resolve(directory, input), "utf8");
    } catch {
      return null;
    }
  }
  try {
    const event = JSON.parse(text)?.event;
    return typeof event === "string" ? event : undefined;
  } catch {
    return null;
  }
}

function ghApiReason(argv, review, simple, directory) {
  const { words, values, clusters } = ghWords(argv);
  if (clusters.length) return `gh api ${clusters[0]} runs short options together, which hides a method or a field from the check; write each option on its own`;
  const endpoint = words[1];
  if (!endpoint) return "gh api with no endpoint";
  if (endpoint === "graphql") return `gh api graphql can write or read any repository, so a review uses gh pr view, gh pr diff or REST reads under repos/${review.slug}/`;
  const route = endpoint.replace(/^https:\/\/api\.github\.com\//i, "").replace(/^\/+/, "").split("?")[0];
  const named = route.match(/^repos\/([^/]+)\/([^/]+)/);
  if (named && (named[1] === "{owner}" || named[2] === "{repo}")) {
    return `gh api ${endpoint} lets gh fill the repository from the current directory; name it: ${route.replace(/^repos\/[^/]+\/[^/]+/, `repos/${review.slug}`)}`;
  }
  if (named && !sameRepository(`${named[1]}/${named[2]}`, review.slug)) return `gh api ${endpoint} reaches ${named[1]}/${named[2]}, and a review reads only ${review.slug}`;
  // Routes outside repos/<slug>/ (search, repositories/<id>, user, orgs) reach beyond the pull request's repository.
  if (!named) return `gh api ${endpoint} reaches beyond ${review.slug}, and a review reads only under repos/${review.slug}/`;
  const explicit = (values["-X"] ?? values["--method"])?.at(-1)?.toUpperCase();
  const sends = ["-f", "--raw-field", "-F", "--field", "--input"].some((option) => values[option]);
  const method = explicit ?? (sends ? "POST" : "GET");
  if (method === "GET" || method === "HEAD") return null;
  const reviews = new RegExp(`^repos/${review.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/pulls/${review.number}/reviews/?$`, "i");
  if (method !== "POST" || !reviews.test(route)) return `gh api ${method} ${endpoint} writes to GitHub`;
  const event = apiEvent(values, simple, directory);
  if (event === null) return "the review's body could not be read (a file that does not exist yet, an expanding heredoc or JSON that does not parse), so its event cannot be checked";
  if (event !== "COMMENT") return `a review with event ${event ?? "unset (a pending review)"} is not a COMMENT review`;
  return null;
}

function ghReason(argv, review, simple, directory) {
  const { words, values } = ghWords(argv);
  for (const repo of [...(values["-R"] ?? []), ...(values["--repo"] ?? [])]) {
    const slug = repo?.replace(/^(?:https?:\/\/)?github\.com\//i, "");
    if (slug && !sameRepository(slug, review.slug)) return `gh --repo ${repo} reaches another repository, and a review reads only ${review.slug}`;
  }
  for (const word of words) {
    const repo = repositoryIn(word);
    if (repo && !sameRepository(repo, review.slug)) return `gh ${words.slice(0, 2).join(" ")} reaches ${repo}, and a review reads only ${review.slug}`;
  }
  const [group, action] = words;
  if (group === "api") return ghApiReason(argv, review, simple, directory);
  if (group === "pr" && action === "review") {
    // Only the options a comment review needs, in any spelling gh takes; anything else (--approve=true, -ca) is refused.
    let comment = false;
    for (let index = argv.indexOf("review") + 1; index < argv.length; index += 1) {
      const arg = argv[index];
      if (!arg.startsWith("-")) continue;
      const [option, inline] = arg.split(/=(.*)/s);
      if (option === "--comment" || option === "-c") {
        if (inline !== undefined && inline !== "true") return "gh pr review --comment=false is not a COMMENT review";
        comment = true;
      } else if (REVIEW_VALUE_OPTIONS.has(option)) {
        if (inline === undefined) index += 1;
      } else if (!(/^-[A-Za-z]./s.test(arg) && REVIEW_VALUE_OPTIONS.has(arg.slice(0, 2)))) {
        // Not --comment, and not -b, -F or -R with the value attached: an approval, a request for changes, or an
        // option a comment review has no need for, in whatever spelling (--approve=true, -a, -ca).
        return /^-(?:-approve|-request-changes|[A-Za-z]*[ar])/.test(option)
          ? "gh pr review --approve or --request-changes judges the pull request, which stays with the human"
          : `gh pr review ${option} is not an option a COMMENT review needs`;
      }
    }
    if (!comment) return "gh pr review without --comment is not a COMMENT review";
    const target = words[2];
    const number = target?.match(/^(?:https?:\/\/[^\s]+\/pull\/)?#?(\d+)\/?$/)?.[1];
    if (number !== String(review.number)) return `gh pr review ${target ?? "(no pull request named)"} is not ${review.slug}#${review.number}`;
    return null;
  }
  if (GH_READS[group]?.includes(action)) return null;
  return `gh ${words.slice(0, 2).join(" ") || argv.slice(1).join(" ")} is not a read, and not the COMMENT review`;
}

const CURL_BODIES = /^(?:--data(?:-raw|-binary|-ascii|-urlencode)?|--json|--form(?:-string)?|--upload-file|-T)$/;

function httpReason(argv) {
  const [name, ...args] = argv;
  if (name === "curl") {
    const method = args.reduce((found, arg, index) => (["-X", "--request"].includes(arg) ? args[index + 1] : arg.match(/^-X(.+)$/)?.[1] ?? found), "GET");
    const body = args.some((arg) => CURL_BODIES.test(arg.split("=")[0]) || /^-[A-Za-z]*[dFT]/.test(arg));
    if (body || !["GET", "HEAD"].includes(method.toUpperCase())) return "curl sending a request body or a write method";
  }
  if (name === "wget" && args.some((arg) => /^--(?:post-data|post-file|body-data|body-file|method)/.test(arg))) return "wget sending a request body or a write method";
  return null;
}

// What review mode refuses in one simple command, or null. directory is where
// the command runs, for a gh api --input file.
export function reviewCommandReason(simple, review, directory) {
  const { argv } = simple;
  if (simple.nameExpanded) return "a command name built by an expansion could be git or gh; write the command name out";
  const reason = argv[0] === "git" ? gitReason(argv)
    : argv[0] === "gh" ? ghReason(argv, review, simple, directory)
      : argv[0] === "glab" ? "glab reaches GitLab, and a review posts only on its GitHub pull request"
        : httpReason(argv);
  return reason ? `${where(review)}, ${reason}; ${commentReview(review)}` : null;
}
