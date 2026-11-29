// Images in pull request and issue descriptions, fetched by the server so the browser never needs GitHub's
// credentials. A user-attachment image of a private repository needs the read-only token: it goes in the
// first request to github.com only, never to the host GitHub redirects to (which gets a signed URL instead),
// and never to the browser. Only GitHub's image hosts are fetched, only raster images come back, and a
// big file is cut off rather than streamed: what the page gets is an image or a refusal.
import { HttpError } from "./errors.mjs";
import { IMAGE_HOSTS } from "./html-sanitize.mjs";
import { readGithubToken } from "./github.mjs";

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 15_000;
// Where GitHub sends a user attachment after checking the token: its signed object hosts.
const REDIRECT_HOSTS = new Set([...IMAGE_HOSTS, "objects.githubusercontent.com", "github-production-user-asset-6210df.s3.amazonaws.com"]);
// SVG can carry script, so it is never served from hares's origin.
const RASTER = /^image\/(?:png|jpeg|gif|webp|avif)$/;

/** The URL to fetch, when it is one of GitHub's image hosts; null otherwise. */
export function imageUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ""));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || !IMAGE_HOSTS.includes(url.hostname)) return null;
  if (url.hostname === "github.com" && !url.pathname.startsWith("/user-attachments/")) return null;
  return url;
}

/**
 * @param {{ stateDir: string, fetch?: typeof fetch, readToken?: (stateDir: string) => string }} options
 *   fetch and readToken are injected by tests.
 */
export function createImageProxy({ stateDir, fetch = globalThis.fetch, readToken = readGithubToken }) {
  return {
    /** The image's bytes and type, or an HttpError: 400 for a URL hares won't fetch, 502 when GitHub won't give it. */
    async get(raw) {
      let url = imageUrl(raw);
      if (!url) throw new HttpError(400, "That is not an image hares fetches.");
      let token = null;
      if (url.hostname === "github.com") {
        try {
          token = readToken(stateDir);
        } catch {
          token = null; // a public attachment still loads without it
        }
      }
      for (let hop = 0; ; hop += 1) {
        let response;
        try {
          response = await fetch(url.href, {
            method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { Accept: "image/*", "User-Agent": "hares", ...(token && url.hostname === "github.com" ? { Authorization: `Bearer ${token}` } : {}) },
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
        const type = String(response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        if (!RASTER.test(type)) throw new HttpError(415, "hares only shows PNG, JPEG, GIF, WebP and AVIF images.");
        const length = Number(response.headers.get("content-length") ?? 0);
        if (length > MAX_BYTES) throw new HttpError(413, "The image is too big to show here.");
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length > MAX_BYTES) throw new HttpError(413, "The image is too big to show here.");
        return { type, body };
      }
    },
  };
}
