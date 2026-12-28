import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pullRequestForge } from "../lib/checks.mjs";
import { WorkspaceError } from "../lib/errors.mjs";
import { cleanOutput, fetchBranch, git } from "../lib/git.mjs";
import { withRepositoryLock } from "../lib/lock.mjs";
import { evidenceDirectoryFor, updateMetadata } from "../lib/metadata.mjs";
import { ownedSession } from "../lib/session.mjs";
import { renderTour } from "../lib/tour.mjs";
import { mediaFiles } from "./publish-media.mjs";

// The artifact's name is its identity on the pull request: publishing under it
// again adds a version instead of a second artifact.
export const TOUR_NAME = "Visual tour";
export const TOUR_FILE = "tour.json";
const PREVIEW_FILE = "tour-preview.html";

export async function publishTour({ cwd = process.cwd(), sessionId, dryRun = false }) {
  const initial = await ownedSession(cwd, sessionId);
  const resolvedSessionId = initial.metadata.sessionId;
  return withRepositoryLock(initial.repository.commonDirectory, async () => {
    const session = await ownedSession(cwd, resolvedSessionId);
    const { repository: { root }, metadata } = session;
    const evidenceDir = evidenceDirectoryFor(metadata.worktreePath);
    const source = path.join(evidenceDir, TOUR_FILE);
    const text = await readFile(source, "utf8").catch(() => {
      throw new WorkspaceError(`no tour to publish: ${source} is missing`, "Write it first; commit-pr-writing's references/visual-tour.md says how.");
    });
    const headSha = cleanOutput(await git(root, ["rev-parse", "HEAD"]));
    let base = metadata.baseSha;
    let forge = null;
    if (!dryRun) {
      const { prUrl } = metadata;
      if (!prUrl) throw new WorkspaceError("publish-tour needs the session's pull request", `Run ibni mark-pr --session ${resolvedSessionId} --url <pull-request-url> first.`);
      forge = await pullRequestForge(root, metadata, prUrl, "publish-tour");
      if (!forge.publishArtifact) throw new WorkspaceError("only github.com pull requests have artifacts", "Deliver the pull request without a tour.");
      const request = await forge.changeRequest(root, prUrl);
      if (request.state !== "OPEN") throw new WorkspaceError(`the pull request is ${request.state.toLowerCase()}; its tour stays as it was`);
      // The tour names the commit it describes, so that has to be the one reviewers see.
      if (request.headSha !== headSha) {
        throw new WorkspaceError(`the pull request's head (${request.headSha ?? "unknown"}) is not local HEAD (${headSha})`, `Run ibni publish --session ${resolvedSessionId} first.`);
      }
      // A stacked pull request shows only its own changes, not the ones below it.
      if (request.baseBranch && request.baseBranch !== metadata.defaultBranch) base = await fetchBranch(root, metadata.pushUrl, request.baseBranch);
    }
    const page = await renderTour({
      root, base, head: headSha, source: text,
      imageFile: async (name) => (await mediaFiles(evidenceDir, [name]))[0].absolute,
    });
    const previewPath = path.join(evidenceDir, PREVIEW_FILE);
    await writeFile(previewPath, page);
    const result = { operation: "publish-tour", published: false, headSha, bytes: Buffer.byteLength(page), previewPath };
    if (dryRun) return result;
    const number = await forge.publishArtifact(root, metadata.prUrl, { name: TOUR_NAME, html: page, commit: headSha });
    const url = `${metadata.prUrl.replace(/\/+$/, "")}/artifacts/${number}`;
    await updateMetadata(session, { tour: { number, url, headSha } });
    return { ...result, published: true, name: TOUR_NAME, url };
  });
}
