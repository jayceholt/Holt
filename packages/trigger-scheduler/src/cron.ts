import type { TriggerRecord, TriggerSchedule } from "@holt/contracts";

export interface CronSchedule {
  nextAfter(timestamp: number): number;
  previousAtOrBefore(timestamp: number): number | undefined;
}

const MAX_DATE = 8_640_000_000_000_000;
const MINUTE = 60_000;

function checkTime(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATE) {
    throw new RangeError("Invalid UTC timestamp");
  }
}

function field(source: string, min: number, max: number): number[] {
  const values = new Set<number>();
  for (const part of source.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match || (match[4] && match[1] !== "*" && !match[3])) {
      throw new RangeError("Invalid cron field");
    }
    const start = Number(match[2] ?? min);
    const end = Number(match[3] ?? match[2] ?? max);
    const step = Number(match[4] ?? 1);
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1) {
      throw new RangeError("Invalid cron range or step");
    }
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression: string): CronSchedule {
  if (typeof expression !== "string" || expression.length > 256 || /[^0-9 *,/-]/.test(expression)) {
    throw new RangeError("Invalid cron expression");
  }
  const fields = expression.trim().split(/ +/);
  if (fields.length !== 5) throw new RangeError("Expected five cron fields");
  const minutes = field(fields[0]!, 0, 59);
  const hours = field(fields[1]!, 0, 23);
  const days = field(fields[2]!, 1, 31);
  const months = field(fields[3]!, 1, 12);
  const weekdays = new Set(field(fields[4]!, 0, 7).map(n => n % 7));
  const either = days.length !== 31 && weekdays.size !== 7;

  function search(timestamp: number, direction: 1 | -1): number | undefined {
    checkTime(timestamp);
    const start = new Date(timestamp);
    const firstYear = start.getUTCFullYear();
    const ordered = (values: number[]) => direction === 1 ? values : values.toReversed();
    const monthOrder = ordered(months);
    const hourOrder = ordered(hours);
    const minuteOrder = ordered(minutes);
    for (let year = firstYear; year >= 1970 && year <= 275760 && Math.abs(year - firstYear) <= 400; year += direction) {
      for (const month of monthOrder) {
        const initialYear = year === firstYear;
        const delta = month - (start.getUTCMonth() + 1);
        if (initialYear && delta * direction < 0) continue;
        // Month lengths repeat every 400 years, including the partially representable last year.
        const lastDay = new Date(Date.UTC(2000 + year % 400, month, 0)).getUTCDate();
        const firstDay = initialYear && delta === 0 ? start.getUTCDate() : direction === 1 ? 1 : lastDay;
        for (let day = firstDay; day >= 1 && day <= lastDay; day += direction) {
          const midnight = Date.UTC(year, month - 1, day);
          if (!Number.isFinite(midnight)) return undefined;
          const dom = days.includes(day);
          const dow = weekdays.has(new Date(midnight).getUTCDay());
          if (!(either ? dom || dow : dom && dow)) continue;
          for (const hour of hourOrder) {
            const base = midnight + hour * 60 * MINUTE;
            if (direction === 1 ? base + 59 * MINUTE <= timestamp : base > timestamp) continue;
            for (const minute of minuteOrder) {
              const time = base + minute * MINUTE;
              if (direction === 1 && time > MAX_DATE) return undefined;
              if (direction === 1 ? time > timestamp : time <= timestamp) return time;
            }
          }
        }
      }
    }
    return undefined;
  }

  if (search(0, 1) === undefined) throw new RangeError("Impossible cron date");
  return {
    nextAfter(timestamp) {
      const next = search(timestamp, 1);
      if (next === undefined) throw new RangeError("No later representable cron time");
      return next;
    },
    previousAtOrBefore: timestamp => search(timestamp, -1),
  };
}

export function computeInitialNextFireAt(schedule: TriggerSchedule, now: number): number {
  checkTime(now);
  if (schedule.cron !== undefined) {
    if (schedule.runAt !== undefined) throw new RangeError("Conflicting schedules");
    return parseCron(schedule.cron).nextAfter(now);
  }
  checkTime(schedule.runAt);
  if (schedule.runAt <= now) throw new RangeError("Expected future runAt");
  return schedule.runAt;
}

export function planDueFires(trigger: TriggerRecord, now: number, misfireGraceMs = MINUTE): {
  scheduledTimes: readonly number[];
  nextFireAt: number | null;
} {
  checkTime(now);
  const { nextFireAt, misfire, catchUpLimit } = trigger;
  if (!Number.isSafeInteger(misfireGraceMs) || misfireGraceMs < 0) {
    throw new RangeError("Invalid misfireGraceMs");
  }
  if (!Number.isInteger(catchUpLimit) || catchUpLimit < 1 || catchUpLimit > 10) {
    throw new RangeError("Invalid catchUpLimit");
  }
  if (nextFireAt !== null) checkTime(nextFireAt);
  if (nextFireAt === null || nextFireAt > now) return { scheduledTimes: [], nextFireAt };
  const eligible = (time: number) => misfire !== "skip" || now - time < misfireGraceMs;
  if (trigger.cron === undefined) {
    return { scheduledTimes: eligible(nextFireAt) ? [nextFireAt] : [], nextFireAt: null };
  }
  const limit = misfire === "catch_up" ? catchUpLimit : 1;
  const schedule = parseCron(trigger.cron);
  const scheduledTimes: number[] = [];
  let cursor = now;
  while (cursor >= nextFireAt && scheduledTimes.length < limit) {
    const time = schedule.previousAtOrBefore(cursor);
    if (time === undefined || time < nextFireAt || !eligible(time)) break;
    scheduledTimes.push(time);
    cursor = time - 1;
  }
  return { scheduledTimes: scheduledTimes.reverse(), nextFireAt: schedule.nextAfter(now) };
}
