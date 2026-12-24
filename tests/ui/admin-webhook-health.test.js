import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import ejs from 'ejs';

const serverPagePath = fileURLToPath(
  new URL('../../apps/web/src/views/pages/admin/server.ejs', import.meta.url),
);

function renderServerPage(webhooks, failedTeardowns = [], emailDelivery = undefined) {
  return ejs.renderFile(serverPagePath, {
    failedTeardowns,
    emailDelivery,
    title: 'Server & Queue',
    csrfToken: 'csrf',
    maintenance: { enabled: false, message: '' },
    server: {
      collectedAt: '2026-10-21T00:00:00Z',
      uptime: { human: '1d' },
      platformRelease: {},
      cpu: { cores: 4, load1: '0.10', load5: '0.10', load15: '0.10' },
      memory: { usedPercent: 40, usedMb: 400, totalMb: 1000 },
      disk: { usedPercent: 40, usedGb: 40, totalGb: 100 },
      running: 4,
      mongo: { connected: true },
      worker: { ready: true, connectedWorkers: 1 },
      queue: { waiting: 0, active: 0, delayed: 0, failed: 0, paused: false },
      webhooks,
    },
  });
}

describe('admin server page — GitHub webhooks', () => {
  it('flags a webhook secret mismatch when deliveries are being rejected', async () => {
    const html = await renderServerPage({
      isFailing: true,
      rejectedSinceAccepted: 238,
      lastAcceptedAt: null,
      lastRejectedAt: '2026-10-21T04:17:14Z',
    });
    assert.match(html, /238 deliveries rejected[\s\S]*webhook secret/);
  });

  it('reports healthy webhooks after an accepted delivery', async () => {
    const html = await renderServerPage({
      isFailing: false,
      rejectedSinceAccepted: 0,
      lastAcceptedAt: '2026-10-21T05:00:00Z',
      lastRejectedAt: null,
    });
    assert.match(html, /Receiving deliveries/);
  });

  it('says when webhook health cannot be read', async () => {
    const html = await renderServerPage(null);
    assert.match(html, /Webhook health could not be read/);
  });
});

describe('admin server page — failed project cleanups', () => {
  const healthyWebhooks = { isFailing: false, rejectedSinceAccepted: 0, lastAcceptedAt: null };

  it('offers a CSRF-protected retry for a failed cleanup', async () => {
    const html = await renderServerPage(healthyWebhooks, [
      {
        _id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
        projectSlug: 'gone-app',
        projectName: 'Gone App',
        failures: ['route:gone-app'],
        attempts: 3,
        lastAttemptAt: '2026-11-03T00:00:00Z',
      },
    ]);
    assert.match(
      html,
      /action="\/admin\/server\/teardowns\/aaaaaaaaaaaaaaaaaaaaaaaa\/retry"[\s\S]*?name="_csrf"/,
    );
  });

  it('says nothing is left behind when no cleanup failed', async () => {
    const html = await renderServerPage(healthyWebhooks);
    assert.match(html, /containers, images and routes were removed/);
  });
});

describe('admin server page — email delivery', () => {
  const healthyWebhooks = { isFailing: false, rejectedSinceAccepted: 0, lastAcceptedAt: null };

  it('says there are no problems when every email arrived', async () => {
    const html = await renderServerPage(healthyWebhooks, [], {
      countsByStatus: { DELIVERED: 4 },
      problems: [],
    });
    assert.match(html, /No email failed, bounced, was suppressed or was delayed/);
  });

  it('lists a bounced email with its recipient and reason', async () => {
    const html = await renderServerPage(healthyWebhooks, [], {
      countsByStatus: { BOUNCED: 1 },
      problems: [
        {
          kind: 'password-reset',
          status: 'BOUNCED',
          lastErrorType: 'recipient_unavailable',
          attemptCount: 1,
          userId: { _id: 'user-1', email: 'ada@example.test' },
          updatedAt: '2026-12-24T10:00:00Z',
        },
      ],
    });
    assert.match(
      html,
      /password-reset[\s\S]*ada@example\.test[\s\S]*Bounced[\s\S]*recipient_unavailable/,
    );
  });

  it('shows the page when the report is missing', async () => {
    const html = await renderServerPage(healthyWebhooks);
    assert.match(html, /Email delivery/);
  });
});
