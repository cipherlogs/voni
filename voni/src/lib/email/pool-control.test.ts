/**
 * The two operator actions that start and stop the exits, driven through their
 * injected dispatch, cancel and store dependencies.
 *
 * Both are server actions in `voni/src/app/email/actions.ts`, which a node test
 * can only read as text. The behaviour that matters — the hold is written even
 * when a cancel has not confirmed, a stopped pool is not due on the next tick,
 * Start clears the hold before it dispatches, a switch that is off refuses with
 * a named reason — lives here with every dependency injected, so it is proved
 * against a fake GitHub and a fake row instead of asserted as source shape.
 *
 * What is intentionally not asserted: call order inside a helper, or the prose
 * of a sentence the action composes. The tests read the returned result and the
 * hold that was persisted, which is what the operator sees.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  POOL_START_CREDENTIALS,
  POOL_SWITCH_ENV,
  startPool,
  stopPool,
  type PoolControlStore,
  type PoolStartDeps,
  type PoolStopDeps,
} from "./pool-control";
import {
  PROXY_HOLD_DEFAULT_MINUTES,
  PROXY_HOLD_MAX_MINUTES,
  PROXY_HOLD_MIN_MINUTES,
} from "./proxy-policy";
import { decideDue } from "./sources";
import { RUNNER_OSES, type RunnerOs } from "./runner-os";
import type { DispatchOutcome, PoolHoldInput, PoolRunStop, PoolStopOutcome } from "@/lib/github/dispatch";

/** The three systems, in the order every sentence names them. */
const ALL: RunnerOs[] = [...RUNNER_OSES];

type Harness = {
  deps: PoolStopDeps & PoolStartDeps;
  /** Every hold write, in order: `[]` is Start, all three is Stop. */
  holds: RunnerOs[][];
  dispatches: PoolHoldInput[];
  records: Date[];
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
    switchValue?: string | undefined;
    secrets?: Partial<Record<string, string | undefined>>;
    poolTarget?: number;
    /** The submitted hold; `undefined` is a form that sent none. */
    holdMinutes?: unknown;
    failDispatch?: (os: RunnerOs) => boolean;
    failHoldWrite?: boolean;
  } = {},
): Harness {
  const holds: RunnerOs[][] = [];
  const dispatches: PoolHoldInput[] = [];
  const records: Date[] = [];
  const state = { stopCalls: 0 };

  const store: PoolControlStore = {
    saveHolds: async (oses) => {
      if (overrides.failHoldWrite) throw new Error("the row is locked");
      holds.push([...oses]);
    },
  };

  const deps = {
    stopRuns: async () => {
      state.stopCalls += 1;
      return overrides.stop ?? stopOutcome();
    },
    dispatchHold: async (input: PoolHoldInput): Promise<DispatchOutcome> => {
      if (overrides.failDispatch?.(input.os)) {
        return {
          ok: false,
          error: `GitHub returned HTTP 502 for the ${input.os} pool hold dispatch.`,
        };
      }
      dispatches.push(input);
      return {
        ok: true,
        mode: "dispatched",
        runUrl: "https://github.com/cipherlogs/voni/actions/workflows/tuxler-pool.yml",
      };
    },
    store,
    readSwitch: async () => overrides.switchValue,
    readSecret: async (name: string) =>
      name in (overrides.secrets ?? {})
        ? overrides.secrets?.[name]
        : "configured-value",
    readPoolTarget: async () => overrides.poolTarget ?? 5,
    holdMinutes: overrides.holdMinutes,
    recordDispatch: async (at: Date) => {
      records.push(at);
    },
    now: () => new Date("2026-12-01T18:04:00.000Z"),
  } satisfies PoolStopDeps & PoolStartDeps;

  return {
    deps,
    holds,
    dispatches,
    records,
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

test("Start clears every hold and dispatches one pool-only run per system", async () => {
  const fake = harness();
  const result = await startPool(fake.deps);

  assert.deepEqual(fake.holds, [[]], "every hold is cleared in one write");
  assert.deepEqual(
    fake.dispatches.map((dispatch) => dispatch.os),
    ALL,
    "one pool-only run per operating system",
  );
  for (const dispatch of fake.dispatches) {
    assert.equal(
      dispatch.holdMinutes,
      PROXY_HOLD_DEFAULT_MINUTES,
      "a form with no hold takes the default",
    );
    assert.equal(PROXY_HOLD_DEFAULT_MINUTES, 30, "the default hold is thirty minutes");
    assert.equal(dispatch.target, 5, "the saved pool target travels with the run");
    assert.equal(dispatch.enabled, true, "the run's own switch is sent as true");
  }
  assert.equal(fake.records.length, 1, "the dispatch is recorded once");
  assert.equal(result.ok, true);
  assert.deepEqual(result.dispatched, ALL);
  assert.match(result.message ?? "", /ubuntu, windows and macos/);
  assert.deepEqual(
    result.systems.map((system) => [system.os, system.state]),
    ALL.map((os) => [os, "started"]),
    "every system gets its own result row",
  );
});

test("Start dispatches the hold the operator chose, not a hard-coded one", async () => {
  for (const chosen of [15, 60, 120]) {
    const fake = harness({ holdMinutes: String(chosen) });
    const result = await startPool(fake.deps);

    assert.equal(result.ok, true, `${chosen} minutes is inside the workflow's range`);
    assert.deepEqual(
      fake.dispatches.map((dispatch) => dispatch.holdMinutes),
      [chosen, chosen, chosen],
      `every system is asked to hold for the chosen ${chosen} minutes`,
    );
    assert.match(
      result.message ?? "",
      new RegExp(`${chosen} minutes`),
      "the sentence names the hold that was actually dispatched",
    );
    const ubuntu = result.systems.find((system) => system.os === "ubuntu");
    assert.match(
      ubuntu?.detail ?? "",
      new RegExp(`${chosen} minutes`),
      "each system's own row states the chosen hold",
    );
  }
});

test("a hold outside the workflow's 5–120 minutes is refused, and nothing is dispatched", async () => {
  for (const bad of [0, 4, 121, 2.5, -30, "soon", ""]) {
    const fake = harness({ holdMinutes: bad });
    const result = await startPool(fake.deps);

    assert.equal(result.ok, false, `${JSON.stringify(bad)} is not a hold`);
    assert.equal(result.refused, true, "the refusal happens before anything is changed");
    assert.match(result.error ?? "", /hold/i, "the refusal names the hold");
    assert.match(result.error ?? "", new RegExp(String(PROXY_HOLD_MIN_MINUTES)));
    assert.match(result.error ?? "", new RegExp(String(PROXY_HOLD_MAX_MINUTES)));
    assert.deepEqual(fake.dispatches, [], "an out-of-range hold dispatches nothing");
    assert.deepEqual(fake.holds, [], "and it does not clear a previous stop");
    assert.equal(fake.records.length, 0, "nothing was queued, so nothing is recorded");
  }
});

test("Start clears a previous stop, so the next tick sees the systems as schedulable", async () => {
  const fake = harness();
  const stopped = await stopPool(fake.deps);
  assert.equal(dueAt(stopped.held, "2026-12-01T18:30:00.000Z").kind, "live");

  const started = await startPool(fake.deps);
  assert.deepEqual(fake.holds, [ALL, []], "Start empties the holds Stop wrote");
  assert.deepEqual(started.dispatched, ALL);

  const nextTick = dueAt([], "2026-12-01T18:30:00.000Z");
  assert.equal(nextTick.kind, "due", "started systems are schedulable again");
  assert.deepEqual(
    nextTick.kind === "due" ? nextTick.os : [],
    ALL,
    "every system is due, not just the one that was never held",
  );
});

test("with the pool switch off, Start refuses, names the switch and changes nothing", async () => {
  const fake = harness({ switchValue: "false" });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false);
  assert.equal(result.refused, true, "a switch refusal is refused before anything ran");
  assert.match(result.error ?? "", new RegExp(POOL_SWITCH_ENV), "the refusal quotes the variable");
  assert.deepEqual(fake.dispatches, [], "nothing is dispatched when the switch is off");
  assert.deepEqual(fake.holds, [], "the hold is not cleared for a start that did not happen");
  assert.equal(fake.records.length, 0);
});

test("a switch value that is neither true nor false is a named configuration error", async () => {
  const fake = harness({ switchValue: "yes" });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", new RegExp(POOL_SWITCH_ENV));
  assert.match(result.error ?? "", /true/);
  assert.match(result.error ?? "", /false/);
  assert.deepEqual(fake.dispatches, []);
});

test("an unset switch dispatches: unset and \"true\" are the same answer", async () => {
  for (const switchValue of [undefined, "true"]) {
    const fake = harness({ switchValue });
    const result = await startPool(fake.deps);
    assert.equal(result.ok, true, `switch ${String(switchValue)} dispatches`);
    assert.equal(fake.dispatches.length, 3);
  }
});

test("missing credentials are named, every one, before anything is dispatched", async () => {
  const fake = harness({
    secrets: { GITHUB_BURST_TOKEN: undefined, EMAIL_CLICK_REPORT_SECRET: undefined },
  });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false);
  for (const name of POOL_START_CREDENTIALS) {
    assert.match(result.error ?? "", new RegExp(name), `${name} is named`);
  }
  assert.deepEqual(fake.dispatches, [], "no dispatch with a missing credential");
  assert.deepEqual(fake.holds, [], "a refused start does not clear the hold");
});

test("one missing credential is named alone: the refusal lists what to fix", async () => {
  const fake = harness({ secrets: { EMAIL_CLICK_REPORT_SECRET: undefined } });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /EMAIL_CLICK_REPORT_SECRET/);
  assert.doesNotMatch(result.error ?? "", /GITHUB_BURST_TOKEN/);
  assert.deepEqual(fake.dispatches, []);
});

test("a partial start names the systems that did not dispatch", async () => {
  const fake = harness({ failDispatch: (os) => os === "windows" });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false, "a partial start is never reported as full success");
  assert.deepEqual(result.dispatched, ["ubuntu", "macos"]);
  assert.deepEqual(
    result.failed.map((failure) => failure.os),
    ["windows"],
  );
  assert.match(result.warning ?? result.error ?? "", /windows/);
  assert.match(result.warning ?? result.error ?? "", /502/, "the dispatch's own sentence survives");
  assert.equal(fake.records.length, 1, "the runs that did dispatch are recorded");

  const windows = result.systems.find((system) => system.os === "windows");
  assert.equal(windows?.state, "failed", "the system that did not dispatch says so in its row");
  assert.notEqual(windows?.label, "Started");
  assert.match(windows?.detail ?? "", /502/);
});

test("a start where every dispatch fails records nothing", async () => {
  const fake = harness({ failDispatch: () => true });
  const result = await startPool(fake.deps);

  assert.equal(result.ok, false);
  assert.notEqual(
    result.refused,
    true,
    "a start that reached the dispatcher is a result, not a refusal",
  );
  assert.deepEqual(result.dispatched, []);
  assert.equal(fake.records.length, 0, "a dispatch that never happened is not recorded");
});
