/**
 * Connect a GitHub App repository to a project.
 *
 * Extracted so the guided setup wizard and the standalone Repository page share
 * one implementation: both must verify the repository is actually authorized
 * for the caller's installation, confirm the branch still exists, and reset
 * detection so stale results are never attributed to new code.
 */

import { Project, Repository } from '@hellodeploy/database';
import { AuditOutcome, RepositoryProvider, RepositorySourceType } from '@hellodeploy/contracts';
import { writeAuditEvent } from '@hellodeploy/observability';

import { getLatestCommit, listInstallationRepos } from './github.service.js';
import { DETECTION_RESET } from './detection.service.js';

/** Plain-language copy for the ways connecting can fail. */
export const CONNECT_ERROR_COPY = Object.freeze({
  NO_INSTALLATION: 'Connect your GitHub account before choosing a project.',
  LIST_FAILED: 'HelloDeploy could not reach GitHub to confirm access. Try again in a moment.',
  NOT_AUTHORIZED:
    'HelloDeploy cannot access this GitHub project. Reconnect GitHub or update which repositories it can see.',
  BRANCH_GONE: 'That branch no longer exists on GitHub. Choose another branch.',
  BRANCH_CHECK_FAILED: 'HelloDeploy could not read that branch from GitHub. Try again in a moment.',
});

/**
 * The installation's own listing for `fullName`, or null when it holds no such
 * repository.
 *
 * A submitted repository name is never authority on its own: an installation id
 * plus the app's private key mints a token that can read that installation's
 * private code, so the listing is what decides which repository a caller may
 * reach. Throws when the listing itself cannot be fetched, so a caller can tell
 * "not allowed" apart from "could not check".
 *
 * @param {number|null} installationId
 * @param {unknown} fullName
 * @returns {Promise<object|null>}
 */
export async function findAuthorizedRepository(installationId, fullName) {
  if (!installationId || typeof fullName !== 'string' || fullName === '') {
    return null;
  }

  const repos = await listInstallationRepos(installationId);
  return repos.find((candidate) => candidate.fullName === fullName) ?? null;
}

/**
 * @param {{
 *   project: object,
 *   installationId: number|null,
 *   selection: { fullName: string, branch: string },
 *   actor: { id: string, sourceIp: string, correlationId: string },
 * }} params
 * @returns {Promise<{
 *   success: boolean,
 *   error?: string,
 *   repository?: object,
 *   productionBranch?: string,
 * }>}
 */
export async function connectGithubRepository({ project, installationId, selection, actor }) {
  if (!installationId) {
    return { success: false, error: CONNECT_ERROR_COPY.NO_INSTALLATION };
  }

  const { fullName, branch } = selection;
  if (!fullName) {
    return { success: false, error: CONNECT_ERROR_COPY.NOT_AUTHORIZED };
  }

  // Never trust the submitted repository details — only the installation's own
  // listing decides what this account may connect.
  let authorized;
  try {
    authorized = await findAuthorizedRepository(installationId, fullName);
  } catch {
    return { success: false, error: CONNECT_ERROR_COPY.LIST_FAILED };
  }
  if (!authorized) {
    return { success: false, error: CONNECT_ERROR_COPY.NOT_AUTHORIZED };
  }

  const productionBranch = branch || authorized.defaultBranch;

  let latestCommit;
  try {
    latestCommit = await getLatestCommit(installationId, fullName, productionBranch);
  } catch (err) {
    return {
      success: false,
      error:
        err.status === 404
          ? CONNECT_ERROR_COPY.BRANCH_GONE
          : CONNECT_ERROR_COPY.BRANCH_CHECK_FAILED,
    };
  }

  const repoData = {
    sourceType: RepositorySourceType.GITHUB_APP,
    provider: RepositoryProvider.GITHUB,
    canonicalCloneUrl: null,
    projectId: project._id,
    installationId,
    githubRepoId: authorized.id,
    nodeId: authorized.nodeId,
    fullName,
    name: authorized.name,
    ownerLogin: authorized.ownerLogin,
    defaultBranch: authorized.defaultBranch,
    visibility: authorized.visibility ?? (authorized.private ? 'private' : 'public'),
    accessStatus: 'ACTIVE',
    lastCommitSha: latestCommit?.sha ?? null,
    lastCommitMessage: latestCommit?.message ?? null,
    lastCommitAt: latestCommit ? new Date() : null,
    connectedAt: new Date(),
    revokedAt: null,
  };

  const existing = await Repository.findOne({ projectId: project._id });
  let repository;
  if (existing) {
    Object.assign(existing, repoData);
    repository = await existing.save();
  } else {
    repository = await Repository.create(repoData);
  }

  await Project.updateOne(
    { _id: project._id },
    {
      $set: {
        repositoryId: repository._id,
        productionBranch,
        runtimeType: null,
        // Detection describes a specific commit. Pointing at new code invalidates
        // whatever was detected before. Uses the shared reset shape so no field
        // is silently dropped back to its schema default.
        detection: DETECTION_RESET,
        configurationVersion: (project.configurationVersion ?? 0) + 1,
      },
    },
  );

  await writeAuditEvent({
    action: 'project.repository_connected',
    outcome: AuditOutcome.SUCCESS,
    actorId: actor.id,
    targetType: 'project',
    targetId: project._id.toString(),
    sourceIp: actor.sourceIp,
    correlationId: actor.correlationId,
    metadata: { fullName, productionBranch },
  });

  // productionBranch is what will be deployed; the repository's own defaultBranch
  // may be a different branch entirely when the owner chose one.
  return { success: true, repository, productionBranch };
}
