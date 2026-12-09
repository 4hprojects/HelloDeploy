import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DetectionStatus, RuntimeType } from '@hellodeploy/contracts';

import { assessInitialApprovalReadiness } from '../../apps/web/src/services/approval-readiness.service.js';

const COMMIT_SHA = 'a'.repeat(40);

function readinessFor(runtimeType, buildStrategy, applicationPort = 8080) {
  const repositoryId = 'b'.repeat(24);
  return assessInitialApprovalReadiness({
    project: {
      repositoryId,
      productionBranch: 'main',
      runtimeType,
      buildStrategy,
      deploymentMode: 'MANUAL',
      buildConfiguration: { applicationPort, healthCheckPath: '/actuator/health' },
      detection: {
        status: DetectionStatus.READY,
        checkedCommitSha: COMMIT_SHA,
        issues: [],
        requiredEnvironmentVariables: [],
      },
    },
    repository: { _id: repositoryId, accessStatus: 'ACTIVE', lastCommitSha: COMMIT_SHA },
    configuredEnvironmentVariables: [],
  });
}

describe('multi-runtime approval readiness', () => {
  for (const [runtimeType, buildStrategy] of [
    [RuntimeType.PYTHON, 'python_flask_v1'],
    [RuntimeType.PHP, 'php_plain_v1'],
    [RuntimeType.JAVA, 'java_maven_v1'],
  ]) {
    it(`accepts a complete ${runtimeType} versioned build configuration`, () => {
      const readiness = readinessFor(runtimeType, buildStrategy);

      assert.equal(readiness.isReady, true);
      assert.equal(
        readiness.findings.find((finding) => finding.code === 'supported_runtime')?.status,
        'PASS',
      );
      assert.equal(
        readiness.findings.find((finding) => finding.code === 'runtime_configuration')?.status,
        'PASS',
      );
    });
  }

  it('blocks a Java runtime paired with the wrong build strategy', () => {
    const readiness = readinessFor(RuntimeType.JAVA, 'python_flask_v1');

    assert.equal(
      readiness.findings.find((finding) => finding.code === 'runtime_configuration')?.status,
      'BLOCKING',
    );
  });
});
