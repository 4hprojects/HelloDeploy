/**
 * Lifecycle schedules: pause or resume an application at a local wall-clock
 * time in an IANA timezone, once or on chosen weekdays.
 *
 * Timezone rules (no library; Intl only):
 * - A local time that does not exist (spring-forward gap) runs at the same
 *   instant the clock jumps past it, i.e. shifted forward by the gap.
 * - A local time that happens twice (fall-back overlap) runs at the first one.
 */

export const ScheduleKind = Object.freeze({
  ONE_TIME: 'ONE_TIME',
  RECURRING: 'RECURRING',
});

export const SCHEDULE_ACTIONS = Object.freeze(['PAUSE', 'RESUME']);
export const MAX_SCHEDULES_PER_PROJECT = 10;
const LOCAL_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const formatterCache = new Map();

function formatterFor(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) {
    return false;
  }
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

const WEEKDAY_INDEX = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

/** Wall-clock parts of an instant in a timezone. */
export function toZonedParts(instantMs, timeZone) {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(new Date(instantMs))
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_INDEX[parts.weekday],
  };
}

function offsetAt(instantMs, timeZone) {
  const p = toZonedParts(instantMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The UTC instant of a local wall-clock time, applying the gap and overlap
 * rules above.
 */
export function zonedTimeToUtc({ year, month, day, hour, minute }, timeZone) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const offsetBefore = offsetAt(wall - DAY_MS / 2, timeZone);
  const offsetAfter = offsetAt(wall + DAY_MS / 2, timeZone);
  const candidates = [...new Set([offsetBefore, offsetAfter])]
    .map((offset) => wall - offset)
    .filter((instant) => wall - offsetAt(instant, timeZone) === instant)
    .sort((a, b) => a - b);
  if (candidates.length > 0) {
    return candidates[0];
  }
  // In a gap: the pre-transition offset lands past the jump by the gap size.
  return wall - offsetBefore;
}

/** Validate and normalize schedule input. Returns `{ value }` or `{ error }`. */
export function normalizeScheduleInput(input = {}, { now = new Date() } = {}) {
  const action = String(input.action ?? '').toUpperCase();
  if (!SCHEDULE_ACTIONS.includes(action)) {
    return { error: 'Choose pause or resume.' };
  }
  const kind =
    input.kind === ScheduleKind.ONE_TIME ? ScheduleKind.ONE_TIME : ScheduleKind.RECURRING;
  if (!isValidTimeZone(input.timezone)) {
    return { error: 'Choose a valid timezone.' };
  }
  if (!LOCAL_TIME_PATTERN.test(String(input.localTime ?? ''))) {
    return { error: 'Enter a time as HH:MM (24-hour).' };
  }
  const value = { action, kind, timezone: input.timezone, localTime: input.localTime };
  if (kind === ScheduleKind.ONE_TIME) {
    const match = LOCAL_DATE_PATTERN.exec(String(input.localDate ?? ''));
    if (!match) {
      return { error: 'Enter a date as YYYY-MM-DD.' };
    }
    const [hour, minute] = input.localTime.split(':').map(Number);
    const runAt = new Date(
      zonedTimeToUtc(
        { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour, minute },
        input.timezone,
      ),
    );
    if (Number.isNaN(runAt.getTime()) || runAt <= now) {
      return { error: 'Choose a time in the future.' };
    }
    if (runAt.getTime() - now.getTime() > 366 * DAY_MS) {
      return { error: 'Choose a time within the next year.' };
    }
    return { value: { ...value, localDate: input.localDate, daysOfWeek: [], runAt } };
  }
  const rawDays = Array.isArray(input.daysOfWeek) ? input.daysOfWeek : [input.daysOfWeek];
  const daysOfWeek = [
    ...new Set(
      rawDays.map((day) => Number.parseInt(day, 10)).filter((day) => day >= 0 && day <= 6),
    ),
  ].sort((a, b) => a - b);
  if (daysOfWeek.length === 0) {
    return { error: 'Choose at least one day.' };
  }
  return { value: { ...value, localDate: null, daysOfWeek, runAt: null } };
}

/**
 * The first run strictly after `afterMs`, or null when a one-time schedule
 * has already passed.
 */
export function nextScheduleRun(schedule, afterMs) {
  if (schedule.kind === ScheduleKind.ONE_TIME) {
    const runAt = new Date(schedule.runAt).getTime();
    return runAt > afterMs ? new Date(runAt) : null;
  }
  const [hour, minute] = schedule.localTime.split(':').map(Number);
  const days = new Set(schedule.daysOfWeek);
  const start = toZonedParts(afterMs, schedule.timezone);
  // Walk local calendar days; noon UTC of each day keeps the date arithmetic
  // clear of DST edges.
  const startNoon = Date.UTC(start.year, start.month - 1, start.day, 12);
  for (let offset = 0; offset <= 8; offset += 1) {
    const date = new Date(startNoon + offset * DAY_MS);
    if (!days.has(date.getUTCDay())) {
      continue;
    }
    const instant = zonedTimeToUtc(
      {
        year: date.getUTCFullYear(),
        month: date.getUTCMonth() + 1,
        day: date.getUTCDate(),
        hour,
        minute,
      },
      schedule.timezone,
    );
    if (instant > afterMs) {
      return new Date(instant);
    }
  }
  return null;
}

/**
 * The latest run due at `nowMs`, counting earlier due runs that are skipped.
 * After an outage only the newest missed run happens; older ones never replay.
 */
export function latestDueRun(schedule, nowMs) {
  let due = new Date(schedule.nextRunAt).getTime();
  if (due > nowMs) {
    return null;
  }
  let skipped = 0;
  for (let guard = 0; guard < 1000; guard += 1) {
    const following = nextScheduleRun(schedule, due);
    if (!following || following.getTime() > nowMs) {
      break;
    }
    due = following.getTime();
    skipped += 1;
  }
  return { runAt: new Date(due), skipped };
}
