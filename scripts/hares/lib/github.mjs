// hares's read door to GitHub (decision 0027): for the repositories hares lists,
// with a fine-grained token the person stores in the state directory. Every
// REST request here is a GET, and the one POST is a GraphQL document that must be a
// query; nothing in this file can merge, approve, comment or change a pull request. The web app's writes live in github-write.mjs, which
// goes through the person's own gh login instead and which MCP never imports.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, statSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const API = "https://api.github.com";
const TIMEOUT_MS = 10_000;
// Enough for any pull request a person reviews by hand; more than this is "can't tell", never a guess.
const MAX_PAGES = 10;
// GitHub's fine-grained personal access tokens. A classic token (ghp_) can't be limited to some repositories.
const FINE_GRAINED = /^github_pat_[A-Za-z0-9_]{20,255}$/;

// A GitHub user or organisation name: what a fine-grained token belongs to.
// Underscores appear in Enterprise Managed User names (handle_shortcode).
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;

/**
 * Where a token is kept. A fine-grained token belongs to one owner, so each owner has its own file; the single file
 * from before per-owner tokens is the default, used for any owner without one of its own.
 */
export function githubTokenFile(stateDir, owner = null) {
  if (owner === null) return path.join(stateDir, "segwi-github-token");
  if (!OWNER.test(String(owner))) throw new GithubUnavailable(`"${owner}" is not a GitHub user or organisation name.`);
  return path.join(stateDir, "github-tokens", String(owner).toLowerCase());
}

const setCommand = (owner) => `hares github-token set${owner ? ` --owner ${owner}` : ""}`;

export class GithubUnavailable extends Error {}

/** Why `token` can't be used, or null. */
export function tokenProblem(token) {
  if (!token) return "the token is empty";
  if (token.startsWith("ghp_") || token.startsWith("gho_") || token.startsWith("ghs_") || token.startsWith("ghu_")) {
    return "it is not a fine-grained token, so it can't be limited to the listed repositories and read-only access";
  }
  if (!FINE_GRAINED.test(token)) return "it does not look like a fine-grained GitHub token (github_pat_...)";
  return null;
}

/** Stores the token, mode 0600, after checking its shape: as `owner`'s token, or as the default without one. */
export function saveGithubToken(stateDir, token, owner = null) {
  const trimmed = token.trim();
  const problem = tokenProblem(trimmed);
  if (problem) throw new Error(`hares won't store that token: ${problem}.`);
  const file = githubTokenFile(stateDir, owner);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // A file left readable by others is replaced, not rewritten in place, so its old mode can't linger.
  rmSync(file, { force: true });
  writeFileSync(file, `${trimmed}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function removeGithubToken(stateDir, owner = null) {
  rmSync(githubTokenFile(stateDir, owner), { force: true });
}

const exists = (file) => {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
};

/** Whether `owner` has a token of its own ("own"), falls back to the default ("default") or has none ("missing"). */
export function tokenSource(stateDir, owner) {
  if (exists(githubTokenFile(stateDir, owner))) return "own";
  return exists(githubTokenFile(stateDir)) ? "default" : "missing";
}

/**
 * The token for a repository's owner, read fresh on each call so a rotation needs no restart: the owner's own, else
 * the default, else a GithubUnavailable naming the command to run. Without an owner, the default. A file other users
 * could read is refused: the token is a credential.
 */
export function readGithubToken(stateDir, owner = null) {
  const own = owner === null ? null : githubTokenFile(stateDir, owner);
  const file = own && exists(own) ? own : githubTokenFile(stateDir);
  const command = setCommand(file === own ? owner : null);
  let mode;
  try {
    mode = statSync(file).mode;
  } catch {
    if (owner) {
      throw new GithubUnavailable(`No GitHub token is stored for ${owner}. Run ${setCommand(owner)} with a read-only, fine-grained token whose resource owner is ${owner}. An organisation may first need to allow fine-grained tokens, or approve this one, in its settings.`);
    }
    throw new GithubUnavailable("The GitHub data source isn't set up. Run hares github-token set with a read-only, fine-grained token for the listed repositories.");
  }
  // The messages name the file generically: they reach MCP clients, which never see a local path.
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new GithubUnavailable(`hares won't use the GitHub token: its file in hares's state directory can be read by other users. Run ${command} again.`);
  }
  let token;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch {
    throw new GithubUnavailable(`hares can't read its GitHub token file. Run ${command} again.`);
  }
  const problem = tokenProblem(token);
  if (problem) throw new GithubUnavailable(`hares won't use the stored GitHub token: ${problem}. Run ${command} again.`);
  return token;
}

/**
 * A read-only client for a configured repository, with its owner's token. When the owner has no token of its own and
 * the default is used, a refusal from GitHub says how to store one, since the default may belong to another owner.
 * `readToken` and `fetch` are injected by tests; `conditional` and `observe` are githubClient's.
 */
export async function githubClientFor(repository, { stateDir, fetch = globalThis.fetch, readToken = readGithubToken, conditional = null, observe = null }) {
  const slug = await slugForRepository(repository);
  const owner = slug.split("/")[0];
  const token = readToken(stateDir, owner);
  const deniedHint = tokenSource(stateDir, owner) === "default"
    ? `No token is stored for ${owner}, so hares used the default one, which can only read its own owner's repositories. Run ${setCommand(owner)} with a read-only, fine-grained token whose resource owner is ${owner}; an organisation may first need to allow fine-grained tokens, or approve this one`
    : null;
  return githubClient({ token, slug, fetch, deniedHint, conditional, observe });
}

const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

/** "owner/repo" from a github.com remote URL, or null. */
export function githubSlug(remoteUrl) {
  const match = GITHUB_REMOTE.exec(String(remoteUrl ?? "").trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** The checkout's origin remote as owner/repo on github.com, or a GithubUnavailable. */
export async function checkoutSlug(repoPath) {
  let url = "";
  try {
    url = (await execFileAsync("git", ["-C", repoPath, "config", "--get", "remote.origin.url"], { timeout: 5_000 })).stdout.trim();
  } catch {
    throw new GithubUnavailable("The repository's checkout has no origin remote, so hares can't tell which GitHub repository it is.");
  }
  const slug = githubSlug(url);
  if (!slug) throw new GithubUnavailable("The repository's origin remote is not on github.com, which is the only forge readiness reads.");
  return slug;
}

const PULL_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/;

/** The pull request's repository and number from its URL, or null. */
export function parsePullUrl(url) {
  const match = PULL_URL.exec(String(url ?? ""));
  return match ? { slug: `${match[1]}/${match[2]}`, number: Number(match[3]) } : null;
}

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** "owner/repo" for a configured repository: its `github` setting when it has one, else its checkout's origin. */
export async function slugForRepository(repository) {
  if (repository?.github !== undefined && repository.github !== null) {
    if (!SLUG.test(String(repository.github))) throw new GithubUnavailable(`hares.repositories: ${repository.name}'s github setting must be owner/name.`);
    return String(repository.github);
  }
  return checkoutSlug(repository.path);
}

/** GraphQL is POST-only, so "read-only" is enforced on the document: a mutation or subscription is refused before any request. */
export function assertReadOnlyQuery(document) {
  // Comments and string literals can't start an operation, so drop them before looking at keywords.
  const code = String(document ?? "").replace(/#[^\n]*/g, " ").replace(/"""[\s\S]*?"""|"(?:[^"\\\n]|\\.)*"/g, '""').trim();
  if (!/^(?:query\b|\{)/.test(code) || /\b(?:mutation|subscription)\b/.test(code)) {
    throw new Error("hares only sends read-only GraphQL queries");
  }
}

const nextLink = (header) => /<([^>]+)>;\s*rel="next"/.exec(header ?? "")?.[1] ?? null;

/**
 * Stored answers for conditional requests: each URL's ETag and Last-Modified with the body they came with. GitHub
 * answers 304 when nothing changed, and a 304 doesn't count against the rate limit. The oldest entry goes first
 * once `max` are held.
 */
export function createConditionalCache(max = 2000) {
  const entries = new Map();
  return {
    get: (key) => entries.get(key) ?? null,
    set(key, entry) {
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > max) entries.delete(entries.keys().next().value);
    },
    get size() {
      return entries.size;
    },
  };
}

const headerInt = (headers, name) => {
  const value = Number.parseInt(headers.get(name) ?? "", 10);
  return Number.isFinite(value) ? value : null;
};

/** What GitHub's rate-limit headers say: calls left in this window, when it resets, and a Retry-After if it sent one. */
export function rateFrom(headers) {
  const reset = headerInt(headers, "x-ratelimit-reset");
  const retryAfter = headerInt(headers, "retry-after");
  return {
    resource: headers.get("x-ratelimit-resource") ?? null,
    remaining: headerInt(headers, "x-ratelimit-remaining"),
    resetAt: reset === null ? null : reset * 1000,
    retryAfterMs: retryAfter === null ? null : retryAfter * 1000,
  };
}

/** A refusal because the rate limit is spent (GitHub's primary or secondary limit), or null. */
function rateLimitOf(status, rate) {
  if (status !== 403 && status !== 429) return null;
  if (rate.remaining !== 0 && rate.retryAfterMs === null) return null;
  return { resetAt: rate.resetAt, retryAfterMs: rate.retryAfterMs };
}

/**
 * A read-only GitHub client for one repository: GETs, and GraphQL queries only. `fetch` is injected by tests; hares uses the global one.
 * @param {{ token: string, slug: string, fetch?: typeof globalThis.fetch, deniedHint?: string | null,
 *   conditional?: ReturnType<typeof createConditionalCache> | null,
 *   observe?: ((event: { slug: string, path: string, ms: number, status: number, rate: ReturnType<typeof rateFrom> }) => void) | null }} options
 *   deniedHint is added to a 404 answer's message: what to do when the token can't see the repository.
 *   conditional, when given, makes every GET conditional on the answer stored for its URL, and a 304 reuses that body.
 *   observe hears of every answer GitHub gave: how long it took and what the rate-limit headers said.
 */
export function githubClient({ token, slug, fetch = globalThis.fetch, deniedHint = null, conditional = null, observe = null }) {
  const base = `${API}/repos/${slug}`;
  const report = (path, started, response) => {
    const rate = rateFrom(response.headers);
    observe?.({ slug, path, ms: Date.now() - started, status: response.status, rate });
    return rate;
  };
  const refusal = (response, path, rate, denied = "") => {
    const limited = rateLimitOf(response.status, rate);
    const error = new Error(limited ? `GitHub's rate limit is spent (it answered ${response.status} for ${path})` : `GitHub answered ${response.status} for ${path}${denied}`);
    error.status = response.status;
    if (limited) error.rateLimit = limited;
    return error;
  };
  async function request(url, accept = "application/vnd.github+json") {
    // The URL is always hares's own: the repository hares was told to read, or something under it.
    if (url !== base && !url.startsWith(`${base}/`)) throw new Error(`hares refused to read ${url} outside ${slug}`);
    // The token is part of the key, so an answer one token could read is never handed to another.
    const key = `${token.slice(-8)} ${accept} ${url}`;
    const stored = conditional?.get(key) ?? null;
    const path = url.slice(API.length).split("?")[0];
    const started = Date.now();
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: accept, Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "hares",
          ...(stored?.etag ? { "If-None-Match": stored.etag } : {}),
          ...(stored?.lastModified ? { "If-Modified-Since": stored.lastModified } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      throw new Error(`GitHub didn't answer (${error.name === "TimeoutError" ? "timed out" : "network error"})`);
    }
    const rate = report(path, started, response);
    if (response.status === 304 && stored) return { body: stored.body, next: stored.next };
    if (!response.ok) {
      // GitHub answers 404 for a repository the token can't see; 403 is a permission the token lacks, which no other token fixes.
      throw refusal(response, path, rate, deniedHint && response.status === 404 ? `. ${deniedHint}` : "");
    }
    const answer = { body: await response.json(), next: nextLink(response.headers.get("link")) };
    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");
    if (conditional && (etag || lastModified)) conditional.set(key, { etag, lastModified, ...answer });
    return answer;
  }
  const urlFor = (pathAndQuery) => `${base}/${pathAndQuery}`;
  return {
    slug,
    /** The repository itself (its default branch, say). Its own URL: GitHub answers 404 for /repos/owner/name/ with the slash. */
    async repository() {
      return (await request(base)).body;
    },
    /** One GET; `accept` asks for another media type, such as application/vnd.github.html+json for body_html. */
    async get(pathAndQuery, { accept } = {}) {
      return (await request(urlFor(pathAndQuery), accept)).body;
    },
    /** One read-only GraphQL query with the same token; resolves its `data`, and throws on transport or GraphQL errors. */
    async graphql(query, variables = {}) {
      assertReadOnlyQuery(query);
      let response;
      const started = Date.now();
      try {
        response = await fetch(`${API}/graphql`, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": "hares" },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: "error",
        });
      } catch (error) {
        throw new Error(`GitHub didn't answer (${error.name === "TimeoutError" ? "timed out" : "network error"})`);
      }
      const rate = report("/graphql", started, response);
      if (!response.ok) throw refusal(response, "/graphql", rate);
      const body = await response.json();
      if (body?.errors?.length || !body?.data) throw new Error(`GitHub's GraphQL answer had errors: ${body?.errors?.[0]?.message ?? "no data"}`);
      return body.data;
    },
    /** Every page of a list, following GitHub's next links; `key` picks the list out of an object body. */
    async getAll(pathAndQuery, key = null, { accept } = {}) {
      const items = [];
      let url = urlFor(pathAndQuery);
      for (let page = 0; url; page += 1) {
        if (page === MAX_PAGES) throw new Error(`GitHub's list for ${pathAndQuery.split("?")[0]} is longer than hares reads`);
        const { body, next } = await request(url, accept);
        const list = key ? body?.[key] : body;
        if (!Array.isArray(list)) throw new Error(`GitHub's answer for ${pathAndQuery.split("?")[0]} had no list`);
        items.push(...list);
        url = next;
      }
      return items;
    },
  };
}
