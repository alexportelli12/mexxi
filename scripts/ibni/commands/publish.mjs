import { WorkspaceError } from "../lib/errors.mjs";
import { assertClean, cleanOutput, git, push, remoteBranchSha } from "../lib/git.mjs";
import { withRepositoryLock } from "../lib/lock.mjs";
import { sessionVerifyCommand, updateMetadata } from "../lib/metadata.mjs";
import { ownedSession } from "../lib/session.mjs";
import { verifyRefusal } from "../lib/verification.mjs";
import { retargetStack, synchronizeUnlocked } from "./sync.mjs";

export async function publishWorkspace({ cwd = process.cwd(), sessionId }) {
  const initial = await ownedSession(cwd, sessionId);
  const resolvedSessionId = initial.metadata.sessionId;
  return withRepositoryLock(initial.repository.commonDirectory, async () => {
    const synchronization = await synchronizeUnlocked(cwd, resolvedSessionId, { checkStack: false });
    if (synchronization.requiresRevalidation) {
      return {
        ...synchronization,
        operation: "publish",
        published: false,
        requiresEvidence: true,
        reason: "the remote default branch was integrated and changed the tree; prior evidence is stale",
        requiresVerify: true,
        nextAction: `Run ibni verify --session ${resolvedSessionId} in the background (it runs the verify command, ${sessionVerifyCommand(initial.metadata)} unless the default branch has none, on the integrated tree) and rerun any gate the integration could affect. Commit remediation if needed and verify again; once the gates pass, publish again.`,
      };
    }

    const session = await ownedSession(cwd, resolvedSessionId);
    const { repository, metadata } = session;
    await assertClean(repository.root, "the implementation worktree");
    const diff = await git(repository.root, ["diff", "--quiet", metadata.baseSha, "HEAD"], {
      allowedExitCodes: [0, 1],
    });
    if (diff.code === 0) throw new WorkspaceError("the implementation has no effective change to publish");

    const headSha = cleanOutput(await git(repository.root, ["rev-parse", "HEAD"]));
    const treeSha = cleanOutput(await git(repository.root, ["rev-parse", "HEAD^{tree}"]));
    const refusal = verifyRefusal(metadata, treeSha);
    if (refusal) {
      return {
        ...synchronization,
        operation: "publish",
        published: false,
        requiresEvidence: true,
        requiresVerify: true,
        headSha,
        ...refusal,
      };
    }
    await updateMetadata(session, {
      pendingOperation: {
        type: "publication",
        headSha,
        treeSha,
        priorPublishedSha: metadata.publishedSha,
        startedAt: new Date().toISOString(),
      },
    });
    let publicationConfirmed = false;
    try {
      await push(repository.root, [
        "--porcelain",
        metadata.pushUrl,
        `${headSha}:refs/heads/${metadata.branch}`,
      ]);
      const publishedSha = await remoteBranchSha(
        repository.root,
        metadata.pushUrl,
        metadata.branch,
      );
      if (publishedSha !== headSha) {
        throw new WorkspaceError(
          "the publication endpoint did not retain the verified commit",
          `Expected ${headSha}; found ${publishedSha || "no branch"}.`,
        );
      }
      publicationConfirmed = true;
    } catch (error) {
      let observedSha;
      try {
        observedSha = await remoteBranchSha(
          repository.root,
          metadata.pushUrl,
          metadata.branch,
        );
      } catch (reconciliationError) {
        throw new WorkspaceError(
          "publication outcome is ambiguous; ownership state was retained",
          `${error.message}\nReconciliation failed: ${reconciliationError.message}`,
        );
      }
      if (observedSha === headSha) {
        publicationConfirmed = true;
      } else if (observedSha === metadata.publishedSha) {
        await updateMetadata(session, { pendingOperation: null });
        throw error;
      } else {
        throw new WorkspaceError(
          "publication outcome is ambiguous; ownership state was retained",
          `Expected ${headSha}, previous remote state ${metadata.publishedSha || "no branch"}, found ${observedSha || "no branch"}.`,
        );
      }
    }
    if (!publicationConfirmed) {
      throw new WorkspaceError("publication could not be confirmed");
    }
    await updateMetadata(session, {
      state: "published",
      publishedSha: headSha,
      evidenceTreeSha: treeSha,
      evidenceRecordedAt: new Date().toISOString(),
      pendingOperation: null,
    });
    const stack = await retargetStack(session, synchronization.baseSha);
    return {
      ...synchronization,
      ...(stack ? { stack } : {}),
      operation: "publish",
      published: true,
      requiresEvidence: false,
      remote: metadata.remote,
      branch: metadata.branch,
      defaultBranch: metadata.defaultBranch,
      headSha,
      // GitHub hides an artifact that describes an older commit from the list.
      ...(metadata.prUrl && metadata.tour && metadata.tour.headSha !== headSha
        ? { nextAction: `The pull request's visual tour describes ${metadata.tour.headSha.slice(0, 7)}. Update tour.json in evidenceDir where this push made it wrong, then run ibni publish-tour --session ${resolvedSessionId}.` }
        : {}),
    };
  });
}
