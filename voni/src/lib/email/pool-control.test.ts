/**
 * Stop, driven through its injected cancel and store dependencies.
 *
 * The action is a server action in `voni/src/app/email/actions.ts`, which a node
 * test can only read as text. The behaviour that matters — the hold is written
 * even when a cancel has not confirmed, a stopped pool is not due on the next
 * tick, and "cancelling" is never reported as "stopped" — lives here with every
 * dependency injected, so it is proved against a fake GitHub and a fake row
 * instead of asserted as source shape.
 *
 * What is intentionally not asserted: call order inside a helper, or the prose
 * of a sentence the action composes. The tests read the returned result and the
 * hold that was persisted, which is what the operator sees.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  stopPool,
  type PoolControlStore,
  type PoolStopDeps,
} from "./pool-control";
import { decideDue, RUNNER_OSES, type RunnerOs } from "./sources";
import type { PoolRunStop, PoolStopOutcome } from "@/lib/github/dispatch";

/** The three systems, in the order every sentence names them. */
const ALL: RunnerOs[] = [...RUNNER_OSES];

type Harness = {
  deps: PoolStopDeps;
  /** Every hold write, in order: all three is a Stop. */
  holds: RunnerOs[][];
  stopCalls: number;
};

function stopOutcome(
  states: Record<RunnerOs, PoolRunStop["state"]> = {
    ubuntu: "stopped",
    windows: "stopped",
    macos: "stopped",
  },
): PoolStopOutcome {
  const results = ALL.map((os): PoolRunStop => {
    const state = states[os];
    if (state === "failed") {
      return {
        ok: false,
        state: "failed",
        os,
        runName: `Tuxler pool (${os})`,
        error: `GitHub refused the ${os} cancel.`,
        stillRunning: [],
      };
    }
    if (state === "cancelling") {
      return {
        ok: true,
        state: "cancelling",
        os,
        runName: `Tuxler pool (${os})`,
        runIds: [11],
        message: `The ${os} pool hold did not stop within 15 seconds of the cancel request, so it is still cancelling. Runs still active: 11.`,
      };
    }
    if (state === "nothing-running") {
      return {
        ok: true,
        state: "nothing-running",
        os,
        runName: `Tuxler pool (${os})`,
        runIds: [],
        message: `Nothing was running for the ${os} pool.`,
      };
    }
    return {
      ok: true,
      state: "stopped",
      os,
      runName: `Tuxler pool (${os})`,
      runIds: [11],
      message: `The ${os} pool run stopped.`,
    };
  });
  return {
    ok: results.every((result) => result.ok),
    results,
    message: results
      .map((result) => (result.ok ? result.message : result.error))
      .join(" "),
  };
}

function harness(
  overrides: {
    stop?: PoolStopOutcome;
    failHoldWrite?: boolean;
  } = {},
): Harness {
  const holds: RunnerOs[][] = [];
  const state = { stopCalls: 0 };

  const store: PoolControlStore = {
    saveHolds: async (oses) => {
      if (overrides.failHoldWrite) throw new Error("the row is locked");
      holds.push([...oses]);
    },
  };

  const deps: PoolStopDeps = {
    stopRuns: async () => {
      state.stopCalls += 1;
      return overrides.stop ?? stopOutcome();
    },
    store,
  };

  return {
    deps,
    holds,
    get stopCalls() {
      return state.stopCalls;
    },
  };
}

/** The scheduler's own decision, fed the hold the action just wrote. */
function dueAt(stoppedOses: readonly RunnerOs[], iso: string) {
  return decideDue({
    enabled: true,
    intervalSeconds: 60,
    windowSeconds: 86_400,
    windowStartHour: 0,
    restartSeconds: 60,
    now: new Date(iso),
    lastDispatchedAt: new Date("2026-12-01T17:00:00.000Z"),
    stoppedOses,
    newestClickByOs: {
      ubuntu: new Date("2026-12-01T16:00:00.000Z"),
      windows: new Date("2026-12-01T16:00:00.000Z"),
      macos: new Date("2026-12-01T16:00:00.000Z"),
    },
  });
}

test("Stop writes the hold for every system and cancels the pool", async () => {
  const fake = harness();
  const result = await stopPool(fake.deps);

  assert.equal(fake.stopCalls, 1, "one stop asks GitHub to cancel all three");
  assert.deepEqual(fake.holds, [ALL], "the hold is written for all three systems");
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.systems.map((system) => [system.os, system.state]),
    ALL.map((os) => [os, "stopped"]),
    "every system's outcome is reported, so no component re-derives one",
  );
  assert.deepEqual(result.held, ALL);
  assert.match(result.message ?? "", /hold/i, "the sentence says the pool is held");
});

test("a cancel that did not confirm reads cancelling and still writes the hold", async () => {
  // The defect this pins: a Stop that reported "stopped" for a run GitHub had
  // only acknowledged would let the next tick resurrect the pool.
  const fake = harness({
    stop: stopOutcome({ ubuntu: "cancelling", windows: "stopped", macos: "cancelling" }),
  });
  const result = await stopPool(fake.deps);

  assert.equal(result.ok, true, "still cancelling is a success with a warning");
  assert.deepEqual(fake.holds, [ALL], "the hold is written even though it did not confirm");
  assert.match(result.warning ?? "", /hold|still cancelling/i);
  assert.equal(result.message, undefined, "an unconfirmed stop is never announced as stopped");
  const ubuntu = result.systems.find((system) => system.os === "ubuntu");
  assert.equal(ubuntu?.state, "cancelling", "the unconfirmed run is never shown as stopped");
  assert.notEqual(ubuntu?.label, "Stopped");
  assert.match(ubuntu?.detail ?? "", /still cancelling/);
});

test("a cancel that failed is reported and the hold is written anyway", async () => {
  const fake = harness({
    stop: stopOutcome({ ubuntu: "failed", windows: "stopped", macos: "stopped" }),
  });
  const result = await stopPool(fake.deps);

  assert.equal(result.ok, false, "a refused cancel is not a silent success");
  assert.deepEqual(fake.holds, [ALL], "the scheduler is held even when GitHub refused");
  assert.equal(result.systems.find((s) => s.os === "ubuntu")?.state, "failed");
  assert.match(result.error ?? "", /ubuntu/);
});

test("Stop with nothing running succeeds and still holds the systems", async () => {
  const fake = harness({
    stop: stopOutcome({
      ubuntu: "nothing-running",
      windows: "nothing-running",
      macos: "nothing-running",
    }),
  });
  const result = await stopPool(fake.deps);

  assert.equal(result.ok, true, "nothing was running is a success, as it is for a click run");
  assert.deepEqual(fake.holds, [ALL]);
  assert.match(result.message ?? "", /[Nn]othing was running/);
});

test("two scheduler ticks after a Stop dispatch nothing", async () => {
  const fake = harness();
  const result = await stopPool(fake.deps);
  const held = result.held;

  // The first tick is inside the restart gap and the second is well past it:
  // neither may be `due`, because the hold outlives the throttle.
  for (const clock of ["2026-12-01T18:04:30.000Z", "2026-12-01T18:30:00.000Z"]) {
    const decision = dueAt(held, clock);
    assert.notEqual(decision.kind, "due", `the held pool is not due at ${clock}`);
    assert.equal(decision.kind, "live", "a fully held source is silent, not due");
  }

  // And the hold is the only reason: the same clock with no hold is due, so the
  // assertion above cannot pass by accident.
  assert.equal(dueAt([], "2026-12-01T18:30:00.000Z").kind, "due");
});

test("a hold that could not be written is an error, not a silent stop", async () => {
  const fake = harness({ failHoldWrite: true });
  const result = await stopPool(fake.deps);

  assert.equal(result.ok, false);
  assert.deepEqual(result.held, []);
  assert.match(result.error ?? "", /hold/i, "the operator is told nothing is held");
});
