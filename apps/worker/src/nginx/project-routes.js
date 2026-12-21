import { Domain } from '@hellodeploy/database';
import { DomainStatus } from '@hellodeploy/contracts';

import { env } from '../config/env.js';
import {
  customDomainRouteSlug,
  generateCustomDomainServerBlock,
  generateMaintenanceBlock,
  generatePausedBlock,
  generateServerBlock,
} from './template.js';
import { isReservedSubdomain, isValidSubdomainLabel } from './reserved-subdomains.js';

/**
 * One place that decides which hostnames belong to a project and what each
 * one serves. Release activation, pause, resume, maintenance and admin stop
 * all route every hostname together, so a custom domain can never be left
 * proxying to a container that no longer runs.
 */

// Domains the release pipeline routes. Pending and removed ones get nothing.
export const ROUTABLE_DOMAIN_STATUSES = Object.freeze([
  DomainStatus.VERIFIED,
  DomainStatus.ACTIVATING,
  DomainStatus.ACTIVE,
]);

/** The project's platform subdomain and whether nginx may serve it. */
export function resolveProjectSubdomain(project) {
  const subdomain = project.platformSubdomain ?? project.slug;
  return {
    subdomain,
    isUsable: isValidSubdomainLabel(subdomain) && !isReservedSubdomain(subdomain),
  };
}

export function findRoutableCustomDomains(projectId) {
  return Domain.find({ projectId, status: { $in: ROUTABLE_DOMAIN_STATUSES } }).lean();
}

/** Routes that send every project hostname to the container on `port`. */
export function buildAppRoutes({ subdomain, customDomains, port, deploymentId, isStreaming }) {
  return [
    {
      slug: subdomain,
      configContent: generateServerBlock({
        subdomain,
        domain: env.DEPLOYMENT_DOMAIN,
        port,
        deploymentId,
        isStreaming: isStreaming === true,
      }),
    },
    ...customDomains.map((domain) => ({
      slug: customDomainRouteSlug(domain.hostnameNormalized),
      configContent: generateCustomDomainServerBlock({
        hostname: domain.hostnameNormalized,
        port,
        deploymentId,
        isStreaming: isStreaming === true,
      }),
    })),
  ];
}

/** Routes that answer every project hostname with the paused 503 page. */
export function buildPausedRoutes({ subdomain, customDomains }) {
  return [
    {
      slug: subdomain,
      configContent: generatePausedBlock({ serverName: `${subdomain}.${env.DEPLOYMENT_DOMAIN}` }),
    },
    ...customDomains.map((domain) => ({
      slug: customDomainRouteSlug(domain.hostnameNormalized),
      configContent: generatePausedBlock({ serverName: domain.hostnameNormalized }),
    })),
  ];
}

/** Routes that answer every project hostname with the maintenance 503 response. */
export function buildMaintenanceRoutes({ subdomain, customDomains, message }) {
  return [
    {
      slug: subdomain,
      configContent: generateMaintenanceBlock({
        subdomain,
        domain: env.DEPLOYMENT_DOMAIN,
        message,
      }),
    },
    ...customDomains.map((domain) => ({
      slug: customDomainRouteSlug(domain.hostnameNormalized),
      configContent: generateMaintenanceBlock({
        serverName: domain.hostnameNormalized,
        message,
      }),
    })),
  ];
}

/**
 * Apply routes as one batch when the helper supports it, so nginx reloads
 * once and a failed validation leaves every hostname on its previous route.
 */
export async function applyRoutes(routes, deps) {
  if (deps.activateRoutes) {
    await deps.activateRoutes({ routes });
    return;
  }
  for (const route of routes) {
    await deps.activateRoute(route);
  }
}
