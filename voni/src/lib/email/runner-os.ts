/**
 * The operating systems a runner source runs on, in the one place that owns
 * the set.
 *
 * This list is read by the scheduler, the dispatcher, the click intake, the
 * pool report and the client cards, so it has to be importable from both a
 * server module and a `"use client"` component: it therefore has no imports at
 * all. It used to be copied — `RUNNER_OSES` in `./sources` and
 * `RUNNER_OS_VALUES` in `./click-report`, the latter pulling `node:crypto` —
 * which is exactly how a client chunk ended up bundling server-only code.
 *
 * `RUNNER_OSES` is the domain spelling (the set a runner source runs on);
 * `RUNNER_OS_VALUES` is the wire spelling the click intake validates. Both are
 * the same tuple, so a report naming an OS the scheduler does not run cannot
 * parse.
 */

export const RUNNER_OSES = ["ubuntu", "windows", "macos"] as const;

export type RunnerOs = (typeof RUNNER_OSES)[number];

/** The same closed set, under the name the wire parsers read. */
export const RUNNER_OS_VALUES: readonly RunnerOs[] = RUNNER_OSES;

/** Whether an unparsed value is one of the runner operating systems. */
export function isRunnerOs(value: unknown): value is RunnerOs {
  return (
    typeof value === "string" &&
    (RUNNER_OSES as readonly string[]).includes(value)
  );
}
