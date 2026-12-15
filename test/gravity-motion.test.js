import assert from "node:assert/strict";
import { test } from "node:test";
import { gravityByPeriod, gravityFrames } from "../web/assets/ui/gravity.js";
import { localDay, nextPeriodDelay } from "../web/assets/ui/local-day.js";

test("the same instant selects the viewer's motion, including fractional time zones", (t) => {
  const timezone = process.env.TZ;
  t.after(() => {
    if (timezone === undefined) delete process.env.TZ;
    else process.env.TZ = timezone;
  });
  const instant = "2026-12-15T13:00:00Z";
  for (const [zone, expected] of [
    ["America/Phoenix", "skip"],
    ["Europe/London", "skim"],
    ["Asia/Kathmandu", "chase"]
  ]) {
    process.env.TZ = zone;
    assert.equal(gravityByPeriod[localDay(new Date(instant)).period], expected);
  }

  // The local night still ends at 05:00 when an hour disappears or repeats.
  process.env.TZ = "America/New_York";
  for (const [start, hours] of [
    ["2026-03-07T18:00:00", 10],
    ["2026-10-31T18:00:00", 12]
  ]) {
    const now = new Date(start);
    const delay = nextPeriodDelay(now, localDay(now).until);
    const morning = new Date(now.getTime() + delay);
    assert.equal(delay, hours * 3600000);
    assert.equal(morning.getHours(), 5);
    assert.equal(localDay(morning).period, "morning");
  }
});

test("all three projections loop without a jump or clipping at the actual 14px size", () => {
  for (const name of ["skip", "skim", "chase"]) {
    const frames = gravityFrames(name);
    assert.deepEqual(frames.at(-1), frames[0]);
    for (const frame of frames) {
      assert.equal(frame.length, 3);
      for (const [x, y, w, h] of frame) {
        assert.ok(w > 2 && h > 2 && w <= 8 && h <= 8);
        assert.ok(x >= w / 2 && x + w / 2 <= 14 && y >= h / 2 && y + h / 2 <= 14);
      }
    }
  }
});
