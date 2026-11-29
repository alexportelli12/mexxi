// `hares github-token set|remove [--owner <owner>] [--state-dir <dir>]`: stores or removes the token hares reads GitHub
// with. A fine-grained token belongs to one owner, so each owner of a listed repository can have its own; without
// --owner it is the default token, used for any owner that has none of its own.
// `set` reads the token from stdin, so it never lands in shell history or a process list.
import path from "node:path";
import { removeGithubToken, saveGithubToken } from "./github.mjs";
import { stateDir as defaultStateDir } from "./paths.mjs";

const USAGE = "usage: hares github-token set|remove [--owner <owner>] [--state-dir <dir>]   (set reads the token from stdin)";

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {string[]} args the arguments after `github-token`
 * @param {{ stdin?: AsyncIterable<Buffer|string>, stderr?: { write(text: string): void } }} [io]
 */
export async function runGithubToken(args, { stdin = process.stdin, stderr = process.stderr } = {}) {
  try {
    const [command, ...flags] = args;
    if (!["set", "remove"].includes(command)) throw new Error(USAGE);
    const options = {};
    for (let index = 0; index < flags.length; index += 2) {
      const [flag, value] = [flags[index], flags[index + 1]];
      const key = { "--state-dir": "stateDir", "--owner": "owner" }[flag];
      if (!key || !value || value.startsWith("--") || options[key] !== undefined) throw new Error(USAGE);
      options[key] = value;
    }
    const dir = options.stateDir ? path.resolve(options.stateDir) : defaultStateDir();
    const owner = options.owner ?? null;
    const whose = owner ? `${owner}'s GitHub token` : "the default GitHub token";
    if (command === "remove") {
      removeGithubToken(dir, owner);
      stderr.write(`hares: removed ${whose}. A repository with no token for its owner now shows why it can't be read.\n`);
      return;
    }
    if (stdin.isTTY) stderr.write(`Paste the fine-grained token${owner ? ` whose resource owner is ${owner}` : ""}, then press Enter and Ctrl-D:\n`);
    saveGithubToken(dir, await readAll(stdin), owner);
    stderr.write(`hares: stored ${whose}, readable only by you. hares reads it on each check, so no restart is needed.\n`);
  } catch (error) {
    stderr.write(`hares: ${error.message}\n`);
    process.exitCode = 2;
  }
}
