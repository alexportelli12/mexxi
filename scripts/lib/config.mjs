// Loads, validates and defaults ~/.config/mexxi/config.json against
// config.schema.json. Shared by the installer and ibni, so
// both read paths from one place. The validator covers only the JSON Schema
// subset config.schema.json uses; config.test.mjs fails if the schema reaches
// for a keyword this file does not understand.
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const schemaFile = fileURLToPath(new URL("../../config.schema.json", import.meta.url));
// `why` and `scope` are annotations for the docs, like `description`: the
// problem a group solves, and who it applies to.
export const supportedKeywords = new Set([
  "$schema", "title", "description", "why", "scope", "type", "properties", "additionalProperties",
  "items", "enum", "pattern", "minimum", "maximum", "minLength", "default", "deprecated",
]);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

let cachedSchema;
export async function loadSchema() {
  cachedSchema ??= JSON.parse(await readFile(schemaFile, "utf8"));
  return cachedSchema;
}

// MEXXI_CONFIG lets tests and second installations use another file.
export function configPath({ env = process.env, home = os.homedir() } = {}) {
  return env.MEXXI_CONFIG ? path.resolve(env.MEXXI_CONFIG) : path.join(home, ".config", "mexxi", "config.json");
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

export function validate(value, schema, at = "config") {
  const errors = [];
  const types = [schema.type].flat().filter(Boolean);
  const actual = typeOf(value);
  if (types.length && !types.includes(actual) && !(actual === "integer" && types.includes("number"))) {
    return [`${at}: expected ${types.join(" or ")}, got ${actual}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: expected one of ${schema.enum.join(", ")}`);
  if (typeof value === "string") {
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${at}: below ${schema.minimum}`);
  }
  if (typeof value === "number" && schema.maximum !== undefined && value > schema.maximum) {
    errors.push(`${at}: above ${schema.maximum}`);
  }
  if (actual === "array" && schema.items) {
    value.forEach((item, index) => errors.push(...validate(item, schema.items, `${at}[${index}]`)));
  }
  if (actual === "object") {
    for (const [key, item] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) errors.push(...validate(item, property, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}.${key}: unknown key`);
      // A map of free-form keys (forge.hosts) gives each value one schema.
      else if (typeof schema.additionalProperties === "object") errors.push(...validate(item, schema.additionalProperties, `${at}.${key}`));
    }
  }
  return errors;
}

// Objects merge key by key so a user sets only what differs; arrays and
// scalars, including an explicit null, replace the default.
export function withDefaults(value, schema) {
  if (schema.type !== "object" || !schema.properties) return value === undefined ? structuredClone(schema.default) : value;
  const result = {};
  for (const [key, property] of Object.entries(schema.properties)) {
    if (key === "$schema" || property.deprecated) continue;
    result[key] = withDefaults(value?.[key], property);
  }
  return result;
}

export function expandHome(value, home = os.homedir()) {
  if (value === "~") return home;
  return value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

export function abbreviateHome(value, home = os.homedir()) {
  const relative = path.relative(home, value);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `~/${relative.split(path.sep).join("/")}` : value;
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const omit = (value, keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

// Keys retired by decisions 0021, 0022 and 0032. An existing config.json that
// still sets any of them loads without failing: the keys are dropped before
// validation, and the installer lists each one to delete.
const RETIRED_TOP_LEVEL_KEYS = ["hares", "segwi", "mods", "jev"];
const RETIRED_MODEL_KEYS = ["crossFamilyReviewer", "uiDesigner"];
const RETIRED_CLAUDE_KEYS = ["contextNudgePercent"];
const RETIRED_GUARD_KEYS = ["blockUnquotedGlobs"];

/** The retired keys `value` still sets, as paths to delete, and `value` without them. */
export function withoutRetiredKeys(value) {
  if (!isObject(value)) return { value, retired: [] };
  const retired = [];
  let result = value;

  const topFound = RETIRED_TOP_LEVEL_KEYS.filter((key) => key in result);
  if (topFound.length) {
    retired.push(...topFound);
    result = omit(result, topFound);
  }

  if (isObject(result.models)) {
    let modelsChanged = false;
    const models = { ...result.models };
    for (const [host, roles] of Object.entries(models)) {
      if (!isObject(roles)) continue;
      const found = RETIRED_MODEL_KEYS.filter((key) => key in roles);
      if (!found.length) continue;
      retired.push(...found.map((key) => `models.${host}.${key}`));
      models[host] = omit(roles, found);
      modelsChanged = true;
    }
    if (modelsChanged) result = { ...result, models };
  }

  if (isObject(result.claude)) {
    const found = RETIRED_CLAUDE_KEYS.filter((key) => key in result.claude);
    if (found.length) {
      retired.push(...found.map((key) => `claude.${key}`));
      result = { ...result, claude: omit(result.claude, found) };
    }
  }

  if (isObject(result.guard)) {
    const found = RETIRED_GUARD_KEYS.filter((key) => key in result.guard);
    if (found.length) {
      retired.push(...found.map((key) => `guard.${key}`));
      result = { ...result, guard: omit(result.guard, found) };
    }
  }

  return { value: retired.length ? result : value, retired };
}

export async function resolveConfig(input, { home = os.homedir(), source = "config" } = {}) {
  const schema = await loadSchema();
  const { value } = withoutRetiredKeys(input);
  const errors = validate(value, schema);
  if (errors.length) throw new ConfigError(`${source} is invalid:\n${errors.join("\n")}`);
  const config = withDefaults(value, schema);
  // The schema checks each bound alone; only together, after defaults, can
  // they describe an empty range.
  const { first, last } = config.workflow.ports;
  if (first > last) throw new ConfigError(`${source} is invalid:\nconfig.workflow.ports: first (${first}) is above last (${last})`);
  const { blockSize } = config.workflow.ports;
  if (last - first + 1 < blockSize) throw new ConfigError(`${source} is invalid:\nconfig.workflow.ports: ${first} to ${last} cannot hold one block of ${blockSize}`);
  for (const [repository, variables] of Object.entries(config.workflow.portVariables)) {
    for (const [name, offset] of Object.entries(variables)) {
      if (offset >= blockSize) throw new ConfigError(`${source} is invalid:\nconfig.workflow.portVariables.${repository}.${name}: offset ${offset} is outside a block of ${blockSize}`);
    }
  }
  config.paths.checkout = path.resolve(expandHome(config.paths.checkout, home));
  config.paths.worktreeRoot = path.resolve(expandHome(config.paths.worktreeRoot, home));
  config.retro.output = path.resolve(config.paths.checkout, expandHome(config.retro.output, home));
  // null leaves the browser to Playwright, so it stays null.
  if (config.browser.executablePath !== null) config.browser.executablePath = path.resolve(expandHome(config.browser.executablePath, home));
  config.browser.outputDir = path.resolve(expandHome(config.browser.outputDir ?? config.paths.worktreeRoot, home));
  return config;
}

// A missing file means every default applies; the installer is what writes it.
export async function loadConfig({ file = configPath(), home = os.homedir() } = {}) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { file, exists: false, config: await resolveConfig({}, { home, source: file }), retired: [] };
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${error.message}`);
  }
  return { file, exists: true, config: await resolveConfig(value, { home, source: file }), retired: withoutRetiredKeys(value).retired };
}

// What the installer writes on first run: only where the clone is, so every
// other key keeps tracking the schema's defaults.
export function minimalConfig({ checkout, home = os.homedir() }) {
  return {
    $schema: path.join(checkout, "config.schema.json"),
    paths: { checkout: abbreviateHome(path.resolve(checkout), home) },
  };
}
