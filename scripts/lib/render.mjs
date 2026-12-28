// Renders every host adapter from the shared sources plus config.json. The
// installer writes the result to ~/.local/share/mexxi/generated/ and links the
// hosts to it; `install --check` and `npm run verify` render again and compare,
// so nothing generated is committed and nothing generated can go stale unseen.
import os from "node:os";
import { access, mkdir, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { opencodePlaywright } from "./browser.mjs";

// Shared agents and the models.<host> role that sets each one's model.
export const agentRoles = { "code-reviewer": "reviewer" };
// OpenCode built-in agents whose model config.json may also set.
const opencodeBuiltinRoles = { general: "general", explore: "explore" };
// Retained workspaces under these earlier roots stay reachable until their
// last one is swept; then this list and its permission entries go.
export const legacyWorktreeRoots = [
  "~/.local/share/opencode/implementation-worktrees",
  "~/.local/share/coding-agent/implementation-worktrees",
];

function agentName(name) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`invalid agent name: ${name}`);
  return name;
}

async function sharedAgentBody(checkout, name) {
  const body = await readFile(path.join(checkout, "agent", `${name}.md`), "utf8");
  if (body.startsWith("---")) throw new Error(`host frontmatter in shared agent: ${name}`);
  return body;
}

// Each agent's model is its role's model for the host (code-reviewer uses
// models.<host>.reviewer); null leaves the host's default.
function modelFor(models, name) {
  return agentRoles[name] ? models[agentRoles[name]] ?? null : null;
}

// The code-reviewer's grants name the `ocr delegate` commands; with
// review.tool none it reviews the diff itself, so it gets no ocr grant at all.
const ocrGrant = /^(?:Bash\()?ocr\b/;
function withoutOcrGrants(config, grants) {
  return config.review.tool === "ocr" ? grants : grants.filter((grant) => !ocrGrant.test(grant));
}

// Global instructions live in rules/AGENTS.md (falling back to root AGENTS.md
// only if rules/AGENTS.md does not exist in a test or transition checkout).
export async function globalInstructionsFile(checkout) {
  const preferred = path.join(checkout, "rules/AGENTS.md");
  try {
    await access(preferred);
    return preferred;
  } catch (error) {
    if (error.code === "ENOENT") return path.join(checkout, "AGENTS.md");
    throw error;
  }
}

// Claude Code reads one instruction file, so it gets the shared global
// instructions followed by the rules only its tools need (claude/overlay.md).
// Rendering the whole file avoids depending on how @imports resolve through a
// symlink.
export async function claudeInstructions(checkout) {
  const shared = await readFile(await globalInstructionsFile(checkout), "utf8");
  const overlay = await readFile(path.join(checkout, "claude/overlay.md"), "utf8");
  return `${shared.trimEnd()}\n\n${overlay.trimEnd()}\n`;
}

async function renderClaude(checkout, config, files) {
  files.set("claude/CLAUDE.md", await claudeInstructions(checkout));
  const metadata = JSON.parse(await readFile(path.join(checkout, "claude/agents.json"), "utf8"));
  for (const [name, fields] of Object.entries(metadata)) {
    const body = await sharedAgentBody(checkout, agentName(name));
    const header = ["---", `name: ${name}`];
    const model = modelFor(config.models.claude, name);
    // An emptied list must neither fall back to the unfiltered one nor render
    // as an empty tools line, which Claude Code could read as no restriction.
    const tools = "tools" in fields ? { tools: withoutOcrGrants(config, fields.tools.split(", ")).join(", ") } : {};
    if (tools.tools === "") throw new Error(`${name} has no tools left once review.tool ${config.review.tool} removes the ocr grants`);
    for (const [key, value] of Object.entries({ ...fields, ...tools, ...(model ? { model } : {}) })) {
      if (typeof value !== "string" || value.includes("\n")) throw new Error(`invalid ${name}.${key}`);
      header.push(`${key}: ${JSON.stringify(value)}`);
    }
    files.set(`claude/agents/${name}.md`, `${header.join("\n")}\n---\n\n${body}`);
  }
}

export const commandAliases = {};

// Codex has no slash commands, so each command becomes an explicitly invoked
// skill.
export function codexCommandSkill(file) {
  const name = `mexxi-${file.slice(0, -3).replaceAll(".", "-")}`;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`invalid command skill name: ${name}`);
  return name;
}

// Antigravity also invokes commands as named skills (`mexxi-<name>`).
export function antigravityCommandSkill(file) {
  const name = `mexxi-${file.slice(0, -3).replaceAll(".", "-")}`;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`invalid command skill name: ${name}`);
  return name;
}

function parseCommand(file, text) {
  // `why` and `summary` are the docs site's: the problem the command solves
  // and its human summary. The agent never needs them, so they are dropped
  // here and the skill carries only the description.
  const match = text.match(/^---\ndescription: ([^\n]+)\n(?:why: [^\n]+\n)?(?:summary: >-\n(?: {2}[^\n]+\n)+)?---\n/);
  if (!match) throw new Error(`invalid command header: ${file}`);
  return { description: match[1], body: text.slice(match[0].length) };
}

async function renderCodex(checkout, config, files) {
  const metadata = JSON.parse(await readFile(path.join(checkout, "codex/agents.json"), "utf8"));
  for (const [name, fields] of Object.entries(metadata)) {
    const body = await sharedAgentBody(checkout, agentName(name));
    const lines = [`name = ${JSON.stringify(name)}`];
    const model = modelFor(config.models.codex, name);
    for (const [key, value] of Object.entries({ ...fields, ...(model ? { model } : {}) })) {
      if (!["description", "sandbox_mode", "model", "model_reasoning_effort"].includes(key) ||
          typeof value !== "string" || value.includes("\n")) throw new Error(`invalid ${name}.${key}`);
      lines.push(`${key} = ${JSON.stringify(value)}`);
    }
    // JSON string escaping is also valid for these TOML basic strings.
    lines.push(`developer_instructions = ${JSON.stringify(body)}`);
    files.set(`codex/agents/${name}.toml`, `${lines.join("\n")}\n`);
  }
  for (const file of (await readdir(path.join(checkout, "commands"))).sort()) {
    if (!file.endsWith(".md")) continue;
    const { description, body } = parseCommand(file, await readFile(path.join(checkout, "commands", file), "utf8"));
    const name = codexCommandSkill(file);
    const binding = "In this Codex command adapter, `$ARGUMENTS` means the request supplied with\nthis skill invocation. If no request was supplied, treat it as empty.\n";
    files.set(`codex/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${binding}${body}`);
    files.set(`codex/skills/${name}/agents/openai.yaml`, "policy:\n  allow_implicit_invocation: false\n");
  }
}

async function renderAntigravity(checkout, config, files) {
  const metadata = JSON.parse(await readFile(path.join(checkout, "codex/agents.json"), "utf8"));
  for (const [name, fields] of Object.entries(metadata)) {
    if (!(name in agentRoles)) continue;
    const body = await sharedAgentBody(checkout, agentName(name));
    const description = fields.description;
    if (typeof description !== "string" || description.includes("\n")) throw new Error(`invalid ${name}.description`);
    const model = modelFor(config.models.antigravity, name);
    if (model !== null && (typeof model !== "string" || model.includes("\n"))) throw new Error(`invalid ${name}.model`);
    const modelNote = model ? `When invoking this subagent in Antigravity, pass \`Model: ${JSON.stringify(model)}\`.\n\n` : "";
    files.set(
      `antigravity/skills/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${modelNote}${body}`,
    );
  }
  for (const file of (await readdir(path.join(checkout, "commands"))).sort()) {
    if (!file.endsWith(".md")) continue;
    const { description, body } = parseCommand(file, await readFile(path.join(checkout, "commands", file), "utf8"));
    const name = antigravityCommandSkill(file);
    const binding = "In this Antigravity command adapter, `$ARGUMENTS` means the request supplied with\nthis skill invocation. If no request was supplied, treat it as empty.\n";
    files.set(`antigravity/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${binding}${body}`);
  }
}

async function renderOpencode(checkout, config, files, home) {
  const template = JSON.parse(await readFile(path.join(checkout, "opencode/opencode.json"), "utf8"));
  const agent = structuredClone(template.agent ?? {});
  const models = config.models.opencode;
  for (const [name, role] of Object.entries(opencodeBuiltinRoles)) {
    if (models[role]) agent[name] = { model: models[role], ...agent[name] };
  }
  for (const name of Object.keys(agentRoles)) {
    if (!agent[name]) continue;
    // An absolute prompt path works whether or not OpenCode resolves the
    // opencode.json symlink before reading {file:} references.
    const prompt = `{file:${path.join(checkout, "agent", `${name}.md`)}}`;
    const { description, mode, ...rest } = agent[name];
    const bash = rest.permission?.bash;
    if (bash && typeof bash === "object") {
      rest.permission = { ...rest.permission, bash: Object.fromEntries(withoutOcrGrants(config, Object.keys(bash)).map((key) => [key, bash[key]])) };
    }
    const model = modelFor(models, name);
    agent[name] = { description, mode, ...(model ? { model } : {}), prompt, ...rest };
  }
  const worktreeRoots = [config.paths.worktreeRoot, ...legacyWorktreeRoots];
  const permission = {
    ...template.permission,
    external_directory: Object.fromEntries([...new Set(worktreeRoots)].map((root) => [`${root}/**`, "allow"])),
  };
  // The shared guard and loop breaker run in OpenCode through this plugin,
  // loaded from the clone so its imports of scripts/hooks resolve.
  const plugin = [...(template.plugin ?? []), pathToFileURL(path.join(checkout, "opencode/plugins/mexxi-guard.js")).href];
  const rendered = { $schema: template.$schema, plugin, agent, permission, mcp: { playwright: opencodePlaywright(config.browser, home) } };
  files.set("opencode/opencode.json", `${JSON.stringify(rendered, null, 2)}\n`);
}

// Returns Map<relative path, content> for the generated directory.
export async function renderHostFiles({ checkout, config, home = os.homedir() }) {
  const files = new Map();
  await renderOpencode(checkout, config, files, home);
  await renderClaude(checkout, config, files);
  await renderCodex(checkout, config, files);
  await renderAntigravity(checkout, config, files);
  return files;
}

async function listFiles(directory, relative = "") {
  const entries = await readdir(path.join(directory, relative), { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const file = relative ? `${relative}/${entry.name}` : entry.name;
    files.push(...(entry.isDirectory() ? await listFiles(directory, file) : [file]));
  }
  return files;
}

// Every difference between the generated directory and a fresh render: a
// hand edit, a stale render, a missing file or one the render no longer makes.
export async function renderDrift(directory, files) {
  const drift = [];
  for (const [name, content] of files) {
    const current = await readFile(path.join(directory, name), "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (current === null) drift.push(`${path.join(directory, name)} (missing)`);
    else if (current !== content) drift.push(`${path.join(directory, name)} (differs from config.json and the current clone)`);
  }
  for (const name of await listFiles(directory)) {
    if (!files.has(name)) drift.push(`${path.join(directory, name)} (no longer generated)`);
  }
  return drift;
}

async function pruneEmptyDirectories(directory, relative) {
  for (let current = path.dirname(relative); current !== "."; current = path.dirname(current)) {
    const absolute = path.join(directory, current);
    if ((await readdir(absolute)).length) return;
    await rmdir(absolute);
  }
}

// The generated directory belongs to mexxi alone, so it is replaced outright.
// Emptied directories go too, so a link to a retired one dangles and the
// installer's stale-link sweep removes it.
export async function writeRendered(directory, files) {
  for (const name of await listFiles(directory)) {
    if (files.has(name)) continue;
    await rm(path.join(directory, name));
    await pruneEmptyDirectories(directory, name);
  }
  for (const [name, content] of files) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), content);
  }
}
