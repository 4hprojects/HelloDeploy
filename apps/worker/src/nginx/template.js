import { createHash } from 'node:crypto';

/**
 * Nginx configuration template generator for HelloDeploy platform subdomains.
 *
 * Each user project gets a single server block that proxies to a loopback port.
 * TLS termination is handled upstream by Cloudflare — Nginx only listens on HTTP.
 *
 * SECURITY: No user-supplied values are ever interpolated directly; all inputs
 * are validated before reaching this module.
 */

/**
 * Generate a complete Nginx server block for a project subdomain.
 *
 * @param {{
 *   subdomain: string,      - validated subdomain label (e.g. "my-app")
 *   domain: string,         - platform root domain (e.g. "hellodeploy.online")
 *   port: number,           - loopback port the container is listening on
 *   deploymentId: string,   - recorded for auditability
 *   generatedAt?: Date,
 *   routeHost?: string,    - value advertised in X-HelloDeploy-Route; defaults to the FQDN
 * }} opts
 * @returns {string} nginx config block
 */
export function generateServerBlock({
  subdomain,
  domain,
  port,
  deploymentId,
  generatedAt = new Date(),
  routeHost,
  isStreaming = false,
}) {
  const fqdn = `${subdomain}.${domain}`;
  const ts = generatedAt.toISOString();

  return `# hellodeploy-managed: ${subdomain}
# generated: ${ts}
# deployment: ${deploymentId}
# WARNING: This file is auto-generated. Manual edits will be overwritten.

server {
    listen 80;
    server_name ${fqdn};

    # Lets the platform prove, from the public internet, that a request for this
    # hostname reached the block generated for it. Nginx routing being active
    # says nothing about where the owner's DNS actually points.
    add_header X-HelloDeploy-Route "${routeHost ?? fqdn}" always;

    # Cloudflare ends TLS and the tunnel reaches nginx over plain HTTP, so $scheme
    # is always "http". Pass on the visitor-facing scheme Cloudflare sends, or apps
    # that redirect HTTP to HTTPS redirect forever.
    set $forwarded_proto $scheme;
    if ($http_x_forwarded_proto) {
        set $forwarded_proto $http_x_forwarded_proto;
    }

    # Request limits
    client_max_body_size 10m;
    client_body_timeout 30s;

    # Proxy to container on loopback
    location / {
        proxy_pass http://127.0.0.1:${port};

        # Standard proxy headers
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $forwarded_proto;
        proxy_set_header X-Forwarded-Host $host;

        # Timeouts
        proxy_connect_timeout 10s;
        proxy_send_timeout    60s;
        proxy_read_timeout    60s;

        # Allow WebSocket upgrades
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # Do not buffer large responses
        proxy_buffering ${isStreaming ? 'off' : 'on'};
        proxy_buffers 16 16k;
        proxy_buffer_size 32k;
    }
}
`;
}

export function customDomainRouteSlug(hostname) {
  const hash = createHash('sha256').update(hostname).digest('hex').slice(0, 16);
  return `custom-${hash}`;
}

export function generateCustomDomainServerBlock({
  hostname,
  port,
  deploymentId,
  generatedAt,
  isStreaming = false,
}) {
  return generateServerBlock({
    subdomain: hostname,
    domain: '',
    port,
    deploymentId,
    generatedAt,
    routeHost: hostname,
    isStreaming,
  }).replace(/server_name .+;/, `server_name ${hostname};`);
}

const DEFAULT_MAINTENANCE_MESSAGE = 'Service temporarily unavailable.';

/**
 * Sanitizes an owner-supplied maintenance message for safe interpolation into
 * an Nginx `return` string literal. Strips quotes/control characters and caps
 * length rather than attempting to escape them, since this value ends up
 * inside a generated config file that `nginx -t` will parse.
 */
export function sanitizeMaintenanceMessage(message) {
  if (!message) {
    return DEFAULT_MAINTENANCE_MESSAGE;
  }

  const cleaned = String(message)
    .replace(/[\r\n"\\;{}]/g, '')
    .trim()
    .slice(0, 200);

  return cleaned || DEFAULT_MAINTENANCE_MESSAGE;
}

/**
 * Generate a maintenance server block for a suspended or maintenance-mode project.
 * Returns 503 with a Retry-After header.
 *
 * @param {{ subdomain: string, domain: string, message?: string }} opts
 * @returns {string}
 */
export function generateMaintenanceBlock({ subdomain, domain, message, serverName }) {
  // serverName covers verified custom domains, which have no platform suffix.
  const fqdn = serverName ?? `${subdomain}.${domain}`;
  const safeMessage = sanitizeMaintenanceMessage(message);

  return `# hellodeploy-maintenance: ${serverName ?? subdomain}
server {
    listen 80;
    server_name ${fqdn};

    location / {
        add_header Retry-After 300 always;
        return 503 "${safeMessage}";
    }
}
`;
}

// Static and self-contained: no scripts, no external assets, no project details.
// Kept free of `"` and `$` so it sits safely inside an nginx string literal.
const PAUSED_PAGE_HTML =
  "<!doctype html><html lang='en'><head><meta charset='utf-8'>" +
  "<meta name='viewport' content='width=device-width,initial-scale=1'>" +
  "<meta name='robots' content='noindex'><title>Application paused</title>" +
  '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;' +
  'font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f6f7f9;color:#1d232b}' +
  'main{max-width:34rem;padding:2rem 1.25rem;text-align:center}h1{font-size:1.5rem;margin:0 0 .75rem}' +
  'p{line-height:1.5;margin:0 0 .75rem}small{color:#4a5563}' +
  '@media (prefers-color-scheme:dark){body{background:#14181d;color:#e7eaee}small{color:#aab3bf}}</style>' +
  '</head><body><main><h1>This application is paused</h1>' +
  '<p>Its owner has paused it for now. Please check back later.</p>' +
  '<p><small>Hosted on HelloDeploy</small></p></main></body></html>';

/**
 * Server block for a paused application: every path and method answers 503
 * with a static page that caches nowhere. It names no reason, actor or
 * internal host, and sends no Retry-After because a pause has no end time.
 *
 * @param {{ serverName: string }} opts - validated FQDN (platform host or verified custom domain)
 * @returns {string}
 */
export function generatePausedBlock({ serverName, generatedAt = new Date() }) {
  return `# hellodeploy-paused: ${serverName}
# generated: ${generatedAt.toISOString()}
# WARNING: This file is auto-generated. Manual edits will be overwritten.

server {
    listen 80;
    server_name ${serverName};

    location / {
        default_type text/html;
        add_header X-HelloDeploy-Route "${serverName}" always;
        add_header Cache-Control "no-store" always;
        add_header X-Robots-Tag "noindex" always;
        return 503 "${PAUSED_PAGE_HTML}";
    }
}
`;
}
