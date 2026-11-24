// The cases of wait() that the Client and the Signer share, on a fake clock: each read is stood in
// for in the test's own process, and the clock moves a second at a time until wait() returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { Decision } from "../src/index.ts";

const START = Date.parse("2026-11-24T09:00:00Z");
const STEP_MS = 1_000;
const at = (ms: number) => new Date(START + ms).toISOString();

/** A decision that waits for a person, with the deadline given (ms after the clock's start), none, or a text that is not a time. */
export const pending = (expiresAt?: number | string): Decision => ({
  id: "dec_w",
  verdict: "require_approval",
  approval: { status: "pending" },
  proposal: expiresAt === undefined ? { kind: "order" } : { kind: "order", expiresAt: typeof expiresAt === "number" ? at(expiresAt) : expiresAt },
});

/**
 * A wait() of the Client or the Signer whose n-th read of the decision (from 0) answers `decisionAt(n)`
 * and calls `onRead` first.
 */
export type WaiterOf = (decisionAt: (n: number) => Decision, onRead: () => void) => (options: { timeoutMs?: number; intervalMs?: number }) => Promise<Decision>;

/** Runs the wait on the fake clock; returns what it returned and the clock at each read, in ms from the start. */
async function onFakeClock(t: TestContext, waiterOf: WaiterOf, decisionAt: (n: number) => Decision, options: { timeoutMs?: number; intervalMs?: number }) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const reads: number[] = [];
  let settled = false;
  const result = waiterOf(decisionAt, () => reads.push(Date.now() - START))(options).finally(() => {
    settled = true;
  });
  for (let moved = 0; ; moved += STEP_MS) {
    for (let i = 0; i < 20 && !settled; i++) await new Promise((r) => setImmediate(r));
    if (settled) break;
    if (moved >= 600_000) assert.fail(`wait() had not returned after ${moved} ms; reads at ${reads.join(", ")}`);
    t.mock.timers.tick(STEP_MS);
  }
  return { decision: await result, reads };
}

export function waitCases(who: string, waiterOf: WaiterOf): void {
  test(`${who}: wait() with no timeout polls until the order's deadline, past 60 s, and not past it`, async (t) => {
    const { decision, reads } = await onFakeClock(t, waiterOf, () => pending(300_000), { intervalMs: 7_000 });
    assert.equal(decision.approval?.status, "pending", "the last read is returned");
    assert.ok(reads.some((r) => r > 60_000), `reads at ${reads.join(", ")}`);
    assert.equal(reads.at(-1), 300_000, "the last read is at the deadline, after a shorter last sleep");
    assert.equal(reads.length, 44, "every 7 s from 0 to 294, then at 300");
  });

  test(`${who}: wait() with no timeout takes the deadline of the first read`, async (t) => {
    const { reads } = await onFakeClock(t, waiterOf, (n) => pending(n === 0 ? 30_000 : 300_000), { intervalMs: 5_000 });
    assert.equal(reads.at(-1), 30_000);
  });

  test(`${who}: wait() with no timeout stops at a deadline already past after one read`, async (t) => {
    const { reads } = await onFakeClock(t, waiterOf, () => pending(-1_000), {});
    assert.deepEqual(reads, [0]);
  });

  test(`${who}: unchanged: wait() with a timeout stops at the timeout, before the order's deadline`, async (t) => {
    const { reads } = await onFakeClock(t, waiterOf, () => pending(300_000), { timeoutMs: 5_000 });
    assert.equal(reads.at(-1), 5_000);
  });

  test(`${who}: unchanged: wait() with a timeout stops at the timeout, after the order's deadline`, async (t) => {
    const { reads } = await onFakeClock(t, waiterOf, () => pending(30_000), { timeoutMs: 120_000, intervalMs: 10_000 });
    assert.equal(reads.at(-1), 120_000);
  });

  for (const [what, expiresAt] of [
    ["no deadline", undefined],
    ["a deadline that is not a time", "soon"],
  ] as const) {
    test(`${who}: unchanged: wait() with no timeout and ${what} stops at 60 s`, async (t) => {
      const { reads } = await onFakeClock(t, waiterOf, () => pending(expiresAt), {});
      assert.equal(reads.at(-1), 60_000);
      assert.equal(reads.length, 61);
    });
  }

  test(`${who}: unchanged: wait() returns at once when the decision is resolved`, async (t) => {
    const approved = { ...pending(300_000), approval: { status: "approved" } };
    const { decision, reads } = await onFakeClock(t, waiterOf, () => approved, {});
    assert.equal(decision.approval?.status, "approved");
    assert.deepEqual(reads, [0]);
  });

  test(`${who}: unchanged: wait() returns at the read that finds the decision resolved, before the deadline`, async (t) => {
    const { decision, reads } = await onFakeClock(t, waiterOf, (n) => (n < 3 ? pending(300_000) : { ...pending(300_000), approval: { status: "rejected" } }), {});
    assert.equal(decision.approval?.status, "rejected");
    assert.deepEqual(reads, [0, 1_000, 2_000, 3_000]);
  });
}
