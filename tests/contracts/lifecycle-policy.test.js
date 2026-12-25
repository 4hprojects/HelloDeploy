import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DesiredRuntimeState,
  LifecycleErrorCode,
  ProjectRole,
  ProjectStatus,
  RuntimeState,
  getDeploymentRefusal,
  getLifecycleActionAvailability,
  isProjectFreezeActive,
  resolveProjectRuntimeState,
  sanitizeLifecycleReason,
} from '@hellodeploy/contracts';

const running = Object.freeze({
  status: ProjectStatus.ACTIVE,
  activeDeploymentId: 'dep-1',
  lifecycle: { desiredState: DesiredRuntimeState.RUNNING, observedState: null, version: 1 },
  deploymentFreeze: { enabled: false },
});

function paused(overrides = {}) {
  return {
    ...running,
    lifecycle: {
      desiredState: DesiredRuntimeState.PAUSED,
      observedState: RuntimeState.PAUSED,
      version: 2,
    },
    ...overrides,
  };
}

const owner = { role: ProjectRole.OWNER };

describe('resolveProjectRuntimeState precedence', () => {
  it('reports ARCHIVED over a voluntary pause', () => {
    assert.equal(
      resolveProjectRuntimeState(paused({ status: ProjectStatus.ARCHIVED })),
      RuntimeState.ARCHIVED,
    );
  });

  it('reports SUSPENDED over a voluntary pause', () => {
    assert.equal(
      resolveProjectRuntimeState(paused({ status: ProjectStatus.SUSPENDED })),
      RuntimeState.SUSPENDED,
    );
  });

  it('reports PAUSING until the worker verifies the pause', () => {
    const project = paused();
    project.lifecycle.observedState = null;
    assert.equal(resolveProjectRuntimeState(project), RuntimeState.PAUSING);
  });

  it('reports PAUSED once verified', () => {
    assert.equal(resolveProjectRuntimeState(paused()), RuntimeState.PAUSED);
  });

  it('reports RESUMING while a resume is in flight', () => {
    const project = paused();
    project.lifecycle.observedState = RuntimeState.RESUMING;
    assert.equal(resolveProjectRuntimeState(project), RuntimeState.RESUMING);
  });

  it('reads a legacy project without lifecycle fields as RUNNING', () => {
    assert.equal(
      resolveProjectRuntimeState({ status: ProjectStatus.ACTIVE, activeDeploymentId: 'dep-1' }),
      RuntimeState.RUNNING,
    );
  });

  it('reads a legacy project without a release as NOT_DEPLOYED', () => {
    assert.equal(
      resolveProjectRuntimeState({ status: ProjectStatus.ACTIVE, activeDeploymentId: null }),
      RuntimeState.NOT_DEPLOYED,
    );
  });
});

describe('getDeploymentRefusal', () => {
  it('allows a running unfrozen project', () => {
    assert.equal(getDeploymentRefusal(running), null);
  });

  it('refuses a paused project with PAUSED', () => {
    assert.equal(getDeploymentRefusal(paused()).code, LifecycleErrorCode.PAUSED);
  });

  it('lets an explicit resume-with-deploy through a pause', () => {
    assert.equal(getDeploymentRefusal(paused(), { allowPaused: true }), null);
  });

  it('still refuses an explicit resume-with-deploy while frozen', () => {
    const project = paused({ deploymentFreeze: { enabled: true } });
    assert.equal(
      getDeploymentRefusal(project, { allowPaused: true }).code,
      LifecycleErrorCode.FROZEN,
    );
  });

  it('refuses a frozen project with FROZEN', () => {
    assert.equal(
      getDeploymentRefusal({ ...running, deploymentFreeze: { enabled: true } }).code,
      LifecycleErrorCode.FROZEN,
    );
  });

  it('ignores an expired project freeze', () => {
    const project = {
      ...running,
      deploymentFreeze: { enabled: true, expiresAt: new Date('2026-01-01T00:00:00Z') },
    };
    assert.equal(getDeploymentRefusal(project, { now: new Date('2026-02-01T00:00:00Z') }), null);
  });

  it('refuses under a platform freeze with PLATFORM_FROZEN', () => {
    assert.equal(
      getDeploymentRefusal(running, { platformFreeze: { enabled: true } }).code,
      LifecycleErrorCode.PLATFORM_FROZEN,
    );
  });

  it('reports the project freeze before the platform freeze', () => {
    assert.equal(
      getDeploymentRefusal(
        { ...running, deploymentFreeze: { enabled: true } },
        { platformFreeze: { enabled: true } },
      ).code,
      LifecycleErrorCode.FROZEN,
    );
  });
});

describe('getLifecycleActionAvailability', () => {
  it('lets the owner pause a running app', () => {
    assert.equal(getLifecycleActionAvailability(running, owner).pause.allowed, true);
  });

  it('refuses pause to a maintainer', () => {
    assert.equal(
      getLifecycleActionAvailability(running, { role: ProjectRole.MAINTAINER }).pause.code,
      LifecycleErrorCode.FORBIDDEN,
    );
  });

  it('refuses every lifecycle action to a viewer', () => {
    const availability = getLifecycleActionAvailability(running, { role: ProjectRole.VIEWER });
    assert.deepEqual(
      ['pause', 'resume', 'restart', 'freeze', 'unfreeze'].map((key) => availability[key].allowed),
      [false, false, false, false, false],
    );
  });

  it('lets a maintainer restart a running app', () => {
    assert.equal(
      getLifecycleActionAvailability(running, { role: ProjectRole.MAINTAINER }).restart.allowed,
      true,
    );
  });

  it('lets a platform admin pause without a membership', () => {
    assert.equal(
      getLifecycleActionAvailability(running, { isPlatformAdmin: true }).pause.allowed,
      true,
    );
  });

  it('refuses the owner resuming an admin-suspended project', () => {
    assert.equal(
      getLifecycleActionAvailability(paused({ status: ProjectStatus.SUSPENDED }), owner).resume
        .code,
      LifecycleErrorCode.ADMIN_SUSPENDED,
    );
  });

  it('refuses pause while another operation is pending', () => {
    const project = { ...running, lifecycle: { ...running.lifecycle, pendingOperationId: 'op' } };
    assert.equal(
      getLifecycleActionAvailability(project, owner).pause.code,
      LifecycleErrorCode.OPERATION_CONFLICT,
    );
  });

  it('refuses restart while paused', () => {
    assert.equal(
      getLifecycleActionAvailability(paused(), owner).restart.code,
      LifecycleErrorCode.PAUSED,
    );
  });

  it('refuses pause for a project never deployed', () => {
    assert.equal(
      getLifecycleActionAvailability({ ...running, activeDeploymentId: null }, owner).pause.code,
      LifecycleErrorCode.NOT_DEPLOYED,
    );
  });

  it('lets the owner resume a paused app with a retained release', () => {
    assert.equal(getLifecycleActionAvailability(paused(), owner).resume.allowed, true);
  });

  it('refuses resume when no release is retained', () => {
    assert.equal(
      getLifecycleActionAvailability(paused({ activeDeploymentId: null }), owner).resume.code,
      LifecycleErrorCode.RELEASE_MISSING,
    );
  });

  it('lets the owner freeze a paused project', () => {
    assert.equal(getLifecycleActionAvailability(paused(), owner).freeze.allowed, true);
  });

  it('refuses freeze on an archived project', () => {
    assert.equal(
      getLifecycleActionAvailability({ ...running, status: ProjectStatus.ARCHIVED }, owner).freeze
        .code,
      LifecycleErrorCode.ARCHIVED,
    );
  });
});

describe('isProjectFreezeActive', () => {
  it('is active with no expiry', () => {
    assert.equal(isProjectFreezeActive({ deploymentFreeze: { enabled: true } }), true);
  });
});

describe('sanitizeLifecycleReason', () => {
  it('strips control characters and trims', () => {
    assert.equal(sanitizeLifecycleReason('  budget\n\u0007review '), 'budget review');
  });

  it('caps the length at 300 characters', () => {
    assert.equal(sanitizeLifecycleReason('x'.repeat(400)).length, 300);
  });

  it('returns null for blank input', () => {
    assert.equal(sanitizeLifecycleReason('   '), null);
  });
});

describe('retrying an unfinished pause', () => {
  it('lets the owner pause again after a pause failed to route', () => {
    const project = paused();
    project.lifecycle.observedState = RuntimeState.RUNNING;
    assert.equal(getLifecycleActionAvailability(project, owner).pause.allowed, true);
  });
});

describe('resize availability', () => {
  const admin = { isPlatformAdmin: true };

  it('lets a platform admin resize a running app', () => {
    assert.equal(getLifecycleActionAvailability(running, admin).resize.allowed, true);
  });

  it('refuses the project owner', () => {
    assert.equal(
      getLifecycleActionAvailability(running, owner).resize.code,
      LifecycleErrorCode.FORBIDDEN,
    );
  });

  it('refuses a paused app, whose new size applies on resume', () => {
    assert.equal(
      getLifecycleActionAvailability(paused(), admin).resize.code,
      LifecycleErrorCode.PAUSED,
    );
  });

  it('refuses a project with no release', () => {
    assert.equal(
      getLifecycleActionAvailability({ ...running, activeDeploymentId: null }, admin).resize.code,
      LifecycleErrorCode.NOT_DEPLOYED,
    );
  });
});
