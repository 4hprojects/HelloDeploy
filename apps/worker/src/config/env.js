import 'dotenv/config';
import { accessSync, constants as fsConstants } from 'node:fs';
import { isIP } from 'node:net';
import {
  assertAllOrNoneEnvironment,
  assertProductionSecrets,
  parseHostnameEnv,
  parseIntegerEnv,
  required,
  optional,
  ConfigurationError,
  isValidNonproductionEnvironmentId,
  isPilotStrategyEnabledFor,
  isIsolatedBuilderEndpoint,
} from '@hellodeploy/contracts';
import { resolveRedisConnectionConfig } from '@hellodeploy/queue';
import {
  ImageTemplateVersion,
  parseImageTemplateVersion,
  parseOptimizedProjectIds,
} from '../deployment/template-policy.js';

const nodeEnv = optional('NODE_ENV', 'development');
const production = nodeEnv === 'production';
const redisUrl = optional('REDIS_URL', '');
const redisPort = redisUrl
  ? 6379
  : parseIntegerEnv('REDIS_PORT', optional('REDIS_PORT', '6379'), {
      min: 1,
      max: 65535,
    });
const redisConfig = resolveRedisConnectionConfig({
  url: redisUrl,
  host: optional('REDIS_HOST', '127.0.0.1'),
  port: redisPort,
  password: optional('REDIS_PASSWORD', undefined),
  production,
});
const workerConcurrency = parseIntegerEnv(
  'WORKER_CONCURRENCY',
  optional('WORKER_CONCURRENCY', '1'),
  { min: 1, max: 32 },
);
const notificationWorkerConcurrency = parseIntegerEnv(
  'NOTIFICATION_WORKER_CONCURRENCY',
  optional('NOTIFICATION_WORKER_CONCURRENCY', '4'),
  { min: 1, max: 32 },
);
const buildTimeoutMs = parseIntegerEnv('BUILD_TIMEOUT_MS', optional('BUILD_TIMEOUT_MS', '600000'), {
  min: 1000,
  max: 86400000,
});
const buildMemoryMb = parseIntegerEnv('BUILD_MEMORY_MB', optional('BUILD_MEMORY_MB', '1024'), {
  min: 256,
  max: 65536,
});
// Builder names reach `docker buildx` argv; keep them to Docker's own charset.
const BUILD_BUILDER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const buildBuilderName = optional('BUILD_BUILDER_NAME', '').trim() || null;
if (buildBuilderName && !BUILD_BUILDER_NAME_PATTERN.test(buildBuilderName)) {
  throw new ConfigurationError(
    'BUILD_BUILDER_NAME must be 1-63 lowercase letters, digits, hyphens, or underscores.',
  );
}
// Docker copies the host's upstream resolvers into the builder once, at start,
// so a dead ISP resolver breaks every image pull; pinned servers avoid that.
const buildDnsServers = optional('BUILD_DNS_SERVERS', '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
if (buildDnsServers.some((value) => isIP(value) === 0)) {
  throw new ConfigurationError('BUILD_DNS_SERVERS must be a comma-separated list of IP addresses.');
}
const userImageTemplateVersion = parseImageTemplateVersion(
  optional('USER_IMAGE_TEMPLATE_VERSION', ImageTemplateVersion.LEGACY),
);
const userImageOptimizedProjectIds = parseOptimizedProjectIds(
  optional('USER_IMAGE_OPTIMIZED_PROJECT_IDS', ''),
);
const buildExecutor = optional('BUILD_EXECUTOR', 'local');
if (!['local', 'remote-buildkit'].includes(buildExecutor)) {
  throw new ConfigurationError('BUILD_EXECUTOR must be local or remote-buildkit.');
}
const nonproductionEnvironmentId =
  optional('HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID', '').trim() || null;
if (nonproductionEnvironmentId && !isValidNonproductionEnvironmentId(nonproductionEnvironmentId)) {
  throw new ConfigurationError(
    'HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID must be 8-128 letters, digits, hyphens, or underscores and start with a letter or digit.',
  );
}
// A production worker carrying a pilot id would register a fresh production
// database as nonproduction and then refuse the real marker on later starts.
if (nonproductionEnvironmentId && production) {
  throw new ConfigurationError(
    'HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID must not be set when NODE_ENV=production.',
  );
}
const userImageRegistry = optional('USER_IMAGE_REGISTRY', '').replace(/\/$/, '').toLowerCase();
if (userImageRegistry && !/^ghcr\.io\/[a-z0-9_.-]+\/[a-z0-9_./-]+$/.test(userImageRegistry)) {
  throw new ConfigurationError('USER_IMAGE_REGISTRY must be a lowercase GHCR image prefix.');
}
const registryManifestDeleteEnabled =
  optional('REGISTRY_MANIFEST_DELETE_ENABLED', 'false') === 'true';
const registryDeleteApi = optional('REGISTRY_DELETE_API', 'oci');
if (!['oci', 'github-packages'].includes(registryDeleteApi)) {
  throw new ConfigurationError('REGISTRY_DELETE_API must be oci or github-packages.');
}
const ghcrPackagesOwnerType = optional('GHCR_PACKAGES_OWNER_TYPE', 'org');
if (!['org', 'user'].includes(ghcrPackagesOwnerType)) {
  throw new ConfigurationError('GHCR_PACKAGES_OWNER_TYPE must be org or user.');
}
const ghcrPackagesTokenPath = optional('GHCR_PACKAGES_TOKEN_PATH', '');
// The token is read from a worker-only file at each call, so it never sits in
// the environment that build and Docker child processes inherit.
if (registryDeleteApi === 'github-packages') {
  try {
    accessSync(ghcrPackagesTokenPath, fsConstants.R_OK);
  } catch {
    throw new ConfigurationError(
      'REGISTRY_DELETE_API=github-packages requires GHCR_PACKAGES_TOKEN_PATH to reference a readable file.',
    );
  }
}

// The on-demand builder that administrators start and stop. It is a second,
// separate build path: legacy Node builds keep BUILD_EXECUTOR and its builder.
const builderControlEnabled = optional('BUILDER_CONTROL_ENABLED', 'false') === 'true';
const builderControlBuildxName = optional('BUILDER_CONTROL_BUILDX_NAME', '').trim() || null;
const builderControlEndpoint = optional('BUILDER_CONTROL_ENDPOINT', '').trim() || null;
const builderControlUnit = optional('BUILDER_CONTROL_UNIT', 'hellodeploy-buildkitd.service');
const builderControlStorePath = optional(
  'BUILDER_CONTROL_STORE_PATH',
  '/var/lib/hellodeploy-builder',
);
if (builderControlEnabled) {
  if (!builderControlBuildxName || !BUILD_BUILDER_NAME_PATTERN.test(builderControlBuildxName)) {
    throw new ConfigurationError(
      'BUILDER_CONTROL_ENABLED requires BUILDER_CONTROL_BUILDX_NAME (1-63 lowercase letters, digits, hyphens, or underscores).',
    );
  }
  if (builderControlBuildxName === buildBuilderName) {
    throw new ConfigurationError(
      'BUILDER_CONTROL_BUILDX_NAME must differ from BUILD_BUILDER_NAME, which legacy builds use.',
    );
  }
  if (!isIsolatedBuilderEndpoint(builderControlEndpoint)) {
    throw new ConfigurationError(
      'BUILDER_CONTROL_ENDPOINT must be a unix:// or tcp:// BuildKit address that is not the Docker daemon socket.',
    );
  }
  if (!/^hellodeploy-[a-z0-9-]{1,48}\.service$/.test(builderControlUnit)) {
    throw new ConfigurationError(
      'BUILDER_CONTROL_UNIT must name a hellodeploy-*.service systemd unit.',
    );
  }
  if (!builderControlStorePath.startsWith('/')) {
    throw new ConfigurationError('BUILDER_CONTROL_STORE_PATH must be an absolute path.');
  }
  if (buildExecutor === 'remote-buildkit') {
    throw new ConfigurationError(
      'BUILDER_CONTROL_ENABLED and BUILD_EXECUTOR=remote-buildkit are separate build paths; set only one.',
    );
  }
  if (!userImageRegistry || !registryManifestDeleteEnabled) {
    throw new ConfigurationError(
      'BUILDER_CONTROL_ENABLED requires USER_IMAGE_REGISTRY and REGISTRY_MANIFEST_DELETE_ENABLED=true.',
    );
  }
  if (workerConcurrency !== 1) {
    throw new ConfigurationError('BUILDER_CONTROL_ENABLED requires WORKER_CONCURRENCY=1.');
  }
}

// Each multi-runtime pilot builds only on an isolated builder (the remote
// executor or the on-demand builder), keeps registry cleanup on, serves an
// explicit allowlist, and runs one job at a time.
function parsePilotFlag(prefix) {
  const flagName = `${prefix}_ENABLED`;
  const allowlistName = `${prefix}_PROJECT_IDS`;
  const enabled = optional(flagName, 'false') === 'true';
  const projectIds = new Set(parseOptimizedProjectIds(optional(allowlistName, ''), allowlistName));
  if (!enabled) {
    return { enabled, projectIds };
  }
  const hasIsolatedBuilder =
    (buildExecutor === 'remote-buildkit' && buildBuilderName) || builderControlEnabled;
  if (!hasIsolatedBuilder || !userImageRegistry || !registryManifestDeleteEnabled) {
    throw new ConfigurationError(
      `${flagName} requires remote-buildkit (or BUILDER_CONTROL_ENABLED), BUILD_BUILDER_NAME, USER_IMAGE_REGISTRY, and REGISTRY_MANIFEST_DELETE_ENABLED=true.`,
    );
  }
  if (projectIds.size === 0) {
    throw new ConfigurationError(`${flagName} requires a non-empty ${allowlistName} allowlist.`);
  }
  if (workerConcurrency !== 1) {
    throw new ConfigurationError(`${flagName} initially requires WORKER_CONCURRENCY=1.`);
  }
  return { enabled, projectIds };
}
const nextPilot = parsePilotFlag('MULTIRUNTIME_NEXT_V1');
const pythonPilot = parsePilotFlag('MULTIRUNTIME_PYTHON_V1');
const phpPilot = parsePilotFlag('MULTIRUNTIME_PHP_V1');
const javaPilot = parsePilotFlag('MULTIRUNTIME_JAVA_V1');
const dockerfilePilot = parsePilotFlag('MULTIRUNTIME_DOCKERFILE_V1');
const ociPilot = parsePilotFlag('MULTIRUNTIME_OCI_V1');
const imageScanner = optional('IMAGE_SCANNER', 'none');
if (!['none', 'trivy'].includes(imageScanner)) {
  throw new ConfigurationError('IMAGE_SCANNER must be none or trivy.');
}
// The same-host builder shares this server's kernel, so owner-supplied images
// stay off while it is in use.
if (builderControlEnabled && (dockerfilePilot.enabled || ociPilot.enabled)) {
  throw new ConfigurationError(
    'BUILDER_CONTROL_ENABLED must not be combined with MULTIRUNTIME_DOCKERFILE_V1_ENABLED or MULTIRUNTIME_OCI_V1_ENABLED.',
  );
}
// Owner-supplied images are only allowed with scanning in the pipeline.
if ((dockerfilePilot.enabled || ociPilot.enabled) && imageScanner !== 'trivy') {
  throw new ConfigurationError(
    'MULTIRUNTIME_DOCKERFILE_V1_ENABLED and MULTIRUNTIME_OCI_V1_ENABLED require IMAGE_SCANNER=trivy.',
  );
}
const customImageMaxMb = parseIntegerEnv(
  'CUSTOM_IMAGE_MAX_MB',
  optional('CUSTOM_IMAGE_MAX_MB', '2048'),
  { min: 64, max: 20480 },
);
const runtimeMemoryMb = parseIntegerEnv('RUNTIME_MEMORY_MB', optional('RUNTIME_MEMORY_MB', '256'), {
  min: 128,
  max: 32768,
});
// Seconds Docker waits after SIGTERM before SIGKILL, so an app can finish in-flight requests.
const containerStopGraceSeconds = parseIntegerEnv(
  'CONTAINER_STOP_GRACE_SECONDS',
  optional('CONTAINER_STOP_GRACE_SECONDS', '30'),
  { min: 1, max: 300 },
);
const observabilityTrafficPort = parseIntegerEnv(
  'OBSERVABILITY_TRAFFIC_PORT',
  optional('OBSERVABILITY_TRAFFIC_PORT', '5514'),
  { min: 1024, max: 65535 },
);
const observabilityMinFreeMb = parseIntegerEnv(
  'OBSERVABILITY_HISTORY_MIN_FREE_MB',
  optional('OBSERVABILITY_HISTORY_MIN_FREE_MB', '1024'),
  { min: 64, max: 1_048_576 },
);
const helperTimeoutMs = parseIntegerEnv(
  'NGINX_HELPER_TIMEOUT_MS',
  optional('NGINX_HELPER_TIMEOUT_MS', '15000'),
  { min: 1000, max: 60000 },
);
const portRangeStart = parseIntegerEnv('PORT_RANGE_START', optional('PORT_RANGE_START', '10000'), {
  min: 1024,
  max: 65535,
});
const portRangeEnd = parseIntegerEnv('PORT_RANGE_END', optional('PORT_RANGE_END', '19999'), {
  min: 1024,
  max: 65535,
});
if (portRangeStart > portRangeEnd) {
  throw new ConfigurationError('PORT_RANGE_START must be less than or equal to PORT_RANGE_END.');
}
const masterKey = production
  ? required('HELLODEPLOY_MASTER_KEY')
  : optional('HELLODEPLOY_MASTER_KEY', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
const nextMasterKey = optional('HELLODEPLOY_MASTER_KEY_NEXT', '');
const nginxEnabled = optional('NGINX_ENABLED', 'false') === 'true';
const allowUnroutedReleases = optional('ALLOW_UNROUTED_RELEASES', 'false') === 'true';
const platformDomainRaw = optional('PLATFORM_DOMAIN', 'hellodeploy.online');
const deploymentDomainRaw = optional('DEPLOYMENT_DOMAIN', platformDomainRaw);
const platformDomain = production
  ? parseHostnameEnv('PLATFORM_DOMAIN', platformDomainRaw)
  : platformDomainRaw;
const deploymentDomain = production
  ? parseHostnameEnv('DEPLOYMENT_DOMAIN', deploymentDomainRaw)
  : deploymentDomainRaw;

if (production && (process.env.RESEND_API_KEY || process.env.RESEND_WEBHOOK_SECRET)) {
  assertAllOrNoneEnvironment(
    [
      ['RESEND_API_KEY', process.env.RESEND_API_KEY],
      ['EMAIL_FROM', process.env.EMAIL_FROM],
      ['RESEND_WEBHOOK_SECRET', process.env.RESEND_WEBHOOK_SECRET],
    ],
    'Resend email',
  );
}
if (production) {
  assertProductionSecrets({ masterKey, nextMasterKey });
  if (!nginxEnabled) {
    throw new ConfigurationError(
      'NGINX_ENABLED must be true in production for the V1 local Nginx helper.',
    );
  }
  if (allowUnroutedReleases) {
    throw new ConfigurationError('ALLOW_UNROUTED_RELEASES must not be set in production.');
  }
  assertAllOrNoneEnvironment(
    [
      ['GITHUB_APP_ID', process.env.GITHUB_APP_ID],
      [
        'GITHUB_APP_PRIVATE_KEY',
        process.env.GITHUB_APP_PRIVATE_KEY_PATH || process.env.GITHUB_APP_PRIVATE_KEY,
      ],
    ],
    'GitHub App worker',
  );
  if (process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY_PATH) {
    try {
      accessSync(process.env.GITHUB_APP_PRIVATE_KEY_PATH, fsConstants.R_OK);
    } catch {
      throw new ConfigurationError('GITHUB_APP_PRIVATE_KEY_PATH must reference a readable file.');
    }
  }
}

export const env = {
  NODE_ENV: nodeEnv,

  MONGODB_URI: production
    ? required('MONGODB_URI')
    : optional('MONGODB_URI', 'mongodb://127.0.0.1:27017/hellodeploy'),

  REDIS_URL: redisUrl,
  REDIS_HOST: optional('REDIS_HOST', '127.0.0.1'),
  REDIS_PORT: redisPort,
  REDIS_PASSWORD: optional('REDIS_PASSWORD', undefined),
  REDIS_CONNECTION: redisConfig.connection,
  REDIS_MODE: redisConfig.mode,

  WORKER_CONCURRENCY: workerConcurrency,
  NOTIFICATION_WORKER_CONCURRENCY: notificationWorkerConcurrency,
  BUILD_TIMEOUT_MS: buildTimeoutMs,
  BUILD_MEMORY_MB: buildMemoryMb,
  BUILD_BUILDER_NAME: buildBuilderName,
  BUILD_DNS_SERVERS: buildDnsServers,
  BUILD_EXECUTOR: buildExecutor,
  HELLODEPLOY_NONPRODUCTION_ENVIRONMENT_ID: nonproductionEnvironmentId,
  USER_IMAGE_REGISTRY: userImageRegistry,
  REGISTRY_MANIFEST_DELETE_ENABLED: registryManifestDeleteEnabled,
  REGISTRY_DELETE_API: registryDeleteApi,
  GHCR_PACKAGES_OWNER_TYPE: ghcrPackagesOwnerType,
  GHCR_PACKAGES_TOKEN_PATH: ghcrPackagesTokenPath,
  MULTIRUNTIME_NEXT_V1_ENABLED: nextPilot.enabled,
  MULTIRUNTIME_NEXT_V1_PROJECT_IDS: nextPilot.projectIds,
  MULTIRUNTIME_PYTHON_V1_ENABLED: pythonPilot.enabled,
  MULTIRUNTIME_PYTHON_V1_PROJECT_IDS: pythonPilot.projectIds,
  MULTIRUNTIME_PHP_V1_ENABLED: phpPilot.enabled,
  MULTIRUNTIME_PHP_V1_PROJECT_IDS: phpPilot.projectIds,
  MULTIRUNTIME_JAVA_V1_ENABLED: javaPilot.enabled,
  MULTIRUNTIME_JAVA_V1_PROJECT_IDS: javaPilot.projectIds,
  MULTIRUNTIME_DOCKERFILE_V1_ENABLED: dockerfilePilot.enabled,
  MULTIRUNTIME_DOCKERFILE_V1_PROJECT_IDS: dockerfilePilot.projectIds,
  MULTIRUNTIME_OCI_V1_ENABLED: ociPilot.enabled,
  MULTIRUNTIME_OCI_V1_PROJECT_IDS: ociPilot.projectIds,
  IMAGE_SCANNER: imageScanner,
  BUILDER_CONTROL_ENABLED: builderControlEnabled,
  BUILDER_CONTROL_BUILDX_NAME: builderControlBuildxName,
  BUILDER_CONTROL_ENDPOINT: builderControlEndpoint,
  BUILDER_CONTROL_UNIT: builderControlUnit,
  BUILDER_CONTROL_STORE_PATH: builderControlStorePath,
  CUSTOM_IMAGE_MAX_MB: customImageMaxMb,
  USER_IMAGE_TEMPLATE_VERSION: userImageTemplateVersion,
  USER_IMAGE_OPTIMIZED_PROJECT_IDS: userImageOptimizedProjectIds,
  RUNTIME_MEMORY_MB: runtimeMemoryMb,
  CONTAINER_STOP_GRACE_SECONDS: containerStopGraceSeconds,
  PORT_RANGE_START: portRangeStart,
  PORT_RANGE_END: portRangeEnd,

  BUILD_WORKSPACE_ROOT: optional('BUILD_WORKSPACE_ROOT', '/var/lib/hellodeploy/builds'),
  // Public-repository archives kept per commit so redeploys skip the download.
  // Empty disables the cache.
  SOURCE_CACHE_DIR:
    optional('SOURCE_CACHE_DIR', '/var/lib/hellodeploy/source-cache').trim() || null,
  // Admin operations monitoring collector. On by default; turning it off stops
  // host and container sampling without affecting deployments.
  // Runs lifecycle schedules. Paused-state enforcement and reconciliation run
  // regardless, so turning this off never lets a paused app start again.
  LIFECYCLE_CONTROLS_ENABLED: optional('LIFECYCLE_CONTROLS_ENABLED', 'false') === 'true',
  MONITORING_COLLECTOR_ENABLED: optional('MONITORING_COLLECTOR_ENABLED', 'true') !== 'false',
  // Observability framework. Both off by default: traffic ingest listens on a
  // loopback UDP port for the nginx telemetry feed; history writes long-term
  // aggregates to a worker-owned SQLite file. Neither is on any request or
  // deploy path, so turning them off only stops the new telemetry.
  OBSERVABILITY_TRAFFIC_ENABLED: optional('OBSERVABILITY_TRAFFIC_ENABLED', 'false') === 'true',
  OBSERVABILITY_TRAFFIC_PORT: observabilityTrafficPort,
  OBSERVABILITY_HISTORY_ENABLED: optional('OBSERVABILITY_HISTORY_ENABLED', 'false') === 'true',
  OBSERVABILITY_DB_PATH: optional(
    'OBSERVABILITY_DB_PATH',
    '/var/lib/hellodeploy/observability/metrics.db',
  ),
  OBSERVABILITY_HISTORY_MIN_FREE_MB: observabilityMinFreeMb,
  RELEASE_METADATA_ROOT: optional('RELEASE_METADATA_ROOT', '/var/lib/hellodeploy/releases'),
  PROJECT_VOLUME_ROOT: optional('PROJECT_VOLUME_ROOT', '/var/lib/hellodeploy/projects'),
  NGINX_HELLODEPLOY_CONFIG_DIR: optional(
    'NGINX_HELLODEPLOY_CONFIG_DIR',
    '/etc/nginx/hellodeploy.d',
  ),
  NGINX_BINARY_PATH: optional('NGINX_BINARY_PATH', 'nginx'),
  NGINX_HELPER_SOCKET: optional('NGINX_HELPER_SOCKET', '/run/hellodeploy/nginx-helper.sock'),
  NGINX_HELPER_TIMEOUT_MS: helperTimeoutMs,
  PLATFORM_DOMAIN: platformDomain,
  DEPLOYMENT_DOMAIN: deploymentDomain,
  // When true the worker skips nginx operations (useful for local dev without nginx)
  NGINX_ENABLED: nginxEnabled,
  // Local pipeline testing only: lets a release go live without an Nginx route.
  ALLOW_UNROUTED_RELEASES: allowUnroutedReleases,

  // Master encryption key for decrypting environment secrets at build/runtime
  HELLODEPLOY_MASTER_KEY: masterKey,
  HELLODEPLOY_MASTER_KEY_NEXT: nextMasterKey,

  // GitHub App credentials — needed to generate installation tokens for git clone
  GITHUB_APP_ID: optional('GITHUB_APP_ID', ''),
  GITHUB_APP_PRIVATE_KEY_PATH: optional('GITHUB_APP_PRIVATE_KEY_PATH', ''),
  GITHUB_APP_PRIVATE_KEY: optional('GITHUB_APP_PRIVATE_KEY', ''),

  // Email (Resend) — optional in dev, notifications skipped without a key
  RESEND_API_KEY: optional('RESEND_API_KEY', ''),
  EMAIL_FROM: optional('EMAIL_FROM', 'HelloDeploy <noreply@hellodeploy.online>'),
  RESEND_WEBHOOK_SECRET: optional('RESEND_WEBHOOK_SECRET', ''),

  isProduction: () => process.env.NODE_ENV === 'production',
  isDevelopment: () => process.env.NODE_ENV !== 'production',
  isEmailConfigured: () =>
    !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM && process.env.RESEND_WEBHOOK_SECRET),
  isStrategyEnabledFor: (strategy, projectId) =>
    isPilotStrategyEnabledFor(strategy, projectId, {
      next: nextPilot,
      python: pythonPilot,
      php: phpPilot,
      java: javaPilot,
      dockerfile: dockerfilePilot,
      oci: ociPilot,
    }),
};
