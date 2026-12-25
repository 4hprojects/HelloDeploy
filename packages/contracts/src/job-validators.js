import { JobType } from './jobs.js';

/**
 * Thrown when a dequeued job's payload doesn't match its contract. The web
 * side builds payloads correctly today, but nothing enforced that at the
 * queue boundary — a bug in an enqueue call, a stale job left over from a
 * schema change, or a future caller could otherwise hand the worker a
 * malformed payload that fails deep inside a handler with a confusing error.
 */
export class JobPayloadValidationError extends Error {
  constructor(jobType, message) {
    super(`Invalid ${jobType} payload: ${message}`);
    this.name = 'JobPayloadValidationError';
    this.code = 'JOB_PAYLOAD_INVALID';
    this.jobType = jobType;
  }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function requireString(data, field, jobType) {
  if (!isNonEmptyString(data[field])) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be a non-empty string.`);
  }
}

function requireBoolean(data, field, jobType) {
  if (typeof data[field] !== 'boolean') {
    throw new JobPayloadValidationError(jobType, `"${field}" must be a boolean.`);
  }
}

function requireNumber(data, field, jobType) {
  if (typeof data[field] !== 'number' || Number.isNaN(data[field])) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be a number.`);
  }
}

function requireObject(data, field, jobType) {
  if (typeof data[field] !== 'object' || data[field] === null || Array.isArray(data[field])) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be an object.`);
  }
}

// A full commit SHA. The worker passes this value straight into `git fetch` and
// `git checkout` argv, where a leading dash would be read as an option — git
// accepts `--upload-pack=<cmd>`, which runs a command. The web side already
// rejects anything else; this is the boundary check that does not depend on it.
const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

function requireCommitSha(data, field, jobType) {
  if (typeof data[field] !== 'string' || !FULL_COMMIT_SHA_PATTERN.test(data[field])) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be a 40-character commit SHA.`);
  }
}

const IMAGE_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;

function requireImageDigest(data, field, jobType) {
  if (typeof data[field] !== 'string' || !IMAGE_DIGEST_PATTERN.test(data[field])) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be a sha256 image digest.`);
  }
}

function requireStringArray(data, field, jobType) {
  if (!Array.isArray(data[field]) || data[field].some((value) => !isNonEmptyString(value))) {
    throw new JobPayloadValidationError(jobType, `"${field}" must be an array of strings.`);
  }
}

const VALIDATORS = {
  [JobType.BUILD_DEPLOYMENT](data) {
    const fields =
      data.version >= 2
        ? ['projectId', 'deploymentId']
        : ['projectId', 'deploymentId', 'repositoryId', 'runtimeType', 'imageTag'];
    for (const field of fields) {
      requireString(data, field, JobType.BUILD_DEPLOYMENT);
    }
    if (!(data.version >= 2) || data.commitSha !== undefined) {
      requireCommitSha(data, 'commitSha', JobType.BUILD_DEPLOYMENT);
    }
  },
  [JobType.ACTIVATE_RELEASE](data) {
    for (const field of ['projectId', 'deploymentId']) {
      requireString(data, field, JobType.ACTIVATE_RELEASE);
    }
    if (data.resourceLimits !== undefined) {
      requireObject(data, 'resourceLimits', JobType.ACTIVATE_RELEASE);
    }
    if (data.version >= 2) {
      requireString(data, 'imageId', JobType.ACTIVATE_RELEASE);
      requireImageDigest(data, 'imageDigest', JobType.ACTIVATE_RELEASE);
      requireNumber(data, 'environmentVersion', JobType.ACTIVATE_RELEASE);
      requireObject(data, 'runtimeSpec', JobType.ACTIVATE_RELEASE);
    }
  },
  [JobType.ROLLBACK_RELEASE](data) {
    for (const field of ['projectId', 'deploymentId', 'sourceDeploymentId']) {
      requireString(data, field, JobType.ROLLBACK_RELEASE);
    }
  },
  [JobType.VERIFY_DOMAIN](data) {
    for (const field of ['domainId', 'projectId', 'hostname']) {
      requireString(data, field, JobType.VERIFY_DOMAIN);
    }
    if (data.version >= 2) {
      requireNumber(data, 'lifecycleVersion', JobType.VERIFY_DOMAIN);
      requireString(data, 'operationId', JobType.VERIFY_DOMAIN);
    }
  },
  [JobType.ACTIVATE_DOMAIN](data) {
    if (data.version !== 2) {
      throw new JobPayloadValidationError(JobType.ACTIVATE_DOMAIN, '"version" must be 2.');
    }
    for (const field of ['domainId', 'projectId', 'hostname', 'operationId']) {
      requireString(data, field, JobType.ACTIVATE_DOMAIN);
    }
    requireNumber(data, 'lifecycleVersion', JobType.ACTIVATE_DOMAIN);
  },
  [JobType.REMOVE_DOMAIN](data) {
    if (data.version !== 2) {
      throw new JobPayloadValidationError(JobType.REMOVE_DOMAIN, '"version" must be 2.');
    }
    for (const field of ['domainId', 'projectId', 'hostname', 'operationId']) {
      requireString(data, field, JobType.REMOVE_DOMAIN);
    }
    requireNumber(data, 'lifecycleVersion', JobType.REMOVE_DOMAIN);
  },
  [JobType.STOP_PROJECT](data) {
    requireString(data, 'projectId', JobType.STOP_PROJECT);
  },
  [JobType.DELETE_PROJECT](data) {
    requireString(data, 'projectId', JobType.DELETE_PROJECT);
    if (data.version >= 2) {
      requireString(data, 'projectSlug', JobType.DELETE_PROJECT);
      requireStringArray(data, 'containerIds', JobType.DELETE_PROJECT);
      requireStringArray(data, 'imageTags', JobType.DELETE_PROJECT);
      if (data.registryImageRefs !== undefined) {
        requireStringArray(data, 'registryImageRefs', JobType.DELETE_PROJECT);
      }
      if (data.customDomainHostnames !== undefined) {
        requireStringArray(data, 'customDomainHostnames', JobType.DELETE_PROJECT);
      }
      if (data.teardownId !== undefined) {
        requireString(data, 'teardownId', JobType.DELETE_PROJECT);
      }
    }
  },
  [JobType.SET_PROJECT_MAINTENANCE](data) {
    requireString(data, 'projectId', JobType.SET_PROJECT_MAINTENANCE);
    requireBoolean(data, 'enabled', JobType.SET_PROJECT_MAINTENANCE);
  },
  [JobType.CLEANUP_RELEASES](data) {
    if (data.projectId !== undefined) {
      requireString(data, 'projectId', JobType.CLEANUP_RELEASES);
    }
    if (data.olderThanMs !== undefined) {
      requireNumber(data, 'olderThanMs', JobType.CLEANUP_RELEASES);
    }
  },
  ...Object.fromEntries(
    [
      JobType.PAUSE_APPLICATION,
      JobType.RESUME_APPLICATION,
      JobType.RESTART_APPLICATION,
      JobType.RESIZE_APPLICATION,
      JobType.RECONCILE_APPLICATION_STATE,
    ].map((jobType) => [
      jobType,
      (data) => {
        if (data.version !== 1) {
          throw new JobPayloadValidationError(jobType, '"version" must be 1.');
        }
        requireString(data, 'projectId', jobType);
        requireString(data, 'operationId', jobType);
      },
    ]),
  ),
  [JobType.SEND_NOTIFICATION](data) {
    if (data.version !== 1) {
      throw new JobPayloadValidationError(JobType.SEND_NOTIFICATION, '"version" must be 1.');
    }
    requireString(data, 'notificationId', JobType.SEND_NOTIFICATION);
    requireString(data, 'correlationId', JobType.SEND_NOTIFICATION);
  },
};

/**
 * Validate a dequeued job's payload against its contract shape.
 * No-op (does not throw) for job types without a registered validator.
 *
 * @param {string} jobType — a `JobType` value
 * @param {object} data — `job.data`
 * @throws {JobPayloadValidationError}
 */
export function validateJobPayload(jobType, data) {
  const validate = VALIDATORS[jobType];
  if (!validate) {
    return;
  }
  if (typeof data !== 'object' || data === null) {
    throw new JobPayloadValidationError(jobType, 'payload must be an object.');
  }
  validate(data);
}
