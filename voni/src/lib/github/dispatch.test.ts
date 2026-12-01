/**
 * The shared GitHub dispatch, proved without GitHub: what a missing token, a
 * 204, a 403 body, a 404 and a transport failure each become when the caller
 * names its own repository, workflow, token variable and action, and that the
 * token never reaches a string the panel could render.
 *
 * The second half is the cancel path Stop uses: the same cancel-by-run-name
 * client Restart calls, but worded for stopping, run for all three operating
 * systems at once, and bounded so the whole Stop fits inside one request.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  CANCEL_WAIT_TIMEOUT_MS,
  DISPATCH_TIMEOUT_MS,
  POOL_HOLD_WORKFLOW_FILE,
  POOL_STOP_WAIT_TIMEOUT_MS,
  cancelBrowserCheckRuns,
  browserCheckRunName,
  dispatchWorkflow,
  poolHoldRunName,
  stopPoolRuns,
  workflowRunUrl,
  type DispatchOutcome,
  type PoolStopOutcome,
  type WorkflowDispatch,
} from "./dispatch";

const TOKEN = "ghp_genericsecretvalue456";
const REPO = "cipherlogs/voni";
const WORKFLOW = "browser-check.yml";
const TOKEN_ENV = "GITHUB_DISPATCH_TOKEN";
const ACTION = "browser";

type Call = { url: string; init: RequestInit };

function stubFetch(status: number, body: unknown = null) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(body === null ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

function request(overrides: Partial<WorkflowDispatch> = {}): WorkflowDispatch {
  return {
    repo: REPO,
    workflowFile: WORKFLOW,
    tokenEnv: TOKEN_ENV,
    action: ACTION,
    inputs: { os: "ubuntu", targets: '["https://example.com/a"]' },
    manualCommand: "node scripts/browser-click.mjs --os ubuntu",
    ...overrides,
  };
}

test("a missing token hands back the caller's command and makes no request", async () => {
  const { fetcher, calls } = stubFetch(204);
  const result = await dispatchWorkflow(
    request({ fetcher, readSecret: async () => undefined }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  assert.equal(result.mode, "manual");
  if (result.mode !== "manual") throw new Error("unreachable");
  assert.equal(
    result.fallback.command,
    "node scripts/browser-click.mjs --os ubuntu",
  );
  assert.equal(calls.length, 0, "an unconfigured dispatch must not reach GitHub");
});

test("the token is read from the caller's variable name", async () => {
  const seen: string[] = [];
  const { fetcher } = stubFetch(204);
  await dispatchWorkflow(
    request({
      fetcher,
      readSecret: async (name) => {
        seen.push(name);
        return TOKEN;
      },
    }),
  );

  assert.deepEqual(seen, [TOKEN_ENV]);
});

test("a 204 answers with the workflow's page and sends the caller's inputs", async () => {
  const { fetcher, calls } = stubFetch(204);
  const inputs = { os: "macos", interval: "60" };
  const result = await dispatchWorkflow(
    request({ fetcher, readSecret: async () => TOKEN, inputs }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  assert.equal(result.mode, "dispatched");
  if (result.mode !== "dispatched") throw new Error("unreachable");
  assert.equal(result.runUrl, workflowRunUrl(REPO, WORKFLOW));
  assert.equal(
    result.runUrl,
    "https://github.com/cipherlogs/voni/actions/workflows/browser-check.yml",
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0]!.url,
    "https://api.github.com/repos/cipherlogs/voni/actions/workflows/browser-check.yml/dispatches",
  );
  assert.equal(calls[0]!.init.method, "POST");

  const body = JSON.parse(String(calls[0]!.init.body)) as {
    ref: string;
    inputs: Record<string, string>;
  };
  assert.equal(body.ref, "main");
  assert.deepEqual(body.inputs, inputs);
});

test("the dispatch carries the exact headers, the timeout and no cache", async () => {
  const { fetcher, calls } = stubFetch(204);
  await dispatchWorkflow(request({ fetcher, readSecret: async () => TOKEN }));

  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.deepEqual(headers, {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
    "x-github-api-version": "2022-11-28",
    // GitHub 403s a UA-less request with a body that reads like a permission
    // refusal, so the UA is part of the contract, not decoration.
    "user-agent": "voni-browser",
  });
  assert.equal(calls[0]!.init.cache, "no-store");
  assert.ok(calls[0]!.init.signal, "the dispatch must carry a timeout signal");
});

test("the timeout ceiling is ten seconds", () => {
  assert.equal(DISPATCH_TIMEOUT_MS, 10_000);
});

test("a caller can name its own ref and User-Agent", async () => {
  const { fetcher, calls } = stubFetch(204);
  await dispatchWorkflow(
    request({
      fetcher,
      readSecret: async () => TOKEN,
      ref: "release",
      userAgent: "voni-custom-agent",
    }),
  );

  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers["user-agent"], "voni-custom-agent");
  assert.equal(JSON.parse(String(calls[0]!.init.body)).ref, "release");
});

test("401, 403, 404, 429 and any other status read differently and name the caller", async () => {
  const sentences = new Map<number, string>();

  for (const status of [401, 403, 404, 429, 500]) {
    const { fetcher } = stubFetch(status, {
      message:
        status === 403
          ? "Resource not accessible by integration"
          : `message for ${status}`,
    });
    const result = await dispatchWorkflow(
      request({ fetcher, readSecret: async () => TOKEN }),
    );
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable");
    assert.match(result.error, new RegExp(String(status)));
    sentences.set(status, result.error);
  }

  const unauthorized = sentences.get(401) ?? "";
  assert.match(unauthorized, new RegExp(TOKEN_ENV));
  assert.match(unauthorized, /cipherlogs\/voni/);

  const forbidden = sentences.get(403) ?? "";
  assert.match(forbidden, new RegExp(TOKEN_ENV));
  assert.match(forbidden, /cipherlogs\/voni/);
  assert.match(forbidden, /browser/);
  // GitHub's own explanation survives; the operator needs it to tell a
  // permission refusal from a token that was never issued.
  assert.match(forbidden, /Resource not accessible by integration/);

  const missing = sentences.get(404) ?? "";
  assert.match(missing, /browser-check\.yml/);
  assert.match(missing, /cipherlogs\/voni/);

  const rateLimited = sentences.get(429) ?? "";
  assert.match(rateLimited, /rate-limited/, "a 429 is its own failure mode");
  assert.match(rateLimited, /429/);
  assert.doesNotMatch(
    rateLimited,
    /needs Actions write access|expired|does not exist/,
    "a temporary rate limit must not read as a bad credential or a bad workflow",
  );

  const other = sentences.get(500) ?? "";
  assert.match(other, /browser/);

  assert.equal(new Set(sentences.values()).size, 5);
});

test("a plain-text refusal reaches the operator, not just the status", async () => {
  const fetcher = (async () =>
    new Response("Request forbidden by administrative rules.", {
      status: 403,
      headers: { "content-type": "text/plain" },
    })) as unknown as typeof fetch;

  const result = await dispatchWorkflow(
    request({ fetcher, readSecret: async () => TOKEN }),
  );
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unreachable");
  assert.match(result.error, /administrative rules/);
});

test("a transport failure names the action and redacts the token", async () => {
  const fetcher = (async () => {
    throw new Error(`fetch failed with ${TOKEN}`);
  }) as unknown as typeof fetch;

  const result = await dispatchWorkflow(
    request({ fetcher, readSecret: async () => TOKEN }),
  );

  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unreachable");
  assert.match(result.error, /Could not reach GitHub/);
  assert.match(result.error, /browser/);
  assert.match(result.error, /\[redacted\]/);
  assert.equal(result.error.includes(TOKEN), false);
});

test("no returned string ever contains the token", async () => {
  const outcomes: Array<() => Promise<DispatchOutcome>> = [
    async () => {
      const { fetcher } = stubFetch(204);
      return dispatchWorkflow(request({ fetcher, readSecret: async () => TOKEN }));
    },
    async () => {
      const { fetcher } = stubFetch(204);
      return dispatchWorkflow(
        request({ fetcher, readSecret: async () => undefined }),
      );
    },
    ...[401, 403, 404, 429, 500].map((status) => async () => {
      // A body that echoes the credential back must not reach the operator.
      const { fetcher } = stubFetch(status, { message: `token ${TOKEN} nope` });
      return dispatchWorkflow(request({ fetcher, readSecret: async () => TOKEN }));
    }),
    async () => {
      const fetcher = (async () => {
        throw new Error(`connect failed while sending ${TOKEN}`);
      }) as unknown as typeof fetch;
      return dispatchWorkflow(request({ fetcher, readSecret: async () => TOKEN }));
    },
  ];

  for (const outcome of outcomes) {
    const result = await outcome();
    const text = JSON.stringify(result);
    assert.equal(text.includes(TOKEN), false, text);
  }
});

/**
 * Stop's cancel path.
 *
 * Stop cancels three operating systems in one request, so the ceiling has to be
 * short; it must never word its sentences as a Restart does (", so no
 * replacement was dispatched" is false for a Stop), and a run that has not
 * confirmed within the ceiling is **cancelling** — a success, because the hold
 * is written either way — not a failed cancel.
 */

const STOP_TOKEN = "ghp_poolstopsecretvalue321";
const UBUNTU_POOL = poolHoldRunName("ubuntu");
const WINDOWS_POOL = poolHoldRunName("windows");
const MACOS_POOL = poolHoldRunName("macos");

type PoolRun = { id: number; status: string; display_title: string };
type StopCall = { method: string; path: string };

/**
 * A GitHub that keeps pool runs in memory, refuses the cancels it is told to
 * refuse, and counts how many requests were in flight at once. Every answer
 * costs one microtask, so three concurrent callers are observably concurrent
 * and a caller that took the systems in turn is observably not.
 */
function fakePoolGithub(
  options: {
    runs?: PoolRun[];
    pollsBeforeDone?: number | null;
    /** Cancel refusals, keyed by run id. */
    cancelStatus?: Record<number, number>;
    listStatus?: number;
  } = {},
) {
  const runs = (options.runs ?? []).map((run) => ({ ...run }));
  const calls: StopCall[] = [];
  const polls = new Map<number, number>();
  let inFlight = 0;
  let maxConcurrent = 0;

  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname + url.search });
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    await Promise.resolve();
    try {
      if (method === "GET" && url.pathname.endsWith("/runs")) {
        if (options.listStatus && options.listStatus !== 200) {
          return new Response(JSON.stringify({ message: `list ${options.listStatus}` }), {
            status: options.listStatus,
            headers: { "content-type": "application/json" },
          });
        }
        return Response.json({ total_count: runs.length, workflow_runs: runs });
      }

      const cancel = /\/actions\/runs\/(\d+)\/cancel$/.exec(url.pathname);
      if (method === "POST" && cancel) {
        const refused = options.cancelStatus?.[Number(cancel[1])];
        if (refused) return new Response(null, { status: refused });
        const run = runs.find((entry) => entry.id === Number(cancel[1]));
        if (run) run.status = "cancelling";
        return new Response(null, { status: 202 });
      }

      const poll = /\/actions\/runs\/(\d+)$/.exec(url.pathname);
      if (method === "GET" && poll) {
        const run = runs.find((entry) => entry.id === Number(poll[1]));
        if (!run) return new Response(null, { status: 404 });
        const seen = (polls.get(run.id) ?? 0) + 1;
        polls.set(run.id, seen);
        const done =
          options.pollsBeforeDone !== null &&
          options.pollsBeforeDone !== undefined &&
          seen >= options.pollsBeforeDone;
        return Response.json({ id: run.id, status: done ? "completed" : run.status });
      }

      return new Response(null, { status: 500 });
    } finally {
      inFlight -= 1;
    }
  }) as unknown as typeof fetch;

  return {
    fetcher,
    calls,
    get maxConcurrent() {
      return maxConcurrent;
    },
  };
}

/** No test waits on a timer; the bound is proved by the number of sleeps. */
function fakeSleep() {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

function failureText(result: PoolStopOutcome["results"][number]): string {
  if (result.ok) throw new Error(`expected a failure, got ${result.state}`);
  return result.error;
}

test("a stop's ceiling is shorter than a restart's, so one request can hold it", () => {
  assert.equal(POOL_STOP_WAIT_TIMEOUT_MS, 15_000);
  assert.ok(
    POOL_STOP_WAIT_TIMEOUT_MS < CANCEL_WAIT_TIMEOUT_MS,
    "a stop must not inherit the sixty seconds a restart may spend",
  );
});

test("a stop cancels all three operating systems at once, and only the pool's runs", async () => {
  const github = fakePoolGithub({
    runs: [
      { id: 101, status: "in_progress", display_title: UBUNTU_POOL },
      { id: 102, status: "queued", display_title: WINDOWS_POOL },
      { id: 103, status: "in_progress", display_title: MACOS_POOL },
      // A click run in the same repository: a stop ends the pool, not a click.
      { id: 104, status: "in_progress", display_title: browserCheckRunName("ubuntu") },
    ],
    pollsBeforeDone: 1,
  });
  const { waits, sleep } = fakeSleep();

  const outcome = await stopPoolRuns({
    fetcher: github.fetcher,
    readSecret: async () => STOP_TOKEN,
    sleep,
  });

  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.deepEqual(
    outcome.results.map((result) => [result.os, result.state, result.runName]),
    [
      ["ubuntu", "stopped", "Tuxler pool (ubuntu)"],
      ["windows", "stopped", "Tuxler pool (windows)"],
      ["macos", "stopped", "Tuxler pool (macos)"],
    ],
  );
  assert.deepEqual(
    github.calls
      .filter((call) => call.method === "POST")
      .map((call) => call.path)
      .sort(),
    [
      `/repos/${REPO}/actions/runs/101/cancel`,
      `/repos/${REPO}/actions/runs/102/cancel`,
      `/repos/${REPO}/actions/runs/103/cancel`,
    ],
  );
  assert.ok(
    github.maxConcurrent >= 3,
    "the three systems are cancelled together, not one after another",
  );
  assert.equal(
    github.calls.some((call) => call.path.includes("/runs/104/")),
    false,
    "a click run is never cancelled by a stop",
  );
  for (const list of github.calls.filter((call) => call.path.includes("/runs?"))) {
    assert.match(
      list.path,
      new RegExp(`${POOL_HOLD_WORKFLOW_FILE}/runs`),
      "a stop reads the pool workflow, not the click one",
    );
  }
  assert.equal(waits.length, 0, "both reads are done on the first observation");
  assert.deepEqual(
    JSON.parse(JSON.stringify(outcome)),
    outcome,
    "the per-system result must survive a request boundary",
  );
});

test("a run that has not confirmed within the ceiling is cancelling, with success", async () => {
  const github = fakePoolGithub({
    runs: [
      { id: 201, status: "in_progress", display_title: UBUNTU_POOL },
      { id: 202, status: "completed", display_title: WINDOWS_POOL },
      { id: 203, status: "completed", display_title: MACOS_POOL },
    ],
    pollsBeforeDone: null,
  });
  const { waits, sleep } = fakeSleep();

  const outcome = await stopPoolRuns({
    fetcher: github.fetcher,
    readSecret: async () => STOP_TOKEN,
    sleep,
  });

  assert.equal(
    outcome.ok,
    true,
    "an unconfirmed stop is a success: the hold is written either way",
  );

  const ubuntu = outcome.results[0]!;
  assert.equal(ubuntu.state, "cancelling");
  assert.equal(ubuntu.ok, true);
  assert.equal("error" in ubuntu, false, "still cancelling is not a failed cancel");
  assert.equal(ubuntu.message.includes("201"), true, "the sentence names the run");
  assert.match(ubuntu.message, /did not stop within 15 seconds/);
  assert.match(ubuntu.message, /still cancelling/);
  assert.doesNotMatch(
    ubuntu.message,
    /no replacement/i,
    "a stop dispatches no replacement, so it must not claim one",
  );

  assert.deepEqual(
    outcome.results.slice(1).map((result) => result.state),
    ["nothing-running", "nothing-running"],
  );
  assert.equal(
    waits.length,
    7,
    "15 s at a 2 s interval is eight observations and seven sleeps",
  );
  assert.ok(waits.every((ms) => ms === 2_000));
  assert.equal(
    github.calls.filter((call) => call.method === "POST").length,
    1,
    "one cancel request, not a retry loop",
  );
});

test("nothing running is a success and costs no cancel request", async () => {
  const github = fakePoolGithub({
    runs: [{ id: 301, status: "completed", display_title: UBUNTU_POOL }],
  });
  const { waits, sleep } = fakeSleep();

  const outcome = await stopPoolRuns({
    fetcher: github.fetcher,
    readSecret: async () => STOP_TOKEN,
    sleep,
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(
    outcome.results.map((result) => result.state),
    ["nothing-running", "nothing-running", "nothing-running"],
  );
  assert.equal(
    github.calls.filter((call) => call.method === "POST").length,
    0,
    "there was nothing to cancel",
  );
  assert.equal(waits.length, 0);
  assert.match(outcome.message, /Nothing was running/);
});

test("one refused cancel does not stop the other two systems", async () => {
  const github = fakePoolGithub({
    runs: [
      { id: 401, status: "in_progress", display_title: UBUNTU_POOL },
      { id: 402, status: "in_progress", display_title: WINDOWS_POOL },
      { id: 403, status: "in_progress", display_title: MACOS_POOL },
    ],
    cancelStatus: { 402: 403 },
    pollsBeforeDone: 1,
  });

  const outcome = await stopPoolRuns({
    fetcher: github.fetcher,
    readSecret: async () => STOP_TOKEN,
    sleep: async () => {},
  });

  assert.equal(outcome.ok, false, "a refused cancel is still a failure");
  assert.deepEqual(
    outcome.results.map((result) => result.state),
    ["stopped", "failed", "stopped"],
    "all three are always attempted, so one refusal cannot hide the others",
  );
  const windows = outcome.results[1]!;
  assert.match(failureText(windows), /403/);
  assert.match(failureText(windows), /GITHUB_BURST_TOKEN/);
  assert.doesNotMatch(failureText(windows), /no replacement/i);
});

test("a stop without the token fails every system and sends nothing", async () => {
  const github = fakePoolGithub({
    runs: [{ id: 501, status: "in_progress", display_title: UBUNTU_POOL }],
  });

  const outcome = await stopPoolRuns({
    fetcher: github.fetcher,
    readSecret: async () => undefined,
    sleep: async () => {},
  });

  assert.equal(outcome.ok, false);
  assert.deepEqual(
    outcome.results.map((result) => result.state),
    ["failed", "failed", "failed"],
  );
  assert.equal(github.calls.length, 0, "no token means no request");
  for (const result of outcome.results) {
    assert.match(failureText(result), /GITHUB_BURST_TOKEN/);
    assert.doesNotMatch(failureText(result), /no replacement/i);
  }
});

test("no sentence a stop returns contains the token", async () => {
  const runs: PoolRun[] = [
    { id: 601, status: "in_progress", display_title: UBUNTU_POOL },
  ];
  const deps = { sleep: async () => {}, readSecret: async () => STOP_TOKEN };
  const echoToken = (async () =>
    new Response(JSON.stringify({ message: `token ${STOP_TOKEN} nope` }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const outcomes = await Promise.all([
    stopPoolRuns({ ...deps, fetcher: echoToken }),
    stopPoolRuns({
      ...deps,
      fetcher: fakePoolGithub({ runs, cancelStatus: { 601: 403 } }).fetcher,
    }),
    stopPoolRuns({
      ...deps,
      fetcher: fakePoolGithub({ runs, pollsBeforeDone: null }).fetcher,
    }),
    stopPoolRuns({
      ...deps,
      fetcher: (async () => {
        throw new Error(`connect failed while sending ${STOP_TOKEN}`);
      }) as unknown as typeof fetch,
    }),
  ]);

  for (const outcome of outcomes) {
    const text = JSON.stringify(outcome);
    assert.equal(text.includes(STOP_TOKEN), false, text);
  }

  // The two inputs that carried the credential say so, rather than dropping it
  // silently: an account number in a sentence is evidence, not noise.
  for (const outcome of [outcomes[0]!, outcomes[3]!]) {
    assert.match(JSON.stringify(outcome), /\[redacted\]/);
  }
});

test("a restart keeps its own wording: the client is shared, the sentence is not", async () => {
  const github = fakePoolGithub({
    runs: [
      {
        id: 701,
        status: "in_progress",
        display_title: browserCheckRunName("ubuntu"),
      },
    ],
    pollsBeforeDone: null,
  });

  const result = await cancelBrowserCheckRuns("ubuntu", {
    fetcher: github.fetcher,
    readSecret: async () => STOP_TOKEN,
    sleep: async () => {},
    waitTimeoutMs: 2_000,
    pollIntervalMs: 1_000,
  });

  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unreachable");
  assert.equal(result.step, "cancel");
  assert.match(result.error, /did not stop within 2 seconds/);
  assert.match(
    result.error,
    /no replacement was dispatched/,
    "a restart did not dispatch one, and must say so",
  );
  assert.deepEqual(result.stillRunning, [701]);
});
