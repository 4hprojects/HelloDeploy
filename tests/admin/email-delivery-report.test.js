import assert from 'node:assert/strict';
import { describe, it, before, after, beforeEach } from 'node:test';

import { Notification, User } from '@hellodeploy/database';
import { NotificationStatus } from '@hellodeploy/contracts';
import { startTestDb, stopTestDb, clearTestDb, objectId } from '../helpers/worker-db.js';

const { getEmailDeliveryReport } = await import('../../apps/web/src/services/admin.service.js');

const NOW = new Date('2026-12-24T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

async function createNotification({ status, userId = objectId(), ageDays = 1, ...rest }) {
  const at = new Date(NOW.getTime() - ageDays * DAY_MS);
  const doc = await Notification.create({
    userId,
    kind: 'email-verification',
    status,
    correlationId: 'corr',
    ciphertext: 'secret-body',
    iv: 'iv',
    authTag: 'tag',
    encryptionVersion: 1,
    ...rest,
  });
  // Timestamps are set by mongoose on create; move them into the test window.
  await Notification.collection.updateOne(
    { _id: doc._id },
    { $set: { createdAt: at, updatedAt: at } },
  );
  return doc;
}

describe('admin email delivery report', () => {
  before(startTestDb);
  after(stopTestDb);
  beforeEach(clearTestDb);

  it('counts emails per status within the last seven days', async () => {
    await createNotification({ status: NotificationStatus.DELIVERED });
    await createNotification({ status: NotificationStatus.DELIVERED });
    await createNotification({ status: NotificationStatus.FAILED });

    const report = await getEmailDeliveryReport({ now: NOW });

    assert.deepEqual(report.countsByStatus, { DELIVERED: 2, FAILED: 1 });
  });

  it('leaves out emails older than seven days', async () => {
    await createNotification({ status: NotificationStatus.FAILED, ageDays: 8 });

    const report = await getEmailDeliveryReport({ now: NOW });

    assert.deepEqual(report.problems, []);
  });

  it('lists failed, bounced, suppressed and delayed emails but not delivered ones', async () => {
    await createNotification({ status: NotificationStatus.DELIVERED });
    await createNotification({ status: NotificationStatus.SENT });
    await createNotification({ status: NotificationStatus.FAILED });
    await createNotification({ status: NotificationStatus.BOUNCED });
    await createNotification({ status: NotificationStatus.SUPPRESSED });
    await createNotification({ status: NotificationStatus.DELAYED });

    const report = await getEmailDeliveryReport({ now: NOW });

    assert.deepEqual(report.problems.map((n) => n.status).sort(), [
      'BOUNCED',
      'DELAYED',
      'FAILED',
      'SUPPRESSED',
    ]);
  });

  it('names the recipient of an email that did not arrive', async () => {
    const user = await User.create({
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.test',
      passwordHash: 'hash',
    });
    await createNotification({ status: NotificationStatus.BOUNCED, userId: user._id });

    const report = await getEmailDeliveryReport({ now: NOW });

    assert.equal(report.problems[0].userId.email, 'ada@example.test');
  });

  it('never loads the encrypted email content', async () => {
    await createNotification({ status: NotificationStatus.FAILED });

    const report = await getEmailDeliveryReport({ now: NOW });

    assert.equal(report.problems[0].ciphertext, undefined);
  });
});
