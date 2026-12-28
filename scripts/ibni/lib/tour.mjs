// Renders a pull request's visual tour (decision 0031) from tour.json. The agent
// supplies words and structure; the page's order, its size limits and everything
// a reader would otherwise take on trust (the code, the line counts, whether a
// part is new or changed) are decided here, from Git where they can be.
//
// GitHub shows an HTML artifact in a sandboxed frame that runs no <script>,
// follows no link and loads nothing from another host, so the page uses none.
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SECRET_PATTERNS } from "../../lib/redact.mjs";
import { WorkspaceError } from "./errors.mjs";
import { cleanOutput, git } from "./git.mjs";
import { lineCounts, renderMap } from "./tour-map.mjs";

const execFile = promisify(execFileCallback);
const MAX_COMPRESSED_WIDTH = 1280;

const STYLE = new URL("./tour.css", import.meta.url);
// GitHub documents no limit; people have seen 503s, and artifacts that never
// load, from about 4 MB.
export const MAX_TOUR_BYTES = 3 * 1024 * 1024;
// What one page may ask a reader to hold in mind. A change that needs more is
// drawn at a coarser grain, not on a fuller map.
export const LIMITS = { changes: 6, screens: 3, stages: 4, perStage: 4, components: 9, steps: 8, excerpts: 2, excerptLines: 24 };
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
// These match ordinary words about code ("token: the session's id"), so they
// suit redacting a log but not refusing prose.
const LOOSE_SECRETS = new Set(["quoted secret-named field", "secret-named assignment", "long opaque token"]);

const escapeHtml = (text) => text.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]);
// Straight quotes become curly ones, except inside `backticks`.
const curl = (text) => text.replace(/`[^`]+`|["']/g, (match, offset) => {
  if (match.length > 1) return match;
  const opens = offset === 0 || /[\s([]/.test(text[offset - 1]);
  return match === '"' ? (opens ? "“" : "”") : (opens ? "‘" : "’");
});
// Prose from tour.json: escaped, with `backticks` as code.
const prose = (text) => escapeHtml(curl(text)).replace(/`([^`]+)`/g, "<code>$1</code>");

// Reads an object's fields against a shape of { field: reader }; a reader gets
// the value and where it is, and throws what to fix.
function shaped(value, where, shape) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new WorkspaceError(`${where} must be an object`);
  const unknown = Object.keys(value).find((key) => !Object.hasOwn(shape, key));
  if (unknown) throw new WorkspaceError(`${where} has an unknown field "${unknown}"; it takes ${Object.keys(shape).join(", ")}`);
  return Object.fromEntries(Object.entries(shape).map(([key, read]) => [key, read(value[key], `${where}.${key}`)]));
}
const words = (limit) => (value, where) => {
  if (typeof value !== "string" || !value.trim()) throw new WorkspaceError(`${where} must be text`);
  if (value.length > limit) throw new WorkspaceError(`${where} has ${value.length} characters; keep it to ${limit}`);
  return value.trim();
};
const list = (minimum, maximum, read) => (value, where) => {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    throw new WorkspaceError(`${where} must be a list of ${minimum} to ${maximum}`, "Draw a bigger change at a coarser grain rather than adding more.");
  }
  return value.map((item, index) => read(item, `${where}[${index}]`));
};
const optional = (read, fallback) => (value, where) => (value === undefined ? fallback : read(value, where));
const object = (shape) => (value, where) => shaped(value, where, shape);

const excerpts = optional(list(0, LIMITS.excerpts, words(300)), []);
const picture = object({ image: words(200), alt: words(200) });
const readTour = object({
  title: words(90),
  summary: words(240),
  changes: optional(list(1, LIMITS.changes, object({ what: words(60), before: words(140), after: words(140) })), []),
  screens: optional(list(1, LIMITS.screens, object({ caption: words(140), before: optional(picture, null), after: picture })), []),
  stages: optional(list(2, LIMITS.stages, object({
    name: words(28),
    components: list(1, LIMITS.perStage, object({
      id: (value, where) => {
        if (typeof value !== "string" || !/^[a-z][a-z0-9-]*$/.test(value)) throw new WorkspaceError(`${where} must be lower-case letters, digits and hyphens`);
        return value;
      },
      name: words(30), role: words(40), does: words(280), change: optional(words(280), null),
      files: optional(list(1, 30, words(300)), []), lines: excerpts,
    })),
  })), []),
  steps: optional(list(1, LIMITS.steps, object({ from: words(60), to: words(60), carries: words(48), says: words(280), lines: excerpts })), []),
  watch: optional(words(280), null),
});

function parseTour(source) {
  let value;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new WorkspaceError("tour.json is not valid JSON", error.message);
  }
  const secret = SECRET_PATTERNS.find(({ name, regex }) => !LOOSE_SECRETS.has(name) && source.search(regex) !== -1);
  if (secret) throw new WorkspaceError(`the tour holds what looks like a secret (${secret.name}); remove it`);
  const tour = readTour(value, "tour");
  const components = tour.stages.flatMap((stage) => stage.components);
  if (!components.length && !tour.changes.length && !tour.screens.length) throw new WorkspaceError("the tour shows nothing: give it stages and steps, changes or screens");
  if (Boolean(components.length) !== Boolean(tour.steps.length)) throw new WorkspaceError("a map needs both stages and steps");
  if (components.length > LIMITS.components) throw new WorkspaceError(`the map has ${components.length} components; keep it to ${LIMITS.components}`, "Merge parts the reader need not tell apart.");
  const ids = new Set(components.map(({ id }) => id));
  if (ids.size !== components.length) throw new WorkspaceError("two components share an id");
  for (const [index, { from, to }] of tour.steps.entries()) {
    const missing = [from, to].find((id) => !ids.has(id));
    if (missing) throw new WorkspaceError(`tour.steps[${index}] names "${missing}", which is no component's id`);
    if (from === to) throw new WorkspaceError(`tour.steps[${index}] goes from "${from}" to itself; say what happens inside it in the component's "does"`);
  }
  const idle = components.find(({ id }) => !tour.steps.some(({ from, to }) => from === id || to === id));
  if (idle) throw new WorkspaceError(`no step touches the component "${idle.id}"; remove it or add the step that reaches it`);
  return tour;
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

async function excerpt(root, change, reference) {
  const match = reference.match(/^(before:)?(.+)#L(\d+)(?:-L?(\d+))?$/);
  if (!match) throw new WorkspaceError(`cannot read the excerpt "${reference}"`, 'Write "path/to/file.ts#L10-L24", or "before:path/to/file.ts#L10-L24" for the old code.');
  const [, before, file, first] = match;
  const start = Number(first);
  const end = Number(match[4] ?? first);
  const shown = await git(root, ["show", `${before ? change.base : change.head}:${file}`], { allowedExitCodes: [0, 128] });
  if (shown.code !== 0) throw new WorkspaceError(`the excerpt "${reference}" names a file that is not in the ${before ? "base" : "published"} commit`);
  const lines = shown.stdout.replace(/\n$/, "").split("\n");
  if (start < 1 || end < start || end > lines.length) throw new WorkspaceError(`the excerpt "${reference}" is outside the file's ${lines.length} lines`);
  if (end - start >= LIMITS.excerptLines) throw new WorkspaceError(`the excerpt "${reference}" is longer than ${LIMITS.excerptLines} lines; show the part that matters`);
  const changed = await changedLines(root, change, file, before);
  const rows = lines.slice(start - 1, end).map((text, index) => {
    const number = start + index;
    const mark = changed.has(number) ? (before ? "del" : "add") : "";
    return `<span class="line ${mark}"><i>${number}</i><b>${{ add: "+", del: "-" }[mark] ?? " "}</b><span>${escapeHtml(text)}</span></span>`;
  });
  return `<figure class="code"><figcaption>${escapeHtml(file)}, ${start === end ? `line ${start}` : `lines ${start}–${end}`}${before ? ", before" : ""}</figcaption><pre>${rows.join("")}</pre></figure>`;
}

// Best-effort downscale + re-encode via ffmpeg when a tour exceeds
// MAX_TOUR_BYTES. Reads the original file without modifying it and writes only
// to a temporary directory. Returns null when ffmpeg is unavailable, fails, or
// does not shrink the image.
async function compressImage(sourcePath, originalSize) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ibni-tour-"));
  try {
    const scale = `scale='min(${MAX_COMPRESSED_WIDTH},iw)':-1`;
    const attempts = [
      { output: path.join(tempDir, "out.webp"), type: "image/webp", args: ["-y", "-v", "error", "-i", sourcePath, "-vf", scale, "-frames:v", "1", "-c:v", "libwebp", "-quality", "75"] },
      { output: path.join(tempDir, "out.jpg"), type: "image/jpeg", args: ["-y", "-v", "error", "-i", sourcePath, "-vf", scale, "-frames:v", "1", "-q:v", "6"] },
    ];
    for (const attempt of attempts) {
      try {
        await execFile("ffmpeg", [...attempt.args, attempt.output], { timeout: 30_000 });
        const buffer = await readFile(attempt.output);
        if (buffer.length > 0 && buffer.length < originalSize) {
          return { buffer, type: attempt.type };
        }
      } catch (error) {
        if (error?.code === "ENOENT") return null;
      }
    }
    return null;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function image({ image: source, alt }, imageFile, { compress = false } = {}) {
  const type = IMAGE_TYPES[path.extname(source).toLowerCase()];
  if (!type) throw new WorkspaceError(`the tour cannot show ${source}`, `Use a file in evidenceDir: ${Object.keys(IMAGE_TYPES).join(", ")}`);
  const filePath = await imageFile(source);
  const original = await readFile(filePath);
  const compressed = compress && type !== "image/gif" ? await compressImage(filePath, original.length) : null;
  const payload = compressed ?? { buffer: original, type };
  return `<img src="data:${payload.type};base64,${payload.buffer.toString("base64")}" alt="${escapeHtml(alt)}">`;
}

const TEST_FILE = /(^|\/)(tests?|__tests__|e2e)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+\.py$/;
const within = (entry, file) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry);
// A folder stands for the code in it: its tests would swell the part's line count,
// and are listed on their own. Tests a tour names directly are still the part's.
const covers = (entry, file) => within(entry, file) && (!TEST_FILE.test(file) || TEST_FILE.test(entry));

// Adds what Git says about a component's files: whether it is new, changed or
// removed, and how many lines moved. A folder ends in "/". The agent cannot
// set any of it, so the map's drawing is fact.
async function withStatus(root, { base, head, files }, component) {
  if (!component.files.length) return { ...component, status: "outside", added: 0, removed: 0, changed: [] };
  const matches = (file) => component.files.some((entry) => covers(entry, file));
  const [present, past] = await Promise.all([head, base].map(async (commit) => (await git(root, ["ls-tree", "-r", "-z", "--name-only", commit])).stdout.split("\0").filter(Boolean)));
  const missing = component.files.find((entry) => ![...present, ...past].some((file) => within(entry, file)));
  if (missing) throw new WorkspaceError(`the component "${component.id}" lists ${missing}, which is in neither commit`);
  const [now, then] = [present.filter(matches), past.filter(matches)];
  const changed = files.filter((file) => matches(file.path) || matches(file.from));
  const status = !changed.length ? "same" : !now.length ? "removed" : !then.length && changed.every((file) => file.from === file.path) ? "new" : "changed";
  return { ...component, status, added: sum(changed, "added"), removed: sum(changed, "removed"), changed };
}

const sum = (files, key) => files.reduce((total, file) => total + (file[key] ?? 0), 0);
const counts = (file) => (file.added === null ? "binary" : lineCounts(file));

// The changed files no part covers, tests apart from the rest: more tests
// and more unmapped code mean different things to a reader.
function unmapped(files, components) {
  const mapped = new Set(components.flatMap((component) => component.changed));
  const rest = files.filter((file) => !mapped.has(file));
  return [
    { name: components.length ? "Not on the map" : "Files", files: rest.filter((file) => !TEST_FILE.test(file.path)) },
    { name: "Tests", files: rest.filter((file) => TEST_FILE.test(file.path)) },
  ].filter((group) => group.files.length).map((group) => ({ ...group, added: sum(group.files, "added"), removed: sum(group.files, "removed") }));
}

// Every changed file, under the part of the map it belongs to.
function fileList(files, components) {
  const groups = [
    ...components.filter((component) => component.changed.length).map((component) => [component.name, component.changed]),
    ...unmapped(files, components).map((group) => [group.name, group.files]),
  ];
  const item = (file) => `<li><code>${escapeHtml(file.path)}</code>${file.from === file.path ? "" : ` <span class="muted">was ${escapeHtml(file.from)}</span>`} <span class="count">${counts(file)}</span></li>`;
  return `<details class="files"><summary>${files.length} ${files.length === 1 ? "file" : "files"} changed <span class="count">${counts({ added: sum(files, "added"), removed: sum(files, "removed") })}</span></summary>
${groups.map(([name, group]) => `<h3>${prose(name)}</h3><ul>${group.map(item).join("")}</ul>`).join("\n")}</details>`;
}

const changeTable = (changes) => `<section><table><thead><tr><td></td><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>
${changes.map(({ what, before, after }) => `<tr><th scope="row">${prose(what)}</th><td data-label="Before">${prose(before)}</td><td data-label="After">${prose(after)}</td></tr>`).join("\n")}</tbody></table></section>`;

// base and head are commits; imageFile resolves an image name to a path it
// has checked. Returns one self-contained HTML page. Its order is fixed: the
// outcome, what differs, how it works, what to watch, then the file list.
export async function renderTour({ root, base, head, source, imageFile }) {
  const tour = parseTour(source);
  const mergeBase = cleanOutput(await git(root, ["merge-base", base, head]));
  const files = await changedFiles(root, mergeBase, head);
  const change = { base: mergeBase, head, files };

  const stages = await Promise.all(tour.stages.map(async (stage) => ({ ...stage, components: await Promise.all(stage.components.map((component) => withStatus(root, change, component))) })));
  const components = stages.flatMap((stage) => stage.components);
  const references = [...components, ...tour.steps].flatMap(({ lines }) => lines);
  const code = new Map(await Promise.all(references.map(async (reference) => [reference, await excerpt(root, change, reference)])));
  const renderScreens = (compress) => {
    const figure = async (shot, label) => `<figure>${await image(shot, imageFile, { compress })}<figcaption>${label}</figcaption></figure>`;
    return Promise.all(tour.screens.map(async ({ caption, before, after }) => `<p>${prose(caption)}</p><div class="${before ? "pair" : "single"}">${before ? await figure(before, "Before") : ""}${await figure(after, before ? "After" : "Now")}</div>`));
  };

  const style = await readFile(STYLE, "utf8");
  const changesSection = tour.changes.length ? changeTable(tour.changes) : "";
  const mapSection = components.length ? renderMap({ stages, steps: tour.steps, elsewhere: unmapped(files, components), text: prose, code: (lines) => lines.map((reference) => code.get(reference)).join("") }) : "";
  const watchSection = tour.watch ? `<section class="watch"><h2>Watch out for</h2><p>${prose(tour.watch)}</p></section>` : "";
  const filesSection = fileList(files, components);
  const buildPage = (screens) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Visual tour</title>
<style>
${style}</style>
</head>
<body>
<main>
<header><h1>${prose(tour.title)}</h1><p class="lead">${prose(tour.summary)}</p></header>
${changesSection}
${screens.length ? `<section><h2>On screen</h2>${screens.join("\n")}</section>` : ""}
${mapSection}
${watchSection}
${filesSection}
<footer class="muted">Commit ${head.slice(0, 7)}. The code, line counts and New or Changed labels come from Git; the explanations are the agent’s.</footer>
</main>
</body>
</html>
`;

  let page = buildPage(await renderScreens(false));
  if (Buffer.byteLength(page) > MAX_TOUR_BYTES && tour.screens.length > 0) {
    page = buildPage(await renderScreens(true));
  }
  const bytes = Buffer.byteLength(page);
  if (bytes > MAX_TOUR_BYTES) {
    throw new WorkspaceError(`the tour is ${(bytes / 1024 / 1024).toFixed(1)} MB; GitHub stops loading artifacts not far above ${MAX_TOUR_BYTES / 1024 / 1024} MB`, "Use fewer, smaller or cropped images.");
  }
  return page;
}
