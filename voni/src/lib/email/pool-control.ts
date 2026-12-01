/**
 * Stop: the pool's cancel-and-hold action, with every dependency injected.
 *
 * The server action in `voni/src/app/email/actions.ts` is the public edge
 * (unlock, revalidate) and nothing else. What a Stop does is decided here,
 * because these are the facts a test can prove against a fake GitHub and a
 * fake source row: the hold is written even when a cancel has not confirmed,
 * and a run that is still shutting down is reported as **cancelling** rather
 * than as stopped.
 *
 * The order is the safety property, not a preference: Stop cancels first and
 * holds second, in one request, and the hold is written whatever the cancels
 * said — a run that is still shutting down must not be re-dispatched by the
 * ticker.
 *
 * Stop is not a durable job: it is one bounded call, per ADR-0015 and ADR-0017.
 */

import type { PoolRunStop, PoolStopOutcome } from "@/lib/github/dispatch";
import { RUNNER_OSES, type RunnerOs } from "./sources";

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
  | "failed";

export type PoolSystemOutcome = {
  os: RunnerOs;
  state: PoolSystemState;
  /** The short word for this system: Stopped, Cancelling, Nothing running. */
  label: string;
  /** The full sentence, already redacted by the cancel client. */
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
};

/** What a system that could not be cancelled is called. */
const NOT_CANCELLED = "Not cancelled";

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
