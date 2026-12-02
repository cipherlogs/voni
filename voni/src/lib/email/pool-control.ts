/**
 * Start and Stop: the pool's two operator actions, with every dependency
 * injected.
 *
 * The server actions in `voni/src/app/email/actions.ts` are the public edges
 * (unlock, revalidate) and nothing else. What they do is decided here, because
 * these are the facts a test can prove against a fake GitHub and a fake source
 * row: Stop writes the hold even when a cancel has not confirmed; Start clears
 * it before it dispatches; a switch that is off refuses with a named reason
 * instead of doing nothing.
 *
 * The order is the safety property, not a preference:
 *
 * - Stop cancels first and holds second, in one request. The hold is written
 *   whatever the cancels said, because a run that is still shutting down must
 *   not be re-dispatched by the ticker.
 * - Start refuses before it changes anything (switch, credentials, saved
 *   target), then clears the hold, then dispatches one pool-only run per
 *   operating system. A partial start is reported as one, never as full
 *   success.
 *
 * Neither is a durable job: each is one bounded HTTP call, per ADR-0015 and
 * ADR-0017.
 */

import type {
  DispatchOutcome,
  PoolHoldInput,
  PoolRunStop,
  PoolStopOutcome,
} from "@/lib/github/dispatch";
import {
  PROXY_HOLD_DEFAULT_MINUTES,
  PROXY_HOLD_MAX_MINUTES,
  PROXY_HOLD_MIN_MINUTES,
  parseProxyHoldMinutes,
} from "./proxy-policy";
import { RUNNER_OSES, type RunnerOs } from "./runner-os";

/**
 * The pool switch, read on the server.
 *
 * Unset and `"true"` mean "the switch is on": a deployment that has never set
 * it is the state every deployment starts in. Exactly `"false"` is a refusal
 * that names this variable, so the operator knows what to change. Anything else
 * is a configuration error rather than a guess about what was intended.
 */
export const POOL_SWITCH_ENV = "TUXLER_ENABLED";

/**
 * What a run needs before Start may dispatch it.
 *
 * Both are named in the refusal so the operator can fix the deployment in one
 * pass instead of discovering the second missing value after retrying.
 */
export const POOL_START_CREDENTIALS = [
  "GITHUB_BURST_TOKEN",
  "EMAIL_CLICK_REPORT_SECRET",
] as const;

export type PoolStartCredential = (typeof POOL_START_CREDENTIALS)[number];

/** The one write the hold needs. `[]` clears it for every system. */
export type PoolControlStore = {
  saveHolds: (oses: readonly RunnerOs[]) => Promise<void>;
};

/** Every system, named the way the operator reads it: "ubuntu, windows and macos". */
function nameSystems(items: readonly string[]): string {
  if (items.length === 1) return items[0]!;
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]!}`;
}

/**
 * One operating system's outcome, worded here so no component has to re-derive
 * it — and so "cancelling" can never be rendered with the word "stopped".
 */
export type PoolSystemState =
  | "stopped"
  | "cancelling"
  | "nothing-running"
  | "started"
  | "failed";

export type PoolSystemOutcome = {
  os: RunnerOs;
  state: PoolSystemState;
  /** The short word for this system: Stopped, Cancelling, Started, … */
  label: string;
  /** The full sentence, already redacted by the client that produced it. */
  detail: string;
};

export type PoolStopResult = {
  /** False only when a system could not be cancelled or the hold was not written. */
  ok: boolean;
  /** One sentence for the operator, when every system confirmed. */
  message?: string;
  /** A run that did not confirm: a success that must not read as "stopped". */
  warning?: string;
  error?: string;
  /** One entry per system, in `RUNNER_OSES` order. */
  systems: PoolSystemOutcome[];
  /** The holds actually written. Empty when the write failed. */
  held: RunnerOs[];
};

const SYSTEM_LABEL: Record<Exclude<PoolSystemState, "failed">, string> = {
  stopped: "Stopped",
  cancelling: "Cancelling",
  "nothing-running": "Nothing running",
  started: "Started",
};

/** What a system that did not get what was asked for is called. */
const NOT_CANCELLED = "Not cancelled";
const NOT_STARTED = "Not started";

function systemOutcome(os: RunnerOs, result: PoolRunStop): PoolSystemOutcome {
  if (result.ok) {
    return {
      os,
      state: result.state,
      label: SYSTEM_LABEL[result.state],
      detail: result.message,
    };
  }
  return {
    os,
    state: "failed",
    label: NOT_CANCELLED,
    detail: result.error,
  };
}

/** A cancel client that rejected, worded per system rather than thrown. */
function unexpectedStop(os: RunnerOs): PoolRunStop {
  return {
    ok: false,
    state: "failed",
    os,
    runName: `Tuxler pool (${os})`,
    error: `The ${os} pool hold could not be cancelled because the cancel client failed unexpectedly.`,
    stillRunning: [],
  };
}

export type PoolStopDeps = {
  /** Cancel every operating system's pool run. Never throws by contract. */
  stopRuns: () => Promise<PoolStopOutcome>;
  store: PoolControlStore;
};

/**
 * Stop the exits: cancel all three systems, then hold all three.
 *
 * A run that has not confirmed within the cancel's ceiling is reported as
 * **cancelling** with success — it is still shutting down, but nothing will
 * dispatch it again, which is what Stop promised. A cancel that was refused is
 * a failure in words, and the hold is still written: the one thing that must
 * never happen is a stopped pool that the scheduler can resurrect.
 */
export async function stopPool(deps: PoolStopDeps): Promise<PoolStopResult> {
  let outcome: PoolStopOutcome | null = null;
  try {
    outcome = await deps.stopRuns();
  } catch {
    // Unreachable through `stopPoolRuns`, which settles every system. If it
    // does happen the hold below is still written, so the pool cannot come back.
    outcome = null;
  }

  const results: PoolRunStop[] =
    outcome?.results ?? RUNNER_OSES.map((os) => unexpectedStop(os));
  const systems = results.map((result) => systemOutcome(result.os, result));

  let held: RunnerOs[] = [];
  let holdError: string | null = null;
  try {
    await deps.store.saveHolds(RUNNER_OSES);
    held = [...RUNNER_OSES];
  } catch {
    holdError =
      `The exits were stopped but the hold could not be written, so the ` +
      `scheduler may dispatch ${nameSystems(RUNNER_OSES)} again. Press Stop again.`;
  }

  const failure = results.find((result): result is Extract<PoolRunStop, { ok: false }> =>
    !result.ok,
  );
  if (holdError !== null) {
    return { ok: false, error: holdError, systems, held };
  }
  if (failure) {
    return {
      ok: false,
      error: `${failure.error} The hold is written, so nothing will dispatch the pool again until Start exits.`,
      systems,
      held,
    };
  }

  const nothingWasRunning = systems.every(
    (system) => system.state === "nothing-running",
  );
  const cancelled = outcome?.message ?? "";
  const holdNote = `All three systems are on hold: nothing will dispatch ${nameSystems(RUNNER_OSES)} until Start exits.`;
  const sentence = nothingWasRunning
    ? `Nothing was running for the pool. ${holdNote}`
    : `${cancelled} ${holdNote}`;

  // A system still shutting down is a success with a warning, never a sentence
  // that claims it stopped: the per-system rows say which ones did not confirm.
  const cancelling = systems.filter((system) => system.state === "cancelling");
  if (cancelling.length > 0) {
    return { ok: true, warning: sentence, systems, held };
  }

  return { ok: true, message: sentence, systems, held };
}

export type PoolStartDeps = {
  /** The pool switch's value; `undefined` is a deployment that never set it. */
  readSwitch: () => Promise<string | undefined>;
  /** Present means configured. Both names are checked before any dispatch. */
  readSecret: (name: PoolStartCredential) => Promise<string | undefined>;
  /** The console's saved `proxy_pool_target`. */
  readPoolTarget: () => Promise<number>;
  /**
   * The hold the operator submitted, verbatim. Absent takes the default; a
   * value outside the workflow's 5–120 is refused before anything is changed.
   */
  holdMinutes?: unknown;
  /** One pool-only run for one system. */
  dispatchHold: (input: PoolHoldInput) => Promise<DispatchOutcome>;
  store: PoolControlStore;
  /** The anti-thrash record: only a run that was really queued is recorded. */
  recordDispatch: (at: Date) => Promise<void>;
  /** Injected so a test names the clock a dispatch was recorded at. */
  now?: () => Date;
};

export type PoolStartResult = {
  /** False when nothing was dispatched, or when only some systems were. */
  ok: boolean;
  /**
   * True only for a refusal: the checks ran and said no before a hold was
   * touched, so there is no per-system outcome to render.
   */
  refused?: boolean;
  /** The full-success sentence. */
  message?: string;
  /** A partial start: it reads as a warning, never as a success. */
  warning?: string;
  /** The refusal or the total failure, in operator words. */
  error?: string;
  dispatched: RunnerOs[];
  failed: Array<{ os: RunnerOs; error: string }>;
  /** One entry per system, so the card renders a result row for each. */
  systems: PoolSystemOutcome[];
};

/** A refused start claims no system it did not reach. */
function refusal(error: string): PoolStartResult {
  return {
    ok: false,
    refused: true,
    error,
    dispatched: [],
    failed: [],
    systems: [],
  };
}

/**
 * Start the exits: clear every hold, then dispatch one pool-only run per
 * system.
 *
 * Everything that would make a dispatch dishonest is checked first, so the
 * operator gets a named reason rather than a silent no-op: the pool switch, the
 * two credentials the run needs, and the saved target. The hold is cleared only
 * after those pass, so a refused start leaves a stopped pool stopped.
 */
export async function startPool(deps: PoolStartDeps): Promise<PoolStartResult> {
  const switchValue = await deps.readSwitch();
  if (switchValue === "false") {
    return refusal(
      `Start exits was refused: the pool switch ${POOL_SWITCH_ENV} is "false" on ` +
        `this deployment, so a run would hold nothing. Set ${POOL_SWITCH_ENV} to ` +
        `"true" (or leave it unset) and press Start exits again.`,
    );
  }
  if (switchValue !== undefined && switchValue !== "true") {
    const shown = switchValue.length > 40 ? `${switchValue.slice(0, 40)}…` : switchValue;
    return refusal(
      `Start exits was refused: ${POOL_SWITCH_ENV} is set to ${JSON.stringify(shown)}, ` +
        `which is neither "true" nor "false". Set it to one of those two words and try again.`,
    );
  }

  const missing: PoolStartCredential[] = [];
  for (const name of POOL_START_CREDENTIALS) {
    if (!(await deps.readSecret(name))) missing.push(name);
  }
  if (missing.length > 0) {
    return refusal(
      `Start exits was refused: ${nameSystems(missing)} ${missing.length === 1 ? "is" : "are"} ` +
        `not configured on this deployment, so a pool run could not ` +
        `${missing.includes("GITHUB_BURST_TOKEN") ? "be dispatched" : "report its health"}. ` +
        `Set ${nameSystems(missing)} and press Start exits again.`,
    );
  }

  let target: number;
  try {
    target = await deps.readPoolTarget();
  } catch {
    return refusal(
      "Start exits was refused: the saved pool target could not be read, so no " +
        "run was dispatched. Save the proxy settings and try again.",
    );
  }

  // The hold is the operator's choice, not a constant. A value outside the
  // workflow's range is refused rather than clamped: a clamp holds the exits
  // for a duration nobody asked for.
  const hold =
    deps.holdMinutes === undefined
      ? PROXY_HOLD_DEFAULT_MINUTES
      : parseProxyHoldMinutes(deps.holdMinutes);
  if (hold === null) {
    return refusal(
      `Start exits was refused: the hold must be a whole number of minutes from ` +
        `${PROXY_HOLD_MIN_MINUTES} to ${PROXY_HOLD_MAX_MINUTES}, got ` +
        `${JSON.stringify(deps.holdMinutes)}. No run was dispatched and no hold was cleared.`,
    );
  }

  // The hold goes first: a system that is about to be dispatched must not be
  // skipped by the ticker for a stop the operator has just reversed.
  await deps.store.saveHolds([]);

  const settled = await Promise.allSettled(
    RUNNER_OSES.map((os) =>
      deps.dispatchHold({
        os,
        target,
        holdMinutes: hold,
        enabled: true,
      }),
    ),
  );

  const dispatched: RunnerOs[] = [];
  const failed: Array<{ os: RunnerOs; error: string }> = [];
  settled.forEach((entry, index) => {
    const os = RUNNER_OSES[index]!;
    if (entry.status === "rejected") {
      failed.push({
        os,
        error: `The ${os} pool hold could not be dispatched: the dispatcher failed unexpectedly.`,
      });
      return;
    }
    if (!entry.value.ok) {
      failed.push({ os, error: entry.value.error });
      return;
    }
    if (entry.value.mode === "manual") {
      // Both halves need the same token and the token was checked above, so
      // this is unreachable. It is still not a queued run, so it never counts.
      failed.push({
        os,
        error: `No dispatch token is configured, so nothing was queued for ${os}.`,
      });
      return;
    }
    dispatched.push(os);
  });

  const at = derefNow(deps);
  if (dispatched.length > 0) await deps.recordDispatch(at);

  // Every system gets a row, dispatched or not: a partial start must read as
  // one in the table, not only in a sentence.
  const systems: PoolSystemOutcome[] = RUNNER_OSES.map((os) => {
    const failure = failed.find((entry) => entry.os === os);
    if (failure) {
      return { os, state: "failed", label: NOT_STARTED, detail: failure.error };
    }
    return {
      os,
      state: "started",
      label: SYSTEM_LABEL.started,
      detail: `A pool-only run is queued for ${hold} minutes.`,
    };
  });

  const heldNote = "Every hold is cleared, so the scheduler may dispatch them too.";
  const minutes = `${hold} minutes`;

  if (failed.length === 0) {
    return {
      ok: true,
      message: `Start exits dispatched the pool on ${nameSystems(dispatched)} for ${minutes}. ${heldNote}`,
      dispatched,
      failed,
      systems,
    };
  }

  if (dispatched.length === 0) {
    return {
      ok: false,
      error:
        `Start exits dispatched nothing: ${failed.map((entry) => `${entry.os} — ${entry.error}`).join(" ")}`,
      dispatched,
      failed,
      systems,
    };
  }

  return {
    ok: false,
    warning:
      `Start exits dispatched the pool on ${nameSystems(dispatched)} but not ` +
      `${nameSystems(failed.map((entry) => entry.os))}: ` +
      `${failed.map((entry) => `${entry.os} — ${entry.error}`).join(" ")} ` +
      heldNote,
    dispatched,
    failed,
    systems,
  };
}

function derefNow(deps: PoolStartDeps): Date {
  return deps.now ? deps.now() : new Date();
}
