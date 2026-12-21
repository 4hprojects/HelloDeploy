import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ScheduleKind,
  latestDueRun,
  nextScheduleRun,
  normalizeScheduleInput,
  zonedTimeToUtc,
} from '@hellodeploy/contracts';

const iso = (ms) => new Date(ms).toISOString();
const DAILY = [0, 1, 2, 3, 4, 5, 6];

describe('zonedTimeToUtc', () => {
  it('converts an ordinary New York morning', () => {
    const ms = zonedTimeToUtc(
      { year: 2026, month: 1, day: 5, hour: 9, minute: 0 },
      'America/New_York',
    );
    assert.equal(iso(ms), '2026-01-05T14:00:00.000Z');
  });

  it('handles a half-hour offset zone', () => {
    const ms = zonedTimeToUtc({ year: 2026, month: 6, day: 1, hour: 9, minute: 0 }, 'Asia/Kolkata');
    assert.equal(iso(ms), '2026-06-01T03:30:00.000Z');
  });

  it('shifts a time inside the spring-forward gap forward by the gap', () => {
    const ms = zonedTimeToUtc(
      { year: 2026, month: 3, day: 8, hour: 2, minute: 30 },
      'America/New_York',
    );
    assert.equal(iso(ms), '2026-03-08T07:30:00.000Z');
  });

  it('runs a repeated fall-back time at its first occurrence', () => {
    const ms = zonedTimeToUtc(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
      'America/New_York',
    );
    assert.equal(iso(ms), '2026-11-01T05:30:00.000Z');
  });

  it('handles the London spring-forward gap', () => {
    const ms = zonedTimeToUtc(
      { year: 2026, month: 3, day: 29, hour: 1, minute: 30 },
      'Europe/London',
    );
    assert.equal(iso(ms), '2026-03-29T01:30:00.000Z');
  });
});

describe('nextScheduleRun', () => {
  const weekdayMorning = {
    kind: ScheduleKind.RECURRING,
    localTime: '09:00',
    daysOfWeek: [1],
    timezone: 'America/New_York',
  };

  it('finds the next chosen weekday', () => {
    const next = nextScheduleRun(weekdayMorning, Date.parse('2026-01-03T12:00:00Z'));
    assert.equal(next.toISOString(), '2026-01-05T14:00:00.000Z');
  });

  it('keeps the local time across a DST change', () => {
    const next = nextScheduleRun(weekdayMorning, Date.parse('2026-03-07T12:00:00Z'));
    assert.equal(next.toISOString(), '2026-03-09T13:00:00.000Z');
  });

  it('moves past a run that is exactly now', () => {
    const next = nextScheduleRun(weekdayMorning, Date.parse('2026-01-05T14:00:00Z'));
    assert.equal(next.toISOString(), '2026-01-12T14:00:00.000Z');
  });

  it('uses the local date, not the UTC date, to pick the weekday', () => {
    const lateEvening = {
      kind: ScheduleKind.RECURRING,
      localTime: '23:30',
      daysOfWeek: [1],
      timezone: 'America/Los_Angeles',
    };
    const next = nextScheduleRun(lateEvening, Date.parse('2026-01-05T12:00:00Z'));
    assert.equal(next.toISOString(), '2026-01-06T07:30:00.000Z');
  });

  it('returns nothing for a one-time schedule that has passed', () => {
    const once = { kind: ScheduleKind.ONE_TIME, runAt: new Date('2026-01-01T00:00:00Z') };
    assert.equal(nextScheduleRun(once, Date.parse('2026-02-01T00:00:00Z')), null);
  });
});

describe('latestDueRun', () => {
  const daily = {
    kind: ScheduleKind.RECURRING,
    localTime: '09:00',
    daysOfWeek: DAILY,
    timezone: 'UTC',
    nextRunAt: new Date('2026-01-01T09:00:00Z'),
  };

  it('runs only the newest missed occurrence after an outage', () => {
    const due = latestDueRun(daily, Date.parse('2026-01-04T10:00:00Z'));
    assert.equal(due.runAt.toISOString(), '2026-01-04T09:00:00.000Z');
  });

  it('counts the older missed occurrences as skipped', () => {
    const due = latestDueRun(daily, Date.parse('2026-01-04T10:00:00Z'));
    assert.equal(due.skipped, 3);
  });

  it('has nothing due before the next run', () => {
    assert.equal(latestDueRun(daily, Date.parse('2026-01-01T08:59:00Z')), null);
  });
});

describe('normalizeScheduleInput', () => {
  const now = new Date('2026-01-01T00:00:00Z');

  it('accepts a recurring weekday schedule', () => {
    const { value } = normalizeScheduleInput(
      {
        action: 'pause',
        kind: 'RECURRING',
        timezone: 'Europe/Berlin',
        localTime: '22:00',
        daysOfWeek: ['5', '1', '5'],
      },
      { now },
    );
    assert.deepEqual(value.daysOfWeek, [1, 5]);
  });

  it('rejects an unknown timezone', () => {
    const { error } = normalizeScheduleInput(
      { action: 'PAUSE', timezone: 'Mars/Olympus', localTime: '22:00', daysOfWeek: '1' },
      { now },
    );
    assert.equal(error, 'Choose a valid timezone.');
  });

  it('rejects a recurring schedule with no days', () => {
    const { error } = normalizeScheduleInput(
      { action: 'PAUSE', timezone: 'UTC', localTime: '22:00' },
      { now },
    );
    assert.equal(error, 'Choose at least one day.');
  });

  it('rejects a one-time schedule in the past', () => {
    const { error } = normalizeScheduleInput(
      {
        action: 'RESUME',
        kind: 'ONE_TIME',
        timezone: 'UTC',
        localTime: '08:00',
        localDate: '2025-12-31',
      },
      { now },
    );
    assert.equal(error, 'Choose a time in the future.');
  });

  it('rejects restart as a scheduled action', () => {
    const { error } = normalizeScheduleInput(
      { action: 'RESTART', timezone: 'UTC', localTime: '08:00', daysOfWeek: '1' },
      { now },
    );
    assert.equal(error, 'Choose pause or resume.');
  });

  it('turns a one-time local date and time into a UTC instant', () => {
    const { value } = normalizeScheduleInput(
      {
        action: 'RESUME',
        kind: 'ONE_TIME',
        timezone: 'Asia/Tokyo',
        localTime: '08:00',
        localDate: '2026-02-01',
      },
      { now },
    );
    assert.equal(value.runAt.toISOString(), '2026-01-31T23:00:00.000Z');
  });
});
