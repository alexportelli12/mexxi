// OpenCode's side of the shared guard, loop breaker and test-design nudge.
// OpenCode has no command hooks, so this plugin calls the same modules Claude
// Code and Codex run as hook scripts. The rendered opencode.json loads it by its path in the
// mexxi clone, so the relative imports below resolve there.
//
// A refused call throws, which OpenCode reports to the agent as the tool's
// error. Edit tools go to the guard too, which refuses them only in review
// mode (decision 0029). A third identical failure appends the loop breaker's message to the
// tool's output, and the session's first test-file edit appends the nudge to
// load test-design.
//
// The guard is imported when a call arrives, not when the plugin loads: a
// guard that cannot load (a half-finished checkout, a bad edit) then refuses
// every shell call rather than leaving OpenCode running without its plugin.
import path from "node:path";

const EDIT_TOOLS = new Set(["edit", "write", "patch", "multiedit", "apply_patch"]);

// The plugin API's shape (@opencode-ai/plugin's Plugin type), written plainly
// so nothing has to be installed for OpenCode to load it.
async function server({ directory }) {
  return {
    "tool.execute.before": async (input, output) => {
      const editing = EDIT_TOOLS.has(input.tool);
      if (input.tool !== "bash" && !editing) return;
      let guardToolCall;
      let refusalMessage;
      try {
        ({ guardToolCall, refusalMessage } = await import("../../scripts/hooks/guard-rules.mjs"));
      } catch (error) {
        throw new Error(`mexxi guard could not load; refusing: ${error.message}`);
      }
      const verdict = await guardToolCall(editing
        ? { tool_name: input.tool, tool_input: output.args ?? {}, cwd: directory, session_id: input.sessionID }
        : {
          tool_name: "bash",
          tool_input: { command: output.args?.command },
          cwd: path.resolve(directory, output.args?.workdir ?? "."),
          session_id: input.sessionID,
        }, { host: "opencode" });
      // A note-only verdict lets the call run; OpenCode has no context to add it to.
      if (verdict?.reason) throw new Error(refusalMessage(verdict));
    },
    "tool.execute.after": async (input, output) => {
      const base = { session_id: input.sessionID, tool_name: input.tool, tool_input: input.args ?? {} };
      let event;
      if (input.tool === "bash") {
        const exit = output.metadata?.exit;
        if (!Number.isInteger(exit)) return;
        event = exit === 0
          ? { ...base, hook_event_name: "PostToolUse", tool_response: { exit_code: 0 } }
          : { ...base, hook_event_name: "PostToolUseFailure", error: `Exit code ${exit}` };
      } else {
        event = { ...base, hook_event_name: "PostToolUse" };
      }
      try {
        const { guardConfig } = await import("../../scripts/hooks/guard-rules.mjs");
        const { recordToolResult } = await import("../../scripts/hooks/loop-breaker.mjs");
        const { guard } = await guardConfig();
        const message = await recordToolResult(event, { limit: guard.repeatedFailureLimit });
        if (message) output.output = `${output.output ?? ""}\n\nmexxi loop breaker: ${message}`;
      } catch {
        // Counting is advisory and must never fail the tool call.
      }
      try {
        const { firstTestEdit } = await import("../../scripts/hooks/test-design-nudge.mjs");
        const nudge = await firstTestEdit(event);
        if (nudge) output.output = `${output.output ?? ""}\n\nmexxi: ${nudge}`;
      } catch {
        // The nudge is advisory too.
      }
    },
  };
}

export default { id: "mexxi.guard", server };
