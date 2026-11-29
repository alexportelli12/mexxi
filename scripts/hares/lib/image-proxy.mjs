// Images in pull request and issue descriptions, fetched by the server so the browser never needs GitHub's
// credentials. A user-attachment image of a private repository needs the read-only token: it goes in the
// first request to github.com only, never to the host GitHub redirects to (which gets a signed URL instead),
// and never to the browser. Only GitHub's image hosts are fetched, only raster images come back, and a
// big file is cut off rather than streamed: what the page gets is an image or a refusal.
import { HttpError } from "./errors.mjs";
import { IMAGE_HOSTS, githubImagePath } from "./html-sanitize.mjs";
import { readGithubToken } from "./github.mjs";

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;
// Where GitHub sends a user attachment after checking the token: its signed object hosts.
const REDIRECT_HOSTS = new Set([...IMAGE_HOSTS, "objects.githubusercontent.com", "github-production-user-asset-6210df.s3.amazonaws.com", "raw.githubusercontent.com"]);
// SVG can carry script, so it is never served from hares's origin.
const RASTER = /^image\/(?:png|jpeg|gif|webp|avif)$/;
// GitHub's contents API answers a file as application/vnd.github.raw, so its type comes from its first bytes.
const MAGIC = [
  ["image/png", (b) => b.length > 8 && b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG"],
  ["image/jpeg", (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/gif", (b) => b.length > 6 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6))],
  ["image/webp", (b) => b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP"],
];
const sniff = (body) => MAGIC.find(([, test]) => test(body))?.[0] ?? null;

/** The URL to fetch, when it is one of GitHub's image hosts; null otherwise. */
export function imageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !IMAGE_HOSTS.includes(url.hostname)) return null;
  if (url.hostname === "github.com" && githubImagePath(url) === null) return null;
  return url;
}

/**
 * Where to fetch a github.com image from. A committed file's page on github.com ignores API tokens, so it is read
 * through the contents API of its repository instead; an attachment is fetched where it is.
 */
function sourceFor(url) {
  const file = githubImagePath(url);
  if (file?.kind !== "repo-file") return { url, owner: null, slug: null };
  const path = file.path.split("/").map(encodeURIComponent).join("/");
  return {
    url: new URL(`https://api.github.com/repos/${file.owner}/${file.repo}/contents/${path}?ref=${encodeURIComponent(file.ref)}`),
    owner: file.owner, slug: `${file.owner}/${file.repo}`,
  };
}

/**
 * @param {{ stateDir: string, fetch?: typeof fetch, readToken?: (stateDir: string, owner?: string|null) => string,
 *   repositories?: () => Promise<string[]> }} options
 *   repositories gives the owner/name of each listed repository: a committed file is read from those only, so the
 *   proxy can't become a reader of every repository the token can see. fetch and readToken are injected by tests.
 */
export function createImageProxy({ stateDir, fetch = globalThis.fetch, readToken = readGithubToken, repositories = async () => [] }) {
  return {
    /** The image's bytes and type, or an HttpError: 400 for a URL hares won't fetch, 502 when GitHub won't give it. */
    async get(raw) {
      const asked = imageUrl(raw);
      if (!asked) throw new HttpError(400, "That is not an image hares fetches.");
      const source = sourceFor(asked);
      let url = source.url;
      if (source.slug) {
        const listed = (await repositories()).map((slug) => slug.toLowerCase());
        if (!listed.includes(source.slug.toLowerCase())) throw new HttpError(400, "hares only shows files from the repositories it lists.");
      }
      // The token goes to GitHub's own hosts only, never to the host a redirect names.
      const tokenHost = source.slug ? "api.github.com" : "github.com";
      let token = null;
      if (url.hostname === tokenHost) {
        try {
          token = readToken(stateDir, source.owner);
        } catch {
          token = null; // a public attachment or repository still loads without it
        }
      }
      for (let hop = 0; ; hop += 1) {
        let response;
        try {
          response = await fetch(url.href, {
            method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: {
              Accept: url.hostname === "api.github.com" ? "application/vnd.github.raw" : "image/*", "User-Agent": "hares",
              ...(token && url.hostname === tokenHost ? { Authorization: `Bearer ${token}` } : {}),
            },
          });
        } catch {
          throw new HttpError(502, "GitHub didn't send the image.");
        }
        if (response.status >= 300 && response.status < 400) {
          const next = response.headers.get("location");
          let target = null;
          try {
            target = next ? new URL(next, url) : null;
          } catch {
            target = null;
          }
          if (!target || hop >= MAX_REDIRECTS || target.protocol !== "https:" || !REDIRECT_HOSTS.has(target.hostname)) throw new HttpError(502, "GitHub sent the image somewhere hares doesn't fetch from.");
          url = target;
          continue;
        }
        if (!response.ok) throw new HttpError(502, `GitHub answered ${response.status} for the image.`);
        const declared = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        const raw = declared === "application/vnd.github.raw" || declared === "application/octet-stream";
        if (!raw && !RASTER.test(declared)) throw new HttpError(415, "hares only shows PNG, JPEG, GIF, WebP and AVIF images.");
        const length = Number(response.headers.get("content-length") ?? 0);
        if (length > MAX_BYTES) throw new HttpError(413, "The image is too big to show here.");
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length > MAX_BYTES) throw new HttpError(413, "The image is too big to show here.");
        // A raw file is whatever was committed: only bytes that are a raster image are served, never SVG or HTML.
        const type = raw ? sniff(body) : declared;
        if (!type) throw new HttpError(415, "hares only shows PNG, JPEG, GIF, WebP and AVIF images.");
        return { type, body };
      }
    },
  };
}
