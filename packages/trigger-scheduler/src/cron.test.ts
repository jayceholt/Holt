import assert from "node:assert/strict";
import test from "node:test";
import type { TriggerRecord, TriggerSchedule } from "@holt/contracts";
import { computeInitialNextFireAt, parseCron, planDueFires } from "./index.js";

const minute = 60_000;
const max = 8_640_000_000_000_000;
const now = Date.UTC(2025, 0, 1);
const old = Date.UTC(2015, 0, 1);

function trigger(schedule: TriggerSchedule, misfire: TriggerRecord["misfire"], nextFireAt: number | null,
  catchUpLimit = 3): TriggerRecord {
  return {
    ...schedule, misfire, nextFireAt, catchUpLimit, triggerId: "daily", enabled: true,
    scriptGateCommand: "check", suggestedGoal: "report", revision: 1, createdAt: 0, updatedAt: 0,
    policy: { mode: "report", scope: {
      spaceId: "space", principalId: "owner", channel: "cli", conversationKey: "daily",
    } },
  };
}

test("UTC ranges, lists, singletons, steps and minute precision", () => {
  const cron = parseCron("  3,5-14/4,5  9-10 * 1,3-5 * ");
  const first = Date.UTC(2025, 0, 1, 9, 3);
  assert.equal(cron.nextAfter(now), first);
  assert.equal(cron.nextAfter(first), first + 2 * minute);
  assert.equal(cron.nextAfter(first + 2 * minute + 1), first + 6 * minute);
  assert.equal(cron.previousAtOrBefore(first), first);
  assert.equal(cron.previousAtOrBefore(first + 59_999), first);
  assert.equal(cron.previousAtOrBefore(first - 1), Date.UTC(2024, 4, 31, 10, 13));
  assert.equal(parseCron("*/15 */3 * * *").nextAfter(now + 45 * minute), now + 180 * minute);
});

test("invalid syntax, field bounds, controls, length and impossible dates", () => {
  for (const input of [
    "", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *",
    "* * * 0 *", "* * * 13 *", "* * * * 8", "0 0 31 2 *", "0 0 31 4 *", "0 0 30 2 */1",
    "0 0 31 2 0-7", "1e2 * * * *", "+1 * * * *",
    "TZ=UTC 0 0 * * *", "0 0 L * *", "0 0 1W * *", "0 0 * * 1#3", "0 0 ? * *",
    "* * * * *\n", "*\t* * * *", "* * * * *\0", "* * * * *".padEnd(257),
    ...["-1", "1-60", "5-2", "*/0", "*/-2", "1-4/0", "3/2", ",1", "1,", "1,,2", "1.5"]
      .map(value => value + " * * * *"),
  ]) assert.throws(() => parseCron(input), RangeError, input);
  assert.equal(parseCron("* * * * *".padEnd(256)).nextAfter(0), minute);
});

test("February 29 skips non-leap centuries in both directions", () => {
  const leap = parseCron("0 0 29 2 *");
  const before = Date.UTC(2096, 1, 29);
  const after = Date.UTC(2104, 1, 29);
  assert.equal(leap.nextAfter(before), after);
  assert.equal(leap.previousAtOrBefore(after - 1), before);
  assert.equal(leap.nextAfter(Date.UTC(2399, 0)), Date.UTC(2400, 1, 29));
});

test("restricted DOM or DOW, wildcard fields and Sunday aliases", () => {
  const sunday = Date.UTC(2025, 0, 5);
  const either = parseCron("0 0 6 * 7");
  assert.equal(either.nextAfter(now), sunday);
  assert.equal(either.nextAfter(sunday), Date.UTC(2025, 0, 6));
  assert.equal(parseCron("0 0 31 2 0").nextAfter(now), Date.UTC(2025, 1, 2));
  assert.equal(parseCron("0 0 1-31 * 1").nextAfter(now), Date.UTC(2025, 0, 6));
  assert.equal(parseCron("0 0 1-31 * 1").previousAtOrBefore(now), Date.UTC(2024, 11, 30));
  assert.equal(parseCron("0 0 1 * 0-6").nextAfter(now), Date.UTC(2025, 1, 1));
  assert.equal(parseCron("0 0 1 * 0-6").previousAtOrBefore(Date.UTC(2025, 0, 15)), Date.UTC(2025, 0, 1));
  for (const any of ["*", "*/1"]) {
    assert.equal(parseCron(`0 0 ${any} * 0,7`).nextAfter(now), sunday);
    assert.equal(parseCron(`0 0 6 * ${any}`).nextAfter(now), Date.UTC(2025, 0, 6));
  }
});

test("representable UTC boundaries and invalid timestamps", () => {
  const every = parseCron("* * * * *");
  assert.equal(every.previousAtOrBefore(0), 0);
  assert.equal(parseCron("1 * * * *").previousAtOrBefore(0), undefined);
  assert.equal(every.nextAfter(max - 1), max);
  assert.equal(every.previousAtOrBefore(max), max);
  assert.throws(() => every.nextAfter(max), RangeError);
  for (const invalid of [-1, 0.5, NaN, Infinity, max + 1]) {
    assert.throws(() => computeInitialNextFireAt({ runAt: max }, invalid), RangeError);
    assert.throws(() => planDueFires(trigger({ runAt: now }, "skip", null), invalid), RangeError);
    assert.throws(() => every.nextAfter(invalid), RangeError);
    assert.throws(() => every.previousAtOrBefore(invalid), RangeError);
    assert.throws(() => computeInitialNextFireAt({ runAt: invalid }, 0), RangeError);
  }
});

test("initial fire is strictly future with millisecond runAt precision", () => {
  assert.equal(computeInitialNextFireAt({ cron: "* * * * *" }, now), now + minute);
  assert.equal(computeInitialNextFireAt({ runAt: now + 1 }, now), now + 1);
  assert.equal(computeInitialNextFireAt({ runAt: max }, now), max);
  for (const runAt of [now - 1, now, now + 1.5]) {
    assert.throws(() => computeInitialNextFireAt({ runAt }, now), RangeError);
  }
  assert.throws(() => computeInitialNextFireAt({ cron: "* * * * *", runAt: max } as unknown as TriggerSchedule, now));
});

test("validate grace and catch-up limit before early returns", () => {
  for (const cursor of [null, now + 1, now]) {
    const once = trigger({ runAt: cursor ?? now }, "skip", cursor);
    for (const grace of [NaN, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => planDueFires(once, now, grace), /Invalid misfireGraceMs/);
    }
    for (const catchUpLimit of [0, 1.5, 11]) {
      for (const misfire of ["skip", "fire_once", "catch_up"] as const) {
        assert.throws(() => planDueFires({ ...once, misfire, catchUpLimit }, now), /Invalid catchUpLimit/);
      }
    }
  }
});

test("null and future cursors stay unchanged", () => {
  for (const nextFireAt of [null, now + 1]) {
    assert.deepEqual(planDueFires(trigger({ runAt: now + 1 }, "skip", nextFireAt), now),
      { scheduledTimes: [], nextFireAt });
  }
});

test("one-shot misfires always clear the cursor", () => {
  const runAt = now + 123;
  for (const policy of ["skip", "fire_once", "catch_up"] as const) {
    const once = trigger({ runAt }, policy, runAt);
    assert.deepEqual(planDueFires(once, runAt + 59_999), { scheduledTimes: [runAt], nextFireAt: null });
    assert.deepEqual(planDueFires(once, runAt + minute),
      { scheduledTimes: policy === "skip" ? [] : [runAt], nextFireAt: null });
  }
});

test("skip and fire_once use only the latest scheduled point after ten years", () => {
  const daily = { cron: "0 0 * * *" };
  const skip = trigger(daily, "skip", old);
  const nextFireAt = Date.UTC(2025, 0, 2);
  const latest = { scheduledTimes: [now], nextFireAt };
  assert.deepEqual(planDueFires(skip, now + 59_999), latest);
  assert.deepEqual(planDueFires(skip, now + minute), { scheduledTimes: [], nextFireAt });
  assert.deepEqual(planDueFires(skip, now + minute, minute + 1), latest);
  assert.deepEqual(planDueFires(trigger(daily, "fire_once", old), now + 600_000), latest);
});

test("ten years of minute ticks yield only the most recent K in ascending order", () => {
  const every = { cron: "* * * * *" };
  for (const limit of [1, 3, 10]) {
    assert.deepEqual(planDueFires(trigger(every, "catch_up", old, limit), now), {
      scheduledTimes: Array.from({ length: limit }, (_, i) => now - (limit - 1 - i) * minute),
      nextFireAt: now + minute,
    });
  }
  for (const limit of [0, 1.5, 11]) {
    assert.throws(() => planDueFires(trigger(every, "catch_up", old, limit), now), RangeError);
  }
  assert.deepEqual(planDueFires(trigger(every, "catch_up", now - minute), now).scheduledTimes, [now - minute, now]);
  assert.deepEqual(planDueFires(trigger(every, "catch_up", 0), 0).scheduledTimes, [0]);
});
