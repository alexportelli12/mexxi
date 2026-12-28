import { hasArtifacts } from "../lib/forge.mjs";
import { WorkspaceError } from "../lib/errors.mjs";
import { withRepositoryLock } from "../lib/lock.mjs";
import { updateMetadata } from "../lib/metadata.mjs";
import { ownedSession } from "../lib/session.mjs";

export async function markPullRequest({ cwd = process.cwd(), sessionId, url }) {
  if (!url || !/^https?:\/\//.test(url)) {
    throw new WorkspaceError("mark-pr requires --url <pull-request-url>");
  }
  const initial = await ownedSession(cwd, sessionId);
  const resolvedSessionId = initial.metadata.sessionId;
  return withRepositoryLock(initial.repository.commonDirectory, async () => {
    const session = await ownedSession(cwd, resolvedSessionId);
    if (!session.metadata.publishedSha) {
      throw new WorkspaceError("the implementation branch must be published before recording a pull request");
    }
    await updateMetadata(session, { state: "pr-open", prUrl: url });
    return {
      operation: "mark-pr",
      state: "pr-open",
      branch: session.metadata.branch,
      worktreePath: session.metadata.worktreePath,
      prUrl: url,
      // Said here because every delivery passes through mark-pr, /wettaq or not.
      ...(hasArtifacts(url) && !session.metadata.tour
        ? { nextAction: `Publish the pull request's visual tour with ibni publish-tour --session ${resolvedSessionId}, unless the change is one commit-pr-writing's references/visual-tour.md says to skip.` }
        : {}),
    };
  });
}
