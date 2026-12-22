import { Domain, Project } from '@hellodeploy/database';
import {
  DomainStatus,
  PLATFORM_SCOPE_ID,
  ProjectStatus,
  UNKNOWN_SCOPE_ID,
} from '@hellodeploy/contracts';

const DEFAULT_REFRESH_MS = 60_000;

/**
 * Maps the nginx `$server_name` of a request to the project that owns the
 * route. Built only from the deployment registry: platform subdomains and
 * active custom domains. A name no route claims resolves to `unknown`, never
 * to a guessed project. `$server_name` is the matched server block's name,
 * not the client's Host header, so a spoofed Host lands on the default
 * server and stays unknown.
 */
export function createRouteRegistry({
  platformDomain,
  deploymentDomain,
  loadRoutes = loadRegisteredRoutes,
  refreshMs = DEFAULT_REFRESH_MS,
  logger = null,
  nowMs = () => Date.now(),
}) {
  let routes = new Map();
  let loadedAtMs = 0;
  let isLoaded = false;
  let inFlight = null;

  async function refresh() {
    try {
      const { projects, domains } = await loadRoutes();
      const next = new Map();
      if (platformDomain) {
        next.set(platformDomain.toLowerCase(), PLATFORM_SCOPE_ID);
      }
      for (const project of projects) {
        if (project.platformSubdomain && deploymentDomain) {
          next.set(
            `${project.platformSubdomain}.${deploymentDomain}`.toLowerCase(),
            String(project._id),
          );
        }
      }
      for (const domain of domains) {
        next.set(domain.hostnameNormalized.toLowerCase(), String(domain.projectId));
      }
      routes = next;
      isLoaded = true;
    } catch (error) {
      // Keep the last good map: a registry read failure must not reattribute traffic.
      logger?.warn('Observability: route registry refresh failed', { error: error.message });
    }
    loadedAtMs = nowMs();
  }

  return {
    refresh,
    /**
     * Starts a refresh when one is due; concurrent callers share it. Callers
     * on a timer should not await it: while MongoDB is unreachable a read can
     * wait for server selection (30 s), and the last good map keeps serving.
     */
    refreshIfDue() {
      if (!inFlight && nowMs() - loadedAtMs >= refreshMs) {
        inFlight = refresh().finally(() => {
          inFlight = null;
        });
      }
      return inFlight ?? Promise.resolve();
    },
    /** Scope id for a server name: a project id, `platform` or `unknown`. */
    resolve(serverName) {
      return routes.get(String(serverName ?? '').toLowerCase()) ?? UNKNOWN_SCOPE_ID;
    },
    get isLoaded() {
      return isLoaded;
    },
    get size() {
      return routes.size;
    },
  };
}

async function loadRegisteredRoutes() {
  const [projects, domains] = await Promise.all([
    Project.find({
      status: { $ne: ProjectStatus.ARCHIVED },
      platformSubdomain: { $type: 'string' },
    })
      .select('_id platformSubdomain')
      .lean(),
    Domain.find({ status: DomainStatus.ACTIVE }).select('projectId hostnameNormalized').lean(),
  ]);
  return { projects, domains };
}
