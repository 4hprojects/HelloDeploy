import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { Deployment, DeploymentEvent, Project, Quota } from '@hellodeploy/database';
import { DeploymentStatus, QuotaScope, RepositorySourceType } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb } from '../helpers/worker-db.js';
import { createProject, createDeployment, createRepository } from '../helpers/worker-fixtures.js';

const { handleBuildDeployment } =
  await import('../../apps/worker/src/jobs/build-deployment.job.js');

/** All boundaries succeed; every call is recorded for behavioral assertions. */
function makeDeps(overrides = {}) {
  const calls = {
    builds: [],
    removedImages: [],
    cleanedWorkspaces: [],
    enqueued: [],
    publicClones: [],
    notifications: [],
    dockerfiles: [],
    dockerignores: [],
    tokenRequests: 0,
  };
  const deps = {
    getInstallationToken: async () => {
      calls.tokenRequests += 1;
      return 'ghs_test-token';
    },
    cloneExactCommit: async () => {},
    clonePublicExactCommit: async (opts) => calls.publicClones.push(opts),
    prepareBuildContext: async () => {},
    resolveBuildProfile: async () => ({ templateVersion: 'legacy', fallbackReason: null }),
    writePlatformDockerignore: async (dir) => calls.dockerignores.push(dir),
    listRootEnvFiles: async () => [],
    getProjectEnvVars: async () => ({}),
    writeDockerfile: async (dir, content) => calls.dockerfiles.push({ dir, content }),
    buildDockerImage: async (opts) => calls.builds.push(opts),
    removeDockerImage: async (tag) => calls.removedImages.push(tag),
    cleanupBuildWorkspace: async (dir) => calls.cleanedWorkspaces.push(dir),
    enqueueActivateRelease: async (payload, jobId) => calls.enqueued.push({ payload, jobId }),
    notifyDeploymentResult: async (input) => calls.notifications.push(input),
    sleep: async () => {},
    ...overrides,
  };
  return { deps, calls };
}

/** Throws a transient-shaped error the given number of times, then succeeds. */
function failTimesThenSucceed(times, errorFactory, onSuccess) {
  let attempts = 0;
  return async (...args) => {
    attempts += 1;
    if (attempts <= times) {
      throw errorFactory();
    }
    return onSuccess?.(...args);
  };
}

function makeJob(project, repo, deployment, extra = {}) {
  return {
    data: {
      projectId: project._id.toString(),
      deploymentId: deployment._id.toString(),
      commitSha: deployment.commitSha,
      repositoryId: repo._id.toString(),
      runtimeType: 'NODEJS',
      imageTag: `hd-${project.slug}-1`,
      correlationId: 'test',
      ...extra,
    },
  };
}

async function seed() {
  const project = await createProject();
  const repo = await createRepository(project._id);
  const deployment = await createDeployment(project._id);
  return { project, repo, deployment };
}

describe('build-deployment job', () => {
  before(async () => {
    await startTestDb();
  });
  after(async () => {
    await stopTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('moves the deployment to DEPLOYING with the image tag on success', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.status, DeploymentStatus.DEPLOYING);
    assert.equal(fresh.imageTag, `hd-${project.slug}-1`);
  });

  it('enqueues activation for the built deployment', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.enqueued[0]?.jobId, `activate-${deployment._id}`);
  });

  // Registry cleanup must not delete a child manifest another release still lists.
  it('records the manifests the pushed image index lists', async () => {
    const { project, repo, deployment: originalDeployment } = await seed();
    await Project.updateOne({ _id: project._id }, { $set: { repositoryId: repo._id } });
    await originalDeployment.deleteOne();
    const deployment = await createDeployment(project._id, {
      configurationSnapshot: {
        schemaVersion: 1,
        buildStrategy: 'legacy_generated',
        runtimeType: 'NODEJS',
        buildConfiguration: { applicationRoot: '.', applicationPort: 3000, healthCheckPath: '/' },
        projectConfigurationVersion: 1,
        environmentVersion: 1,
        sourceCommit: originalDeployment.commitSha,
      },
    });
    const digest = `sha256:${'b'.repeat(64)}`;
    const children = [`sha256:${'c'.repeat(64)}`];
    const { deps } = makeDeps({
      resolveApplicationRoot: async (workDir) => workDir,
      buildExecutor: {
        build: async () => ({ imageRef: digest, imageDigest: digest, childDigests: children }),
      },
    });
    await handleBuildDeployment(
      {
        data: {
          version: 2,
          projectId: project._id.toString(),
          deploymentId: deployment._id.toString(),
          correlationId: 'v2-children-test',
        },
      },
      deps,
    );
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.deepEqual(fresh.imageChildDigests, children);
  });

  it('builds a v2 job only from its stored snapshot and records immutable image identity', async () => {
    const { project, repo, deployment: originalDeployment } = await seed();
    await Project.updateOne(
      { _id: project._id },
      { $set: { repositoryId: repo._id, environmentVersion: 3 } },
    );
    await originalDeployment.deleteOne();
    const deployment = await createDeployment(project._id, {
      configurationSnapshot: {
        schemaVersion: 1,
        buildStrategy: 'legacy_generated',
        runtimeType: 'NODEJS',
        buildConfiguration: {
          applicationRoot: 'apps/web',
          buildCommand: null,
          startCommand: 'node server.js',
          outputDirectory: null,
          applicationPort: 3000,
          healthCheckPath: '/',
        },
        projectConfigurationVersion: 1,
        environmentVersion: 3,
        sourceCommit: originalDeployment.commitSha,
      },
    });
    const digest = `sha256:${'b'.repeat(64)}`;
    const { deps, calls } = makeDeps({
      resolveApplicationRoot: async (workDir, root) => {
        assert.equal(root, 'apps/web');
        return `${workDir}/apps/web`;
      },
      buildExecutor: {
        build: async () => ({ imageRef: digest, imageDigest: digest, durationMs: 10 }),
      },
    });
    await handleBuildDeployment(
      {
        data: {
          version: 2,
          projectId: project._id.toString(),
          deploymentId: deployment._id.toString(),
          correlationId: 'v2-test',
        },
      },
      deps,
    );
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.imageRef, digest);
    assert.equal(fresh.imageDigest, digest);
    assert.equal(calls.enqueued[0].payload.version, 2);
    assert.equal(calls.enqueued[0].payload.imageId, digest);
    assert.equal(calls.enqueued[0].payload.environmentVersion, 3);
  });

  it('cleans up the build workspace on success', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.cleanedWorkspaces.length, 1);
  });

  it('passes noCache through to the docker build', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment, { noCache: true }), deps);
    assert.equal(calls.builds[0]?.noCache, true);
  });

  it('defaults noCache to false when absent from the payload', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.builds[0]?.noCache, false);
  });

  it('keeps the generated template on legacy by default', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.dockerignores.length, 0);
    assert.ok(
      calls.dockerfiles[0].content.indexOf('COPY --chown=node:node . .') <
        calls.dockerfiles[0].content.indexOf('RUN npm ci'),
    );
  });

  it('writes controlled exclusions and dependency-first Node for optimized-v1', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      resolveBuildProfile: async () => ({
        templateVersion: 'optimized-v1',
        fallbackReason: null,
      }),
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.dockerignores.length, 1);
    assert.match(calls.dockerfiles[0].content, /FROM node:22-alpine AS deps/);
    assert.ok(
      calls.dockerfiles[0].content.indexOf('RUN npm ci') <
        calls.dockerfiles[0].content.indexOf('COPY --chown=node:node . .'),
    );
  });

  it('warns which committed env files optimized-v1 excludes from the image', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps({
      resolveBuildProfile: async () => ({ templateVersion: 'optimized-v1', fallbackReason: null }),
      listRootEnvFiles: async () => ['.env', '.env.production'],
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const warning = await DeploymentEvent.findOne({
      deploymentId: deployment._id,
      level: 'WARN',
      messageRedacted: /environment files are excluded/,
    });
    assert.match(warning?.messageRedacted ?? '', /\.env, \.env\.production/);
  });

  it('writes the platform exclusions for legacy static builds', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(
      makeJob(project, repo, deployment, { runtimeType: 'STATIC' }),
      deps,
    );
    assert.equal(calls.dockerignores.length, 1);
  });

  it('warns that legacy Node images include committed env files', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps({ listRootEnvFiles: async () => ['.env'] });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const warning = await DeploymentEvent.findOne({
      deploymentId: deployment._id,
      level: 'WARN',
      messageRedacted: /environment files are included in the image/,
    });
    assert.match(warning?.messageRedacted ?? '', /: \.env\./);
  });

  it('does not claim legacy React images ship committed env files', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps({ listRootEnvFiles: async () => ['.env'] });
    await handleBuildDeployment(makeJob(project, repo, deployment, { runtimeType: 'REACT' }), deps);
    const warning = await DeploymentEvent.findOne({
      deploymentId: deployment._id,
      messageRedacted: /environment files are/,
    });
    assert.equal(warning, null);
  });

  it('passes a public environment variable to the docker build', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      getProjectEnvVars: async () => ({ NEXT_PUBLIC_APP_NAME: 'HelloPera' }),
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.builds[0]?.buildArgs, { NEXT_PUBLIC_APP_NAME: 'HelloPera' });
  });

  it('withholds a private environment variable from the docker build', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      getProjectEnvVars: async () => ({ RESEND_API_KEY: 'private' }),
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.builds[0]?.buildArgs, {});
  });

  it('marks BUILD_FAILED and removes the partial image when the build throws', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      buildDockerImage: async () => {
        throw new Error('compile error');
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.status, DeploymentStatus.FAILED);
    assert.equal(fresh.failureCode, 'BUILD_FAILED');
    assert.deepEqual(calls.removedImages, [`hd-${project.slug}-1`]);
  });

  it('marks ACTIVATION_ENQUEUE_FAILED when activation cannot be queued', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps({
      enqueueActivateRelease: async () => {
        throw new Error('queue not initialized');
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'ACTIVATION_ENQUEUE_FAILED');
  });

  it('removes the built image when activation cannot be queued', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      enqueueActivateRelease: async () => {
        throw new Error('queue not initialized');
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.removedImages, [`hd-${project.slug}-1`]);
  });

  it('sends per-deployment resource limits in the activation payload', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.enqueued[0]?.payload.resourceLimits, {
      memoryMb: 256,
      cpuCores: 0.25,
      pidsLimit: 100,
    });
  });

  it('sends the project quota memory and CPU in the activation payload', async () => {
    const { project, repo, deployment } = await seed();
    await Quota.create({
      scopeType: QuotaScope.PROJECT,
      scopeId: project._id,
      memoryMb: 512,
      cpuCores: 1,
    });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.enqueued[0]?.payload.resourceLimits, {
      memoryMb: 512,
      cpuCores: 1,
      pidsLimit: 100,
    });
  });

  it('never sends a zero memory limit, which Docker reads as unlimited', async () => {
    const { project, repo, deployment } = await seed();
    await Quota.create({ scopeType: QuotaScope.PROJECT, scopeId: project._id, memoryMb: 0 });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.enqueued[0]?.payload.resourceLimits.memoryMb, 128);
  });

  it('builds with the project quota build timeout', async () => {
    const { project, repo, deployment } = await seed();
    await Quota.create({
      scopeType: QuotaScope.PROJECT,
      scopeId: project._id,
      buildTimeoutSeconds: 120,
    });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.builds[0]?.buildTimeoutMs, 120_000);
  });

  it('checks the build context against the project build source size quota', async () => {
    const { project, repo, deployment } = await seed();
    await Quota.create({ scopeType: QuotaScope.PROJECT, scopeId: project._id, buildContextMb: 50 });
    const limits = [];
    const { deps } = makeDeps({
      prepareBuildContext: async (_dir, options = {}) => limits.push(options.maxBytes),
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(limits[0], 50 * 1024 * 1024);
  });

  it('checks the build context against the 500 MB default without an override', async () => {
    const { project, repo, deployment } = await seed();
    const limits = [];
    const { deps } = makeDeps({
      prepareBuildContext: async (_dir, options = {}) => limits.push(options.maxBytes),
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(limits[0], 500 * 1024 * 1024);
  });

  it('caps the build timeout at the host BUILD_TIMEOUT_MS ceiling', async () => {
    const { project, repo, deployment } = await seed();
    await Quota.create({
      scopeType: QuotaScope.PROJECT,
      scopeId: project._id,
      buildTimeoutSeconds: 99_999,
    });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.builds[0]?.buildTimeoutMs, 600_000);
  });

  it('marks CLONE_FAILED and never builds when the clone throws', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      cloneExactCommit: async () => {
        throw new Error('commit not found');
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'CLONE_FAILED');
    assert.equal(calls.builds.length, 0);
  });

  it('marks BUILD_WORKSPACE_FAILED when the workspace cannot be created', async () => {
    const { project, repo, deployment } = await seed();
    const { deps } = makeDeps({
      cloneExactCommit: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'BUILD_WORKSPACE_FAILED');
  });

  it('notifies for clone, validation, build, and activation-enqueue failures', async () => {
    const cases = [
      ['CLONE_FAILED', { cloneExactCommit: async () => Promise.reject(new Error('clone')) }],
      [
        'BUILD_CONTEXT_INVALID',
        { prepareBuildContext: async () => Promise.reject(new Error('context')) },
      ],
      ['BUILD_FAILED', { getProjectEnvVars: async () => Promise.reject(new Error('environment')) }],
      [
        'DOCKERFILE_GENERATION_FAILED',
        { writeDockerfile: async () => Promise.reject(new Error('dockerfile')) },
      ],
      ['BUILD_FAILED', { buildDockerImage: async () => Promise.reject(new Error('build')) }],
      [
        'ACTIVATION_ENQUEUE_FAILED',
        { enqueueActivateRelease: async () => Promise.reject(new Error('queue')) },
      ],
    ];

    for (const [failureCode, override] of cases) {
      await clearTestDb();
      const { project, repo, deployment } = await seed();
      const { deps, calls } = makeDeps(override);
      await handleBuildDeployment(makeJob(project, repo, deployment), deps);
      assert.equal(calls.notifications.length, 1, failureCode);
      assert.equal(calls.notifications[0].failureCode, failureCode);
      assert.equal(calls.notifications[0].status, DeploymentStatus.FAILED);
      assert.equal(calls.notifications[0].notificationPreference, project.notificationPreference);
    }
  });

  it('skips the build when the deployment is cancelled during the clone', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      cloneExactCommit: async () => {
        await Deployment.updateOne(
          { _id: deployment._id },
          { $set: { status: DeploymentStatus.CANCELLED } },
        );
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.builds.length, 0);
  });

  it('does not queue activation when the deployment is cancelled during the build', async () => {
    const { project, repo, deployment } = await seed();
    const { deps, calls } = makeDeps({
      buildDockerImage: async () => {
        await Deployment.updateOne(
          { _id: deployment._id },
          { $set: { status: DeploymentStatus.CANCELLED } },
        );
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.deepEqual(calls.enqueued, []);
  });

  it('logs that a public clone was served from the source cache', async () => {
    const { project, deployment } = await seed();
    const repo = await createRepository(project._id, {
      sourceType: RepositorySourceType.PUBLIC_GIT,
      provider: 'GITHUB',
      installationId: null,
      githubRepoId: null,
      nodeId: null,
      canonicalCloneUrl: 'https://github.com/owner/repo.git',
      visibility: 'public',
    });
    const { deps } = makeDeps({ clonePublicExactCommit: async () => ({ cached: true, bytes: 1 }) });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const line = await DeploymentEvent.findOne({
      deploymentId: deployment._id,
      messageRedacted: /^Used cached source archive for /,
    });
    assert.ok(line);
  });

  it('clones public sources without requesting an installation token', async () => {
    const { project, deployment } = await seed();
    const repo = await createRepository(project._id, {
      sourceType: RepositorySourceType.PUBLIC_GIT,
      provider: 'GITHUB',
      installationId: null,
      githubRepoId: null,
      nodeId: null,
      canonicalCloneUrl: 'https://github.com/owner/repo.git',
      visibility: 'public',
    });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    assert.equal(calls.tokenRequests, 0);
    assert.equal(calls.publicClones.length, 1);
    assert.equal(calls.publicClones[0].repoName, 'repo');
  });

  it('clones the repository recorded in the snapshot, not one connected later', async () => {
    const { project, deployment: originalDeployment } = await seed();
    await originalDeployment.deleteOne();
    const publicRepo = (projectId, name) =>
      createRepository(projectId, {
        sourceType: RepositorySourceType.PUBLIC_GIT,
        provider: 'GITHUB',
        installationId: null,
        githubRepoId: null,
        nodeId: null,
        name,
        fullName: `owner/${name}`,
        canonicalCloneUrl: `https://github.com/owner/${name}.git`,
        visibility: 'public',
      });
    const queuedRepo = await publicRepo(project._id, 'queued-repo');
    const laterRepo = await publicRepo(project._id, 'later-repo');
    await Project.updateOne({ _id: project._id }, { $set: { repositoryId: laterRepo._id } });
    const deployment = await createDeployment(project._id, {
      configurationSnapshot: {
        schemaVersion: 1,
        buildStrategy: 'legacy_generated',
        runtimeType: 'NODEJS',
        buildConfiguration: { applicationRoot: '.', startCommand: 'node server.js' },
        projectConfigurationVersion: 1,
        environmentVersion: 1,
        sourceCommit: 'a'.repeat(40),
        sourceRepositoryId: queuedRepo._id,
      },
    });
    const { deps, calls } = makeDeps({
      buildExecutor: {
        build: async () => ({
          imageRef: `sha256:${'d'.repeat(64)}`,
          imageDigest: `sha256:${'d'.repeat(64)}`,
        }),
      },
    });
    await handleBuildDeployment(
      {
        data: {
          version: 2,
          projectId: project._id.toString(),
          deploymentId: deployment._id.toString(),
          correlationId: 'repo-identity',
        },
      },
      deps,
    );
    assert.equal(calls.publicClones[0]?.repoName, 'queued-repo');
  });

  it('marks REPO_ACCESS_REVOKED when the repository is revoked', async () => {
    const { project, deployment } = await seed();
    const revokedRepo = await createRepository(project._id, {
      accessStatus: 'REVOKED',
      githubRepoId: 999,
      nodeId: 'R_revoked',
    });
    const { deps } = makeDeps();
    await handleBuildDeployment(makeJob(project, revokedRepo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'REPO_ACCESS_REVOKED');
  });

  it('retries a transient clone timeout and succeeds without failing the deployment', async () => {
    const { project, repo, deployment } = await seed();
    const cloneExactCommit = failTimesThenSucceed(1, () => {
      const err = new Error('git operation timed out');
      return err;
    });
    const { deps } = makeDeps({ cloneExactCommit });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.status, DeploymentStatus.DEPLOYING);
  });

  it('does not retry a non-transient clone error', async () => {
    const { project, repo, deployment } = await seed();
    let calls = 0;
    const { deps } = makeDeps({
      cloneExactCommit: async () => {
        calls += 1;
        throw new Error('commit not found');
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'CLONE_FAILED');
    assert.equal(calls, 1);
  });

  it('marks CLONE_FAILED once transient retries are exhausted', async () => {
    const { project, repo, deployment } = await seed();
    let calls = 0;
    const { deps } = makeDeps({
      cloneExactCommit: async () => {
        calls += 1;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      },
    });
    await handleBuildDeployment(makeJob(project, repo, deployment), deps);
    const fresh = await Deployment.findById(deployment._id).lean();
    assert.equal(fresh.failureCode, 'CLONE_FAILED');
    assert.equal(calls, 3);
  });

  it('skips deployments that are no longer QUEUED', async () => {
    const { project, repo } = await seed();
    const cancelled = await createDeployment(project._id, {
      sequenceNumber: 2,
      status: DeploymentStatus.CANCELLED,
    });
    const { deps, calls } = makeDeps();
    await handleBuildDeployment(makeJob(project, repo, cancelled), deps);
    const fresh = await Deployment.findById(cancelled._id).lean();
    assert.equal(fresh.status, DeploymentStatus.CANCELLED);
    assert.equal(calls.builds.length, 0);
  });
});
