#!/usr/bin/env node
// The one post-tool hook entry Claude Code, Codex and Antigravity run after
// shell commands and edits. It runs the loop breaker (loop-breaker.mjs), which
// stops the same failing command on its third try:
//   - Claude Code / Codex: exit 2 with the reason on stderr;
//   - Antigravity (`--host antigravity`): exit 0 with
//     `{"overwriteResult":"mexxi loop breaker: ..."}` on stdout (or `{}`).
// OpenCode's plugin calls recordToolResult directly.
//
// Counting is advisory: a broken state file or any other error is reported on
// stderr and never fails the tool call.
import { guardConfig, hostFrom } from "./guard-rules.mjs";
import { EDIT_TOOLS, recordToolResult } from "./loop-breaker.mjs";

const host = hostFrom(process.argv.slice(2));
const antigravity = host === "antigravity";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function normalizeAntigravityInput(raw) {
  const toolName = raw?.toolCall?.name;
  const failed = typeof raw?.error === "string" && raw.error.length > 0;
  const isEdit = EDIT_TOOLS.has(toolName);
  return {
    session_id: raw?.conversationId,
    tool_name: toolName,
    tool_input: { command: raw?.toolCall?.args?.CommandLine },
    hook_event_name: isEdit && failed ? "PostToolUseFailure" : "PostToolUse",
    tool_response: { exit_code: failed ? 1 : 0 },
  };
}

let rawInput;
try {
  rawInput = JSON.parse(await readStdin());
} catch (error) {
  process.stderr.write(`mexxi post-tool hook skipped: ${error.message}\n`);
  if (antigravity) process.stdout.write("{}\n");
  process.exit(0);
}

const input = antigravity ? normalizeAntigravityInput(rawInput) : rawInput;

try {
  const config = await guardConfig();
  const message = await recordToolResult(input, { limit: config.guard.repeatedFailureLimit });
  if (message) {
    if (antigravity) {
      process.stdout.write(`${JSON.stringify({ overwriteResult: `mexxi loop breaker: ${message}` })}\n`);
      process.exit(0);
    }
    process.stderr.write(`mexxi loop breaker: ${message}\n`);
    process.exit(2);
  }
} catch (error) {
  process.stderr.write(`mexxi loop breaker skipped: ${error.message}\n`);
}

if (antigravity) {
  process.stdout.write("{}\n");
}
