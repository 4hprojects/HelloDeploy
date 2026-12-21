import { Deployment, Domain, LifecycleOperation, Project } from '@hellodeploy/database';
import {
  DeploymentStatus,
  DesiredRuntimeState,
  DomainStatus,
  LifecycleAction,
  LifecycleSource,
  RuntimeState,
} from '@hellodeploy/contracts';

import { createDeployment, createProject } from './worker-fixtures.js';

/** A project serving release #1 from container `container-live` on port 10001. */
export async function seedRunningProject({ withCustomDomain = false, ...overrides } = {}) {
  const project = await createProject({
    platformSubdomain: `app-${Date.now() % 100000}`,
    ...overrides,
  });
  const deployment = await createDeployment(project._id, {
    status: DeploymentStatus.HEALTHY,
    activeContainerId: 'container-live',
    containerPort: 10001,
    imageTag: 'img-live',
  });
  await Project.updateOne({ _id: project._id }, { $set: { activeDeploymentId: deployment._id } });
  if (withCustomDomain) {
    await Domain.create({
      projectId: project._id,
      hostnameNormalized: 'www.example.com',
      status: DomainStatus.ACTIVE,
      verificationToken: 'token',
      addedBy: project.ownerId,
    });
  }
  return { project: await Project.findById(project._id).lean(), deployment };
}

/** The same project after a verified pause: no container, port released. */
export async function seedPausedProject(overrides = {}) {
  const { project, deployment } = await seedRunningProject(overrides);
  await Deployment.updateOne(
    { _id: deployment._id },
    { $set: { activeContainerId: null, containerPort: null } },
  );
  await Project.updateOne(
    { _id: project._id },
    {
      $set: {
        'lifecycle.desiredState': DesiredRuntimeState.PAUSED,
        'lifecycle.observedState': RuntimeState.PAUSED,
        'lifecycle.version': 2,
      },
    },
  );
  return { project: await Project.findById(project._id).lean(), deployment };
}

const OBSERVED_FOR = Object.freeze({
  [LifecycleAction.PAUSE]: RuntimeState.PAUSING,
  [LifecycleAction.RESUME]: RuntimeState.RESUMING,
  [LifecycleAction.RESTART]: RuntimeState.RESTARTING,
});

/** Record an operation exactly as the web service accepts one. */
export async function acceptOperation(project, action, extra = {}) {
  const fresh = await Project.findById(project._id).lean();
  const fenceVersion = (fresh.lifecycle?.version ?? 0) + 1;
  const operation = await LifecycleOperation.create({
    projectId: project._id,
    action,
    source: LifecycleSource.OWNER,
    fenceVersion,
    deploymentId: action === LifecycleAction.RESUME ? fresh.activeDeploymentId : null,
    ...extra,
  });
  await Project.updateOne(
    { _id: project._id },
    {
      $set: {
        'lifecycle.version': fenceVersion,
        'lifecycle.pendingOperationId': operation._id,
        'lifecycle.observedState': OBSERVED_FOR[action],
        ...(action === LifecycleAction.PAUSE
          ? { 'lifecycle.desiredState': DesiredRuntimeState.PAUSED }
          : {}),
      },
    },
  );
  return operation;
}

export function jobFor(operation) {
  return {
    data: { operationId: operation._id.toString(), projectId: operation.projectId.toString() },
  };
}
