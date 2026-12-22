// Renders a pull request's visual tour (decision 0031): the agent writes the
// page's body, and everything a reader would otherwise have to take on trust,
// the code excerpts and the map of changed files, is read from Git here.
//
// GitHub shows an HTML artifact in a sandboxed frame that runs no <script>,
// loads nothing from another host and follows no link. A page that breaks one of
// those rules looks fine locally and broken on the pull request, so it is refused.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { SECRET_PATTERNS } from "../../lib/redact.mjs";
import { WorkspaceError } from "./errors.mjs";
import { cleanOutput, git } from "./git.mjs";

const STYLE = new URL("./tour.css", import.meta.url);
// GitHub documents no limit; people have seen 503s, and artifacts that never
// load, from about 4 MB.
export const MAX_TOUR_BYTES = 3 * 1024 * 1024;
export const MAX_EXCERPT_LINES = 40;
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

const REFUSED = [
  [/<!doctype|<\/?(?:html|head|body)\b/i, "is a whole document; write only what goes inside <body>, ibni adds the rest"],
  [/<script\b|<[^>]+\son[a-z]+\s*=/i, "has a script or an event handler, which GitHub's viewer does not run reliably; use <details> or CSS"],
  [/<(?:iframe|object|embed|video|audio|link|base|meta|form)\b/i, "has an element GitHub's viewer blocks (iframe, object, embed, video, audio, link, base, meta or form)"],
  [/\bhref\s*=\s*["']?(?!["']?#)/i, "has a link, which GitHub's viewer blocks; show the code with <pre data-lines> or write the path as text"],
  [/@import|url\(\s*["']?(?!["']?(?:#|data:))/i, "loads a style, font or image from elsewhere, which GitHub's viewer blocks"],
];
// These match ordinary words about code ("token: the session's id"), so they
// suit redacting a log but not refusing prose.
const LOOSE_SECRETS = new Set(["quoted secret-named field", "secret-named assignment", "long opaque token"]);

const EXCERPT = /<pre\b[^>]*\bdata-lines\b[^>]*>\s*<\/pre>/gi;

const escapeHtml = (text) => text.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]);
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))?.slice(1).find((value) => value !== undefined);

function assertPublishable(body) {
  if (!body.trim()) throw new WorkspaceError("the tour is empty");
  for (const [pattern, reason] of REFUSED) {
    const match = body.match(pattern);
    if (match) throw new WorkspaceError(`the tour ${reason}`, `Found: ${match[0].slice(0, 80)}`);
  }
  // One ibni would not fill in shows the reader an empty block, or code the agent typed.
  if ((body.match(/<[^>]+\bdata-lines\b/gi) ?? []).length !== (body.match(EXCERPT) ?? []).length) {
    throw new WorkspaceError("an excerpt in the tour is not an empty <pre>", 'Write <pre data-lines="path/to/file.ts#L10-L24"></pre>; ibni fills it in.');
  }
  const secret = SECRET_PATTERNS.find(({ name, regex }) => !LOOSE_SECRETS.has(name) && body.search(regex) !== -1);
  if (secret) throw new WorkspaceError(`the tour holds what looks like a secret (${secret.name}); remove it`);
}

// The files the pull request changes, with line counts; null counts are binary.
export async function changedFiles(root, base, head) {
  const fields = (await git(root, ["diff", "--numstat", "-z", "-M", base, head])).stdout.split("\0");
  const files = [];
  for (let index = 0; index < fields.length - 1; index += 1) {
    const [added, removed, name] = fields[index].split("\t");
    // A rename leaves the name empty and puts the old and new paths next.
    const renamed = name === "";
    const from = renamed ? fields[index + 1] : name;
    const file = renamed ? fields[index + 2] : name;
    if (renamed) index += 2;
    files.push({ path: file, from, added: added === "-" ? null : Number(added), removed: removed === "-" ? null : Number(removed) });
  }
  return files;
}

// The line numbers the pull request added to a file, or removed from it.
async function changedLines(root, { base, head, files }, file, before) {
  const entry = files.find((candidate) => (before ? candidate.from : candidate.path) === file);
  if (!entry) return new Set();
  const { stdout } = await git(root, ["diff", "-U0", "-M", "--no-color", "--no-ext-diff", base, head, "--", ...new Set([entry.from, entry.path])]);
  const lines = new Set();
  for (const hunk of stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [start, count] = before ? [hunk[1], hunk[2]] : [hunk[3], hunk[4]];
    for (let offset = 0; offset < Number(count ?? 1); offset += 1) lines.add(Number(start) + offset);
  }
  return lines;
}

async function excerpt(root, change, tag) {
  const reference = attribute(tag, "data-lines");
  const match = reference?.match(/^(.+)#L(\d+)(?:-L?(\d+))?$/);
  if (!match) throw new WorkspaceError(`cannot read the excerpt ${reference ?? tag}`, 'Write <pre data-lines="path/to/file.ts#L10-L24"></pre>.');
  const at = attribute(tag, "data-at") ?? "after";
  if (!["before", "after"].includes(at)) throw new WorkspaceError(`data-at is "before" or "after", not "${at}"`);
  const before = at === "before";
  const [, file, first] = match;
  const start = Number(first);
  const end = Number(match[3] ?? first);
  const shown = await git(root, ["show", `${before ? change.base : change.head}:${file}`], { allowedExitCodes: [0, 128] });
  if (shown.code !== 0) throw new WorkspaceError(`the excerpt ${reference} names a file that is not in the ${before ? "base" : "published"} commit`);
  const lines = shown.stdout.replace(/\n$/, "").split("\n");
  if (start < 1 || end < start || end > lines.length) throw new WorkspaceError(`the excerpt ${reference} is outside the file's ${lines.length} lines`);
  if (end - start >= MAX_EXCERPT_LINES) throw new WorkspaceError(`the excerpt ${reference} is longer than ${MAX_EXCERPT_LINES} lines; show the part that matters`);
  const changed = await changedLines(root, change, file, before);
  const rows = lines.slice(start - 1, end).map((text, index) => {
    const number = start + index;
    const mark = changed.has(number) ? (before ? "del" : "add") : "";
    return `<span class="line ${mark}"><i>${number}</i><b>${{ add: "+", del: "-" }[mark] ?? " "}</b>${escapeHtml(text)}</span>`;
  });
  return `<figure class="code"><figcaption>${escapeHtml(file)} · ${start === end ? `line ${start}` : `lines ${start}–${end}`}${before ? " · before" : ""}</figcaption><pre>${rows.join("")}</pre></figure>`;
}

async function image(tag, imageFile) {
  const source = attribute(tag, "src");
  if (!source) throw new WorkspaceError("an image in the tour has no src", tag.slice(0, 120));
  if (!attribute(tag, "alt")?.trim()) throw new WorkspaceError(`the image ${source.slice(0, 80)} has no alt text; name the state and viewport it shows`);
  if (source.startsWith("data:image/")) return tag;
  const type = IMAGE_TYPES[path.extname(source).toLowerCase()];
  if (!type) throw new WorkspaceError(`the tour cannot show ${source}`, `Use a file in evidenceDir: ${Object.keys(IMAGE_TYPES).join(", ")}`);
  const data = (await readFile(await imageFile(source))).toString("base64");
  return tag.replace(/\ssrc\s*=\s*(?:"[^"]*"|'[^']*')/i, () => ` src="data:${type};base64,${data}"`);
}

async function replaceEach(text, pattern, replacement) {
  const results = [];
  for (const [match] of text.matchAll(pattern)) results.push(await replacement(match));
  return text.replace(pattern, () => results.shift());
}

function changeMap(files) {
  const groups = new Map();
  for (const file of files) {
    const folder = file.path.split("/").slice(0, -1).slice(0, 2).join("/") || "(top level)";
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(file);
  }
  const sum = (list, key) => list.reduce((total, file) => total + (file[key] ?? 0), 0);
  const rows = [...groups].map(([folder, list]) => ({ folder, list, added: sum(list, "added"), removed: sum(list, "removed") }))
    .sort((left, right) => right.added + right.removed - left.added - left.removed);
  const largest = Math.max(1, ...rows.map((row) => row.added + row.removed));
  const counts = ({ added, removed }) => (added === null ? "binary" : `<span class="plus">+${added}</span> <span class="minus">−${removed}</span>`);
  const width = (value) => `style="width:${((100 * value) / largest).toFixed(1)}%"`;
  return `<section class="map"><h2>Where the change is</h2>
<p class="muted">${files.length} ${files.length === 1 ? "file" : "files"}, ${counts({ added: sum(files, "added"), removed: sum(files, "removed") })} lines. Open a folder for its files.</p>
${rows.map((row) => `<details><summary><span class="folder">${escapeHtml(row.folder)}</span><span class="bar" aria-hidden="true"><i class="add" ${width(row.added)}></i><i class="del" ${width(row.removed)}></i></span><span class="count">${counts(row)}</span></summary><ul>${row.list.map((file) => `<li><code>${escapeHtml(file.path)}</code>${file.from === file.path ? "" : ` <span class="muted">was ${escapeHtml(file.from)}</span>`} ${counts(file)}</li>`).join("")}</ul></details>`).join("\n")}
</section>`;
}

// base and head are commits; imageFile resolves an image name to a path it
// has checked. Returns one self-contained HTML page.
export async function renderTour({ root, base, head, body, imageFile }) {
  assertPublishable(body);
  const mergeBase = cleanOutput(await git(root, ["merge-base", base, head]));
  const files = await changedFiles(root, mergeBase, head);
  const change = { base: mergeBase, head, files };
  let content = await replaceEach(body, /<img\b[^>]*>/gi, (tag) => image(tag, imageFile));
  content = await replaceEach(content, EXCERPT, (tag) => excerpt(root, change, tag));
  const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Visual tour</title>
<style>
${await readFile(STYLE, "utf8")}</style>
</head>
<body>
<main>
${content.trim()}
${changeMap(files)}
<footer class="muted">Describes commit ${head.slice(0, 7)}. Code excerpts and line counts are read from that commit; the explanations are the agent's.</footer>
</main>
</body>
</html>
`;
  const bytes = Buffer.byteLength(page);
  if (bytes > MAX_TOUR_BYTES) {
    throw new WorkspaceError(`the tour is ${(bytes / 1024 / 1024).toFixed(1)} MB; GitHub stops loading artifacts not far above ${MAX_TOUR_BYTES / 1024 / 1024} MB`, "Use fewer, smaller or cropped images.");
  }
  return page;
}
