import { secret } from "@/lib/env";
import { RUNNER_OS_VALUES, type RunnerOs } from "@/lib/email/runner-os";
import {
  PROXY_HOLD_MAX_MINUTES,
  PROXY_HOLD_MIN_MINUTES,
  PROXY_POOL_MAX,
  PROXY_POOL_MIN,
  parseProxyPoolTarget,
} from "@/lib/email/proxy-policy";
import { readProxySettings } from "@/lib/email/proxy-settings";
import { MAX_JOB_SECONDS } from "@/lib/email/sources";
import {
  parseTargetSelection,
  type TargetSelection,
} from "@/lib/email/target-selection";

/**
 * One bounded GitHub Actions workflow dispatch, shared by every source that
 * needs to start a run.
 *
 * A caller supplies only what is specific to its workflow: the repository, the
 * workflow file, the token variable, a noun for the sentences, the string
 * inputs, and the command a human would run by hand. Everything that must
 * never differ between callers lives here — the request headers (including the
 * User-Agent GitHub demands), the ten-second ceiling, the status-specific
 * sentences, and redaction of the token from every returned string.
 *
 * The token is optional on purpose. An absent token is `mode: "manual"` with
 * the caller's command, not a failure: a fine-grained PAT with Actions write
 * access is a gate a reader should not need just to start one run. A token that
 * is present but wrong is still an error, with the 401/403/404 split.
 *
 * Nothing here logs. The dispatch token is a bearer credential with Actions
 * write access on the repository, so it only ever goes in a header — and every
 * string this module returns is redacted against it before it leaves.
 */

/** A dispatch answers 204 with no body, so the workflow page is the destination. */
export function workflowRunUrl(repo: string, workflowFile: string): string {
  return `https://github.com/${repo}/actions/workflows/${workflowFile}`;
}

/** The bounded wait: a dispatch is one small POST, not a job. */
export const DISPATCH_TIMEOUT_MS = 10_000;

export type DispatchOutcome =
  | { ok: true; mode: "dispatched"; runUrl: string }
  | { ok: true; mode: "manual"; fallback: { command: string } }
  | { ok: false; error: string };

export type WorkflowDispatch = {
  /** `owner/repo`, as GitHub's API expects it in the path. */
  repo: string;
  /** The workflow file name, e.g. `burst.yml`. */
  workflowFile: string;
  /** The environment variable holding the dispatch token. */
  tokenEnv: string;
  /**
   * The noun the operator reads in every sentence ("burst", "browser check"),
   * and the suffix of the required User-Agent unless one is given.
   */
  action: string;
  /** Every input the workflow declares, already stringified. */
  inputs: Record<string, string>;
  /** What a human runs when no token is configured. */
  manualCommand: string;
  /** Branch or tag the workflow is dispatched on. Defaults to `main`. */
  ref?: string;
  /** Overrides the default `voni-<action>` User-Agent. */
  userAgent?: string;
  /** Injecting `fetch` keeps the tests off the network. */
  fetcher?: typeof fetch;
  /** Injecting the reader keeps the tests off the environment and the Worker context. */
  readSecret?: (name: string) => Promise<string | undefined>;
};

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/** GitHub's own explanation, when it sent one. Never the token. */
async function githubMessage(response: Response): Promise<string> {
  // GitHub is not consistent: permission errors are JSON, but its edge answers
  // some refusals (a missing User-Agent, for one) with plain text. Reading only
  // JSON is what hid "Request forbidden by administrative rules" behind the
  // generic 403 sentence.
  let text = "";
  try {
    text = await response.text();
  } catch {
    return "";
  }

  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && "message" in body) {
      const message = (body as { message?: unknown }).message;
      if (typeof message === "string" && message.trim() !== "") {
        return `: ${message.trim().slice(0, 200)}`;
      }
    }
  } catch {
    // Not JSON: fall through to the plain text, if any.
  }

  const plain = text.replace(/\s+/g, " ").trim();
  return plain === "" ? "" : `: ${plain.slice(0, 200)}`;
}

/** The token must not survive into a UI string, a log line, or a job row. */
function redact(text: string, token: string): string {
  return token === "" ? text : text.split(token).join("[redacted]");
}

/**
 * The headers every GitHub API call sends.
 *
 * One copy, because the User-Agent is not optional in practice: GitHub answers a
 * UA-less request with a 403 and a plain-text body ("Request forbidden by
 * administrative rules") that reads exactly like a permission refusal. That cost
 * a day of chasing a token that was correct; a second caller with its own header
 * set would have rediscovered it.
 */
function githubHeaders(token: string, userAgent: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": userAgent,
  };
}

/**
 * The status sentences that must never differ between callers.
 *
 * A token that is wrong, short of scope, or throttled is the same fact whether
 * the caller was dispatching a run or cancelling one; only the operation noun
 * changes. Returns `null` for a status the caller words itself (404 means
 * different things to a dispatch and a run lookup).
 */
function githubRefusal(
  status: number,
  context: { tokenEnv: string; repo: string; operation: string; detail: string },
): string | null {
  const { tokenEnv, repo, operation, detail } = context;
  switch (status) {
    case 401:
      return `GitHub rejected ${tokenEnv} (401): the token is unset, expired, or does not belong to an account that can see ${repo}.${detail}`;
    case 403:
      return `GitHub refused ${operation} (403): ${tokenEnv} needs Actions write access on ${repo}.${detail}`;
    case 429:
      return `GitHub rate-limited ${operation} (429): wait for the limit to reset before trying again.${detail}`;
    default:
      return null;
  }
}

export async function dispatchWorkflow(
  dispatch: WorkflowDispatch,
): Promise<DispatchOutcome> {
  const {
    repo,
    workflowFile,
    tokenEnv,
    action,
    inputs,
    manualCommand,
    ref = "main",
  } = dispatch;

  const readSecret = dispatch.readSecret ?? secret;
  const token = await readSecret(tokenEnv);
  if (!token) {
    // Not an error: the operator can do the same work by hand, and the command
    // is the caller's, so it cannot disagree with its own workflow's flags.
    return { ok: true, mode: "manual", fallback: { command: manualCommand } };
  }

  const fetcher = dispatch.fetcher ?? fetch;
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`;

  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: {
        ...githubHeaders(token, dispatch.userAgent ?? `voni-${action}`),
        "content-type": "application/json",
      },
      body: JSON.stringify({ ref, inputs }),
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (error) {
    return {
      ok: false,
      error: redact(
        `Could not reach GitHub to dispatch the ${action}: ${messageOf(error)}`,
        token,
      ),
    };
  }

  if (response.ok) {
    return {
      ok: true,
      mode: "dispatched",
      runUrl: redact(workflowRunUrl(repo, workflowFile), token),
    };
  }

  const detail = await githubMessage(response);
  const fail = (sentence: string) =>
    ({ ok: false, error: redact(`${sentence}${detail}`, token) }) as const;

  const shared = githubRefusal(response.status, {
    tokenEnv,
    repo,
    operation: `the ${action} dispatch`,
    detail,
  });
  if (shared !== null) return fail(shared);

  switch (response.status) {
    case 404:
      return fail(
        `GitHub could not find ${workflowFile} on ${repo} (404): the workflow must exist on the ${ref} branch.`,
      );
    default:
      return fail(
        `GitHub returned HTTP ${response.status} for the ${action} dispatch.`,
      );
  }
}

/**
 * The browser-check workflow — real Chrome clicking the shared target list.
 *
 * A second workflow, not a second dispatcher: everything that must behave the
 * same as a burst (the token read, the manual fallback, the headers, the
 * timeout, the status sentences, the redaction) is the generic function above.
 * This section only names what is specific to a browser check, so the burst
 * path is untouched by it.
 */

export const BROWSER_CHECK_REPO = "cipherlogs/voni";
export const BROWSER_CHECK_WORKFLOW_FILE = "browser-check.yml";

/**
 * One token dispatches both workflows. A dispatch is a dispatch; a second
 * repository secret would be a second thing to rotate for no extra scope.
 */
export const BROWSER_CHECK_TOKEN_ENV = "GITHUB_BURST_TOKEN";

/** A dispatch answers 204 with no body, so the workflow page is the destination. */
export const BROWSER_CHECK_RUN_URL = workflowRunUrl(
  BROWSER_CHECK_REPO,
  BROWSER_CHECK_WORKFLOW_FILE,
);

/**
 * The workflow's input names, in one place. The wiring test imports this and
 * compares it with the names `browser-check.yml` declares, so a rename on
 * either side fails at review time instead of at 3am when a dispatch 422s.
 */
export const BROWSER_CHECK_INPUTS = {
  os: "os",
  targets: "targets",
  interval: "interval",
  window: "window",
  selection: "selection",
  poolTarget: "poolTarget",
} as const;

/** The interval the schedule domain's floor and ceiling allow. */
export const BROWSER_CHECK_MIN_INTERVAL_SECONDS = 15;
export const BROWSER_CHECK_MAX_INTERVAL_SECONDS = 3_600;

/**
 * GitHub cancels a job at six hours, so a window is realised as chained
 * segments. `MAX_JOB_SECONDS` is the one ceiling (20 000 s, ~5.6 h) the
 * scheduler plans with; the workflow's `timeout-minutes` has to stay above it.
 * No second cap lives here.
 */

export type BrowserCheckInput = {
  /** Which runner clicks: `ubuntu`, `windows` or `macos`. */
  os: RunnerOs;
  /** The shared target list, unstamped; the runner stamps each click itself. */
  targets: readonly string[];
  /** Seconds between passes. */
  intervalSeconds: number;
  /** How long this segment runs, in seconds. */
  windowSeconds: number;
  /**
   * The page's rotation mode — the same value Grafana's script runs. Carried,
   * never decided here: a default in the dispatcher would be a second source of
   * truth, and the two Sources could then disagree.
   */
  selection: TargetSelection;
};

/** What a human runs when no dispatch token is configured. */
export function browserCheckCommand(input: BrowserCheckInput, poolTarget: number): string {
  return (
    `gh workflow run ${BROWSER_CHECK_WORKFLOW_FILE} --ref main ` +
    `-f ${BROWSER_CHECK_INPUTS.os}=${input.os} ` +
    `-f ${BROWSER_CHECK_INPUTS.interval}=${input.intervalSeconds} ` +
    `-f ${BROWSER_CHECK_INPUTS.window}=${input.windowSeconds} ` +
    `-f ${BROWSER_CHECK_INPUTS.selection}=${input.selection} ` +
    `-f ${BROWSER_CHECK_INPUTS.poolTarget}=${poolTarget} ` +
    `-f ${BROWSER_CHECK_INPUTS.targets}='${JSON.stringify(input.targets)}'`
  );
}

export type BrowserCheckDeps = {
  /** Injecting `fetch` keeps the tests off the network. */
  fetcher?: typeof fetch;
  /** Injecting the reader keeps the tests off the environment and the Worker context. */
  readSecret?: (name: string) => Promise<string | undefined>;
  /**
   * The console's saved pool target. Injected so a test can name it without a
   * database; production reads the same row the Tuxler exits card writes.
   */
  readPoolTarget?: () => Promise<number>;
};

/** A refusal is a sentence, never a throw: the card renders it verbatim. */
function refuse(reason: string): DispatchOutcome {
  return { ok: false, error: `The browser check was not dispatched: ${reason}` };
}

/**
 * Cancel one kind of run by name, and prove it stopped.
 *
 * A dispatch answers 204 with no body, so nothing in a dispatch names the run
 * it started. The run is found the same way a reader finds it on the workflow
 * page: by the display title the workflow sets per operating system and by a
 * status that is not terminal. Both queued and in-progress runs count —
 * cancelling only the one that is running would let a queued sibling start the
 * moment it finishes, which is exactly the second run the caller must prevent.
 *
 * A cancel request is not a cancellation. GitHub answers 202 and the run sits
 * in `cancelling` (or ignores the request entirely until a runner checks in),
 * so this waits, reads, and only reports a stop when every run it asked to
 * stop is terminal. The wait is bounded; on the bound the caller is told what
 * is still running, and whether that is a failure is the caller's decision:
 * a Restart must not dispatch a replacement, a Stop writes its hold anyway.
 *
 * Two callers share this: a Restart cancels one OS's `browser-check.yml` run so
 * it can replace it, a Stop cancels one OS's `tuxler-pool.yml` run so it can
 * end it. They differ only in the workflow, the run name and the wording — and
 * every sentence about work left undone has to differ, because Restart's
 * sentences end ", so no replacement was dispatched", which a Stop never did.
 */
export function browserCheckRunName(os: RunnerOs): string {
  return `Browser check (${os})`;
}

/** One cancel or run read is a small request; it gets the dispatch's ceiling. */
export const CANCEL_TIMEOUT_MS = 10_000;

/**
 * How long a Restart waits for GitHub to report the cancelled run completed.
 * Longer than a cancel needs, short enough that the operator's form does not
 * hang indefinitely: past it, the answer is "not observed", not a dispatch.
 */
export const CANCEL_WAIT_TIMEOUT_MS = 60_000;

/** How often the wait re-reads a run while it is still active. */
export const CANCEL_POLL_INTERVAL_MS = 2_000;

/** The newest runs are the active ones; one page is more than an OS can hold. */
const RUNS_PER_PAGE = 100;

/**
 * A status outside this set may still be clicking. GitHub reports `completed`
 * on the run resource and keeps the outcome in `conclusion`, but the older
 * status words are accepted as terminal too so a representation change cannot
 * make a finished run look like a live one — or a live one look finished.
 */
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "cancelled",
  "success",
  "failure",
  "timed_out",
  "skipped",
  "neutral",
  "stale",
  "action_required",
]);

export type CancelDeps = {
  /** Injecting `fetch` keeps the tests off the network. */
  fetcher?: typeof fetch;
  /** Injecting the reader keeps the tests off the environment and the Worker context. */
  readSecret?: (name: string) => Promise<string | undefined>;
  /** Injected so a test never waits on a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** The bound on observing the stop; defaults to `CANCEL_WAIT_TIMEOUT_MS`. */
  waitTimeoutMs?: number;
  /** The re-read interval; defaults to `CANCEL_POLL_INTERVAL_MS`. */
  pollIntervalMs?: number;
};

/** Restart cancels in order to replace; Stop cancels in order to end. */
export type CancelOperation = "restart" | "stop";

/**
 * The few sentence fragments that may differ between the two operations.
 *
 * Everything else — the token, the headers, the ceilings, the status split —
 * is shared, so only these are named here. `unresolved` follows a failure that
 * leaves it unknown whether the runs stopped; `unconfirmed` follows the bound
 * when no stop was observed in time.
 */
const CANCEL_WORDING: Record<
  CancelOperation,
  { unresolved: string; unconfirmed: string }
> = {
  restart: {
    // A Restart cancelled in order to dispatch a replacement, and did not.
    unresolved: ", so no replacement was dispatched.",
    unconfirmed: ", so no replacement was dispatched.",
  },
  stop: {
    // A Stop dispatches nothing, so it can only say what is still true.
    unresolved: ", so the pool may still be running.",
    unconfirmed: ", so it is still cancelling.",
  },
};

/**
 * What a caller names about its own runs. The repository and the token are
 * shared: one PAT cancels every workflow in it.
 */
export type CancelRunRequest = {
  /** The workflow file whose runs are searched. */
  workflowFile: string;
  /** The display title the workflow sets, which is how its runs are found. */
  runName: string;
  /** Selects the wording; a Restart replaces, a Stop ends. */
  operation: CancelOperation;
  /** The noun in every sentence, e.g. "ubuntu browser check". */
  subject: string;
};

/**
 * `nothing-running` means nothing was active and nothing was waited for.
 * `stopped` means every run that was asked to stop is terminal. `cancelling`
 * means the cancel was issued but the stop was not observed within the bound;
 * the caller decides whether that is a failure. A `failed` outcome names the
 * cancel step, and `stillRunning` is empty only when the client could not even
 * find out what was running.
 */
export type CancelRunsOutcome =
  | { ok: true; state: "nothing-running"; runIds: [] }
  | { ok: true; state: "stopped"; runIds: number[] }
  | {
      ok: true;
      state: "cancelling";
      runIds: number[];
      stillRunning: number[];
      /** The bound sentence, already redacted. */
      message: string;
    }
  | { ok: false; state: "failed"; error: string; stillRunning: number[] };

type GithubRun = {
  id?: unknown;
  status?: unknown;
  display_title?: unknown;
};

export async function cancelRunsByName(
  request: CancelRunRequest,
  deps: CancelDeps = {},
): Promise<CancelRunsOutcome> {
  const { workflowFile, runName, operation, subject } = request;
  const wording = CANCEL_WORDING[operation];
  const readSecret = deps.readSecret ?? secret;
  const token = await readSecret(BROWSER_CHECK_TOKEN_ENV);
  if (!token) {
    // The same token dispatches and cancels. Without it GitHub cannot be asked
    // to stop anything, so the caller refuses rather than assuming a stop.
    return {
      ok: false,
      state: "failed",
      error: `A running ${subject} cannot be cancelled without ${BROWSER_CHECK_TOKEN_ENV}${wording.unresolved}`,
      stillRunning: [],
    };
  }

  const fetcher = deps.fetcher ?? fetch;
  const base = `https://api.github.com/repos/${BROWSER_CHECK_REPO}`;
  // The same headers the dispatch sends: a cancel is a GitHub call too.
  const headers = githubHeaders(token, `voni-${operation}`);

  const fail = (
    sentence: string,
    stillRunning: number[] = [],
  ): CancelRunsOutcome => ({
    ok: false,
    state: "failed",
    error: redact(sentence, token),
    stillRunning,
  });

  let listed: Response;
  try {
    listed = await fetcher(
      `${base}/actions/workflows/${workflowFile}/runs?per_page=${RUNS_PER_PAGE}`,
      {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
        cache: "no-store",
      },
    );
  } catch (error) {
    return fail(
      `Could not reach GitHub to find the running ${subject}: ${messageOf(error)}`,
    );
  }

  if (!listed.ok) {
    const detail = await githubMessage(listed);
    const shared = githubRefusal(listed.status, {
      tokenEnv: BROWSER_CHECK_TOKEN_ENV,
      repo: BROWSER_CHECK_REPO,
      operation: `the ${subject} cancel`,
      detail,
    });
    if (shared !== null) return fail(shared);
    switch (listed.status) {
      case 404:
        return fail(
          `GitHub could not find ${workflowFile} on ${BROWSER_CHECK_REPO} (404), so a running ${subject} cannot be found.${detail}`,
        );
      default:
        return fail(
          `GitHub returned HTTP ${listed.status} while looking for the running ${subject}${wording.unresolved}${detail}`,
        );
    }
  }

  const payload = (await listed.json().catch(() => null)) as
    | { workflow_runs?: unknown }
    | null;
  if (!payload || !Array.isArray(payload.workflow_runs)) {
    return fail(`GitHub's run list could not be read${wording.unresolved}`);
  }

  const active: number[] = [];
  for (const entry of payload.workflow_runs) {
    if (!entry || typeof entry !== "object") {
      return fail(`GitHub's run list could not be read${wording.unresolved}`);
    }
    const run = entry as GithubRun;
    if (typeof run.id !== "number" || typeof run.status !== "string") {
      return fail(`GitHub's run list could not be read${wording.unresolved}`);
    }
    if (run.display_title !== runName) continue;
    if (!TERMINAL_RUN_STATUSES.has(run.status)) active.push(run.id);
  }

  if (active.length === 0) {
    return { ok: true, state: "nothing-running", runIds: [] };
  }

  for (const [index, runId] of active.entries()) {
    let response: Response;
    try {
      response = await fetcher(`${base}/actions/runs/${runId}/cancel`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
        cache: "no-store",
      });
    } catch (error) {
      return fail(
        `Could not reach GitHub to cancel the ${subject}: ${messageOf(error)}`,
        active.slice(index),
      );
    }

    if (response.ok) continue;

    // 404 (gone) and 409 (not in a cancellable state) are not failures: the
    // wait below is the only proof that matters, and it reads the run either
    // way. Every other status means the cancel was refused, which a wait
    // cannot repair.
    if (response.status === 404 || response.status === 409) continue;

    const detail = await githubMessage(response);
    const shared = githubRefusal(response.status, {
      tokenEnv: BROWSER_CHECK_TOKEN_ENV,
      repo: BROWSER_CHECK_REPO,
      operation: `the ${subject} cancel`,
      detail,
    });
    if (shared !== null) return fail(shared, active.slice(index));
    return fail(
      `GitHub returned HTTP ${response.status} when asked to cancel the ${subject}.${detail}`,
      active.slice(index),
    );
  }

  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = Math.max(1, deps.pollIntervalMs ?? CANCEL_POLL_INTERVAL_MS);
  const waitTimeoutMs = deps.waitTimeoutMs ?? CANCEL_WAIT_TIMEOUT_MS;
  const attempts = Math.max(1, Math.ceil(waitTimeoutMs / pollIntervalMs));
  const startedAt = Date.now();

  let stillRunning: number[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    stillRunning = [];
    // A read may not outlive the ceiling either: the attempt count bounds the
    // sleeps, and this bounds the reads, so the whole wait stays inside the
    // caller's budget even when GitHub is slow to answer.
    const timeout = Math.max(
      1,
      Math.min(CANCEL_TIMEOUT_MS, waitTimeoutMs - (Date.now() - startedAt)),
    );
    for (const runId of active) {
      let stopped = false;
      try {
        const response = await fetcher(`${base}/actions/runs/${runId}`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(timeout),
          cache: "no-store",
        });
        if (response.status === 404) {
          stopped = true;
        } else if (response.ok) {
          const run = (await response.json().catch(() => null)) as GithubRun | null;
          stopped =
            typeof run?.status === "string" &&
            TERMINAL_RUN_STATUSES.has(run.status);
        }
      } catch {
        // A transient read failure is "not observed yet": the bound decides.
      }
      if (!stopped) stillRunning.push(runId);
    }

    if (stillRunning.length === 0) {
      return { ok: true, state: "stopped", runIds: active };
    }
    if (attempt < attempts - 1) await sleep(pollIntervalMs);
  }

  // The cancel was issued and the bound expired. Whether that is a failure
  // belongs to the caller: a Restart must not replace what may still be
  // clicking, a Stop records the hold either way.
  return {
    ok: true,
    state: "cancelling",
    runIds: active,
    stillRunning,
    message: redact(
      `The ${subject} did not stop within ${Math.round(waitTimeoutMs / 1_000)} seconds of the cancel request${wording.unconfirmed} Runs still active: ${stillRunning.join(", ")}.`,
      token,
    ),
  };
}

/** What a Restart spends: one OS's browser check, cancelled so it can be replaced. */
export type CancelOutcome =
  | { ok: true; cancelled: false; runIds: [] }
  | { ok: true; cancelled: true; runIds: number[] }
  | { ok: false; step: "cancel"; error: string; stillRunning: number[] };

export async function cancelBrowserCheckRuns(
  os: RunnerOs,
  deps: CancelDeps = {},
): Promise<CancelOutcome> {
  const outcome = await cancelRunsByName(
    {
      workflowFile: BROWSER_CHECK_WORKFLOW_FILE,
      runName: browserCheckRunName(os),
      operation: "restart",
      subject: `${os} browser check`,
    },
    deps,
  );

  switch (outcome.state) {
    case "nothing-running":
      return { ok: true, cancelled: false, runIds: [] };
    case "stopped":
      return { ok: true, cancelled: true, runIds: outcome.runIds };
    case "cancelling":
      // A Restart must not dispatch while the old run may still be clicking, so
      // an unobserved stop is a failure here — the opposite of a Stop's answer.
      return {
        ok: false,
        step: "cancel",
        error: outcome.message,
        stillRunning: outcome.stillRunning,
      };
    case "failed":
      return {
        ok: false,
        step: "cancel",
        error: outcome.error,
        stillRunning: outcome.stillRunning,
      };
  }
}


/**
 * The pool-only workflow — exits held for a chosen number of minutes, no click.
 *
 * A third caller of `dispatchWorkflow`, not a third dispatcher: the token read,
 * the manual fallback, the headers, the ten-second ceiling, the status
 * sentences and the redaction are the generic function's. This section names
 * only what is specific to a pool hold.
 *
 * The switch is a dispatch input here, unlike the click path's repository
 * variable. The console cannot read a repository variable, so a variable would
 * make Start either work or do nothing with no sentence either way; as an
 * input, `enabled` is the run's own first check and a false one fails loudly.
 */

export const POOL_HOLD_REPO = BROWSER_CHECK_REPO;
export const POOL_HOLD_WORKFLOW_FILE = "tuxler-pool.yml";

/** One token dispatches every workflow; a second secret would be a second rotation. */
export const POOL_HOLD_TOKEN_ENV = BROWSER_CHECK_TOKEN_ENV;

/** A dispatch answers 204 with no body, so the workflow page is the destination. */
export const POOL_HOLD_RUN_URL = workflowRunUrl(
  POOL_HOLD_REPO,
  POOL_HOLD_WORKFLOW_FILE,
);

/**
 * The workflow's input names, in one place. The wiring test imports this and
 * compares it with the names `.github/workflows/tuxler-pool.yml` declares, so a
 * rename on either side fails at review time instead of at 3am when Start 422s.
 */
export const POOL_HOLD_INPUTS = {
  os: "os",
  target: "target",
  holdMinutes: "holdMinutes",
  enabled: "enabled",
} as const;

/**
 * How long one hold may last. The floor keeps a start from being a no-op that
 * spends a change; the ceiling is what the workflow's `timeout-minutes` is
 * sized above, so a hold can never be asked for longer than the job can live.
 * The numbers are the proxy policy's, which is what Start validates against.
 */
export const POOL_HOLD_MIN_MINUTES = PROXY_HOLD_MIN_MINUTES;
export const POOL_HOLD_MAX_MINUTES = PROXY_HOLD_MAX_MINUTES;

export type PoolHoldInput = {
  /** Which runner holds exits: `ubuntu`, `windows` or `macos`. */
  os: RunnerOs;
  /** Exits the client fills to, 3-8 — the console's saved size. */
  target: number;
  /** Minutes the exits are held before teardown. */
  holdMinutes: number;
  /** The switch the run checks first; `false` is a red run with a sentence. */
  enabled: boolean;
};

/**
 * The run's display title, which is how the cancel path finds it. The workflow
 * prints the same string; the wiring test compares the two.
 */
export function poolHoldRunName(os: RunnerOs): string {
  return `Tuxler pool (${os})`;
}

/** What a human runs when no dispatch token is configured. */
export function poolHoldCommand(input: PoolHoldInput): string {
  return (
    `gh workflow run ${POOL_HOLD_WORKFLOW_FILE} --ref main ` +
    `-f ${POOL_HOLD_INPUTS.os}=${input.os} ` +
    `-f ${POOL_HOLD_INPUTS.target}=${input.target} ` +
    `-f ${POOL_HOLD_INPUTS.holdMinutes}=${input.holdMinutes} ` +
    `-f ${POOL_HOLD_INPUTS.enabled}=${input.enabled ? "true" : "false"}`
  );
}

export type PoolHoldDeps = {
  /** Injecting `fetch` keeps the tests off the network. */
  fetcher?: typeof fetch;
  /** Injecting the reader keeps the tests off the environment and the Worker context. */
  readSecret?: (name: string) => Promise<string | undefined>;
};

/** A refusal is a sentence, never a throw: the card renders it verbatim. */
function refusePoolHold(reason: string): DispatchOutcome {
  return { ok: false, error: `The pool hold was not dispatched: ${reason}` };
}

/**
 * Hold a pool: one client per operating system, no click.
 *
 * Every value is checked before GitHub is asked, so a hand-edited row cannot
 * dispatch a hold the workflow would refuse three minutes later. The workflow
 * checks the same bounds again because it can also be run by hand.
 */
export async function dispatchPoolHold(
  input: PoolHoldInput,
  deps: PoolHoldDeps = {},
): Promise<DispatchOutcome> {
  if (!(RUNNER_OS_VALUES as readonly string[]).includes(input.os)) {
    return refusePoolHold(
      `${JSON.stringify(input.os)} is not one of ${RUNNER_OS_VALUES.join(", ")}.`,
    );
  }

  if (parseProxyPoolTarget(input.target) === null) {
    return refusePoolHold(
      `the pool target must be a whole number from ${PROXY_POOL_MIN} to ` +
        `${PROXY_POOL_MAX}, got ${JSON.stringify(input.target)}.`,
    );
  }

  if (
    !Number.isInteger(input.holdMinutes) ||
    input.holdMinutes < POOL_HOLD_MIN_MINUTES ||
    input.holdMinutes > POOL_HOLD_MAX_MINUTES
  ) {
    return refusePoolHold(
      `the hold must be a whole number of minutes from ` +
        `${POOL_HOLD_MIN_MINUTES} to ${POOL_HOLD_MAX_MINUTES}.`,
    );
  }

  return dispatchWorkflow({
    repo: POOL_HOLD_REPO,
    workflowFile: POOL_HOLD_WORKFLOW_FILE,
    tokenEnv: POOL_HOLD_TOKEN_ENV,
    action: "pool hold",
    manualCommand: poolHoldCommand(input),
    fetcher: deps.fetcher,
    readSecret: deps.readSecret,
    inputs: {
      [POOL_HOLD_INPUTS.os]: input.os,
      [POOL_HOLD_INPUTS.target]: String(input.target),
      [POOL_HOLD_INPUTS.holdMinutes]: String(input.holdMinutes),
      // One of the workflow's two words, never a truthy string a JS caller
      // happened to pass: the run compares the input to "true" exactly.
      [POOL_HOLD_INPUTS.enabled]: input.enabled ? "true" : "false",
    },
  });
}

/**
 * How long a Stop waits for GitHub to confirm the cancellations.
 *
 * All three systems are asked at once, so this is the whole Stop's budget, not
 * one system's: it is shorter than a Restart's sixty seconds precisely so the
 * operator's Stop still fits inside one request. Past it the answer is
 * "cancelling", not a failure — the hold is written either way.
 */
export const POOL_STOP_WAIT_TIMEOUT_MS = 15_000;

/** The three answers a Stop can observe, all of them successes. */
export type PoolStopState = "stopped" | "cancelling" | "nothing-running";

/**
 * One operating system's stop, already worded. The caller reports the systems
 * separately, so it must not have to re-derive which one failed and why.
 */
export type PoolRunStop =
  | {
      ok: true;
      state: PoolStopState;
      os: RunnerOs;
      /** The pool run's display title, which is how it was found. */
      runName: string;
      runIds: number[];
      /** The operator's sentence for this system, already redacted. */
      message: string;
    }
  | {
      ok: false;
      state: "failed";
      os: RunnerOs;
      runName: string;
      /** The operator's sentence for this system, already redacted. */
      error: string;
      stillRunning: number[];
    };

export type PoolStopOutcome = {
  /** One entry per operating system, in `RUNNER_OS_VALUES` order. */
  results: PoolRunStop[];
  /** False only when some system's cancellation could not be asked for. */
  ok: boolean;
  /** One sentence over all three, so a caller need not re-derive text. */
  message: string;
};

/** Turn the shared cancel's answer into this operating system's stop. */
function poolRunStop(os: RunnerOs, outcome: CancelRunsOutcome): PoolRunStop {
  const runName = poolHoldRunName(os);
  switch (outcome.state) {
    case "nothing-running":
      return {
        ok: true,
        state: "nothing-running",
        os,
        runName,
        runIds: [],
        message: `Nothing was running for the ${os} pool.`,
      };
    case "stopped":
      return {
        ok: true,
        state: "stopped",
        os,
        runName,
        runIds: outcome.runIds,
        message: `The ${os} pool run stopped.`,
      };
    case "cancelling":
      // Still shutting down is a success with a named warning: nothing will
      // dispatch this system again, which is what Stop promised.
      return {
        ok: true,
        state: "cancelling",
        os,
        runName,
        runIds: outcome.runIds,
        message: outcome.message,
      };
    case "failed":
      return {
        ok: false,
        state: "failed",
        os,
        runName,
        error: outcome.error,
        stillRunning: outcome.stillRunning,
      };
  }
}

/**
 * Stop the pool: cancel every operating system's pool run, all at once.
 *
 * Nothing here dispatches, so no sentence may claim a replacement was not
 * dispatched — the sentences come from the stop wording. The three systems are
 * independent, so one refusal must not hide the other two: `Promise.allSettled`
 * means every system is always attempted and always reported.
 */
export async function stopPoolRuns(
  deps: CancelDeps = {},
): Promise<PoolStopOutcome> {
  const cancelled = await Promise.allSettled(
    RUNNER_OS_VALUES.map((os) =>
      cancelRunsByName(
        {
          workflowFile: POOL_HOLD_WORKFLOW_FILE,
          runName: poolHoldRunName(os),
          operation: "stop",
          subject: `${os} pool hold`,
        },
        // The stop's ceiling replaces the restart's for every system. An
        // injected one still wins, because no test should wait fifteen seconds.
        { ...deps, waitTimeoutMs: deps.waitTimeoutMs ?? POOL_STOP_WAIT_TIMEOUT_MS },
      ),
    ),
  );

  const results = cancelled.map((entry, index) => {
    const os = RUNNER_OS_VALUES[index]!;
    if (entry.status === "fulfilled") return poolRunStop(os, entry.value);
    // Unreachable in practice: the client turns every refusal into a sentence.
    // The rejection's reason is deliberately not echoed — it is not redacted,
    // and no string this module returns may carry the token.
    return poolRunStop(os, {
      ok: false,
      state: "failed",
      error: `The ${os} pool hold could not be cancelled: the cancel client failed unexpectedly.`,
      stillRunning: [],
    });
  });

  return {
    ok: results.every((result) => result.ok),
    results,
    message: results
      .map((result) => (result.ok ? result.message : result.error))
      .join(" "),
  };
}

export async function dispatchBrowserCheck(
  input: BrowserCheckInput,
  deps: BrowserCheckDeps = {},
): Promise<DispatchOutcome> {
  if (!(RUNNER_OS_VALUES as readonly string[]).includes(input.os)) {
    return refuse(
      `${JSON.stringify(input.os)} is not one of ${RUNNER_OS_VALUES.join(", ")}.`,
    );
  }

  if (input.targets.length === 0) {
    return refuse("there is no active target to click.");
  }
  for (const entry of input.targets) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      return refuse(`${entry} is not an absolute URL.`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return refuse(`${entry} is not an http(s) URL.`);
    }
  }

  // One of two names, checked as strictly as the OS: a run dispatched with an
  // unknown mode would click a whole segment in something nobody chose.
  if (parseTargetSelection(input.selection) === null) {
    return refuse(
      `${JSON.stringify(input.selection)} is not one of random, rotate.`,
    );
  }

  if (
    !Number.isInteger(input.intervalSeconds) ||
    input.intervalSeconds < BROWSER_CHECK_MIN_INTERVAL_SECONDS ||
    input.intervalSeconds > BROWSER_CHECK_MAX_INTERVAL_SECONDS
  ) {
    return refuse(
      `the interval must be a whole number of seconds from ` +
        `${BROWSER_CHECK_MIN_INTERVAL_SECONDS} to ${BROWSER_CHECK_MAX_INTERVAL_SECONDS}.`,
    );
  }

  if (
    !Number.isInteger(input.windowSeconds) ||
    input.windowSeconds < 1 ||
    input.windowSeconds > MAX_JOB_SECONDS
  ) {
    return refuse(
      `the window must be a whole number of seconds from 1 to ` +
        `${MAX_JOB_SECONDS} (one segment).`,
    );
  }

  // The console's saved size, carried to the client. A read that fails, or a
  // hand-edited row the policy cannot read as a size, is a refusal: a dispatch
  // is not the place to invent a pool nobody chose.
  const readPoolTarget =
    deps.readPoolTarget ?? (async () => (await readProxySettings()).poolTarget);
  let poolTarget: number;
  try {
    poolTarget = await readPoolTarget();
  } catch (error) {
    return refuse(
      `the saved pool target could not be read: ${messageOf(error)}`,
    );
  }
  if (parseProxyPoolTarget(poolTarget) === null) {
    return refuse(
      `the saved pool target must be a whole number from ${PROXY_POOL_MIN} to ` +
        `${PROXY_POOL_MAX}, got ${JSON.stringify(poolTarget)}.`,
    );
  }

  return dispatchWorkflow({
    repo: BROWSER_CHECK_REPO,
    workflowFile: BROWSER_CHECK_WORKFLOW_FILE,
    tokenEnv: BROWSER_CHECK_TOKEN_ENV,
    action: "browser check",
    manualCommand: browserCheckCommand(input, poolTarget),
    fetcher: deps.fetcher,
    readSecret: deps.readSecret,
    inputs: {
      [BROWSER_CHECK_INPUTS.os]: input.os,
      [BROWSER_CHECK_INPUTS.targets]: JSON.stringify(input.targets),
      [BROWSER_CHECK_INPUTS.interval]: String(input.intervalSeconds),
      [BROWSER_CHECK_INPUTS.window]: String(input.windowSeconds),
      [BROWSER_CHECK_INPUTS.selection]: input.selection,
      [BROWSER_CHECK_INPUTS.poolTarget]: String(poolTarget),
    },
  });
}
