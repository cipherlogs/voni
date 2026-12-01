/**
 * The pool gate: the one thing between a dispatched Segment and a Click.
 *
 * The workflow refuses to click unless this reports the ready US exits the run
 * asked the pool for, so its rules are checked here rather than trusted to a
 * shell step. Two promises matter more than the rest: the wait is bounded, and a
 * refusal names why — a gate that hangs or that fails without a sentence is a run
 * nobody can diagnose. Nothing in the report may carry the account.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  POOL_GATE_FALLBACK_TARGET,
  POOL_GATE_HANDSHAKE_MS,
  POOL_GATE_POLL_MS,
  POOL_GATE_TIMEOUT_MS,
  POOL_REPORT_PATH,
  attachClientLog,
  buildPoolReport,
  evaluatePoolGate,
  finalSnapshot,
  gateTimeoutMs,
  mergeFinalReport,
  MAX_CLIENT_LOG_CHARS,
  readClientLogTail,
  redactCredentials,
  requestedTarget,
  requiredReady,
  waitForPoolGate,
  writePoolReport,
} from "./browser-pool-gate.mjs";

const VONI = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(VONI, "scripts", "browser-pool-gate.mjs");

const EXIT = (n: number) => ({
  exitId: `exit-${n}`,
  ip: `198.51.100.${n}`,
  country: "US",
  asn: "7018",
  city: "Dallas",
  state: "Texas",
});

const THREE = [EXIT(11), EXIT(12), EXIT(13)];

function health(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    ready: 3,
    pool: THREE,
    buckets: [
      {
        clientIpHash: "0123456789abcdef",
        used: 4,
        limit: 10,
        remaining: 6,
        resetAt: "2026-11-26T13:26:00.000Z",
      },
    ],
    reconnects: 0,
    refills: 5,
    lastError: null,
    account: { tier: "free", premium: false, clientIp: "203.0.113.9" },
    session: { state: "connected", frames: ["LIMITS_INFO"] },
    ...overrides,
  };
}

/** A clock the test moves, so a bounded wait is checked without waiting. */
function fakeClock() {
  let ms = 1_000;
  return {
    now: () => ms,
    sleep: async (delay: number) => {
      ms += delay;
    },
    at: () => ms,
  };
}

/** A control port that answers from a list, one entry per request. */
function scriptedClient(replies: Array<Record<string, unknown> | Error | number>) {
  let index = 0;
  const fetcher = (async () => {
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return new Response("no", { status: reply });
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetcher, calls: () => index };
}

test("three ready US exits are a gate a Click may pass", () => {
  const verdict = evaluatePoolGate(health());
  assert.equal(verdict.ok, true);
  assert.equal(verdict.reason, null);
  assert.equal(verdict.ready, 3);
  assert.equal(verdict.exits.length, 3);
  assert.equal(verdict.refills, 5);
});

test("fewer than three exits is a refusal that says how short it is", () => {
  const verdict = evaluatePoolGate(health({ ready: 2, pool: THREE.slice(0, 2) }));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "short-of-exits");
  assert.equal(verdict.retryable, true, "a refill may still fill the pool");
  assert.match(verdict.detail ?? "", /2 of 3/);
});

test("an exit the runner could not use is refused, never counted", () => {
  const verdict = evaluatePoolGate(
    health({
      ready: 4,
      pool: [...THREE, { ...EXIT(14), country: "DE" }],
    }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "no-us-exit");
  assert.equal(verdict.retryable, false, "waiting cannot turn a German exit into a US one");
});

test("a client that failed is named at once, not waited on", () => {
  const verdict = evaluatePoolGate(
    health({
      ok: false,
      ready: 0,
      pool: [],
      lastError: { reason: "credential-missing", message: "no relay credential configured" },
      parked: true,
      session: { state: "failed", frames: [] },
    }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "credential-missing");
  assert.equal(verdict.retryable, false);
});

test("a silence the pool can heal does not end the gate", () => {
  const verdict = evaluatePoolGate(
    health({
      ready: 0,
      pool: [],
      parked: false,
      lastError: {
        reason: "relay-silent",
        message: "the relay did not answer the change within 20000 ms",
      },
      session: { state: "connected", frames: [] },
    }),
  );
  assert.equal(verdict.ok, false);
  assert.notEqual(
    verdict.reason,
    "relay-silent",
    "the pool reconnects a silent session; the gate must keep waiting for it",
  );
  assert.equal(verdict.retryable, true, "the gate keeps polling to its deadline");
});

test("an exhausted account is quota-spent, not a thin supply", () => {
  const verdict = evaluatePoolGate(
    health({
      ready: 1,
      pool: THREE.slice(0, 1),
      buckets: [
        { clientIpHash: null, used: 10, limit: 10, remaining: 0, resetAt: "2026-11-26T13:26:00.000Z" },
      ],
    }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "quota-spent");
  assert.equal(verdict.retryable, false);
});

test("the wait polls until the third exit arrives, then stops", async () => {
  const clock = fakeClock();
  const client = scriptedClient([
    health({ ready: 0, pool: [] }),
    health({ ready: 1, pool: THREE.slice(0, 1) }),
    health(),
  ]);

  const verdict = await waitForPoolGate({
    controlUrl: "http://127.0.0.1:41000",
    timeoutMs: 60_000,
    pollMs: 1_000,
    fetcher: client.fetcher,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(verdict.ok, true);
  assert.equal(verdict.attempts, 3, "it stopped on the first passing report");
  assert.equal(client.calls(), 3, "and asked the control port no more times");
  assert.ok(verdict.waitedMs < 60_000);
});

test("the wait is bounded and keeps the last reason, which is the report's why", async () => {
  const clock = fakeClock();
  const client = scriptedClient([health({ ready: 1, pool: THREE.slice(0, 1) })]);

  const verdict = await waitForPoolGate({
    controlUrl: "http://127.0.0.1:41000",
    timeoutMs: 5_000,
    pollMs: 1_000,
    fetcher: client.fetcher,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "short-of-exits");
  assert.match(verdict.detail ?? "", /1 of 3/);
  assert.equal(verdict.waitedMs, 5_000, "the bound is the timeout, not a lucky poll");
  assert.ok(verdict.attempts >= 5);
});

test("a control port that never answers is a bounded refusal too", async () => {
  const clock = fakeClock();
  const client = scriptedClient([new Error("connect ECONNREFUSED 127.0.0.1:41000")]);

  const verdict = await waitForPoolGate({
    controlUrl: "http://127.0.0.1:41000",
    timeoutMs: 3_000,
    pollMs: 1_000,
    fetcher: client.fetcher,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "control-unreachable");
  assert.match(verdict.detail ?? "", /ECONNREFUSED/);
  assert.equal(verdict.waitedMs, 3_000);
});

test("the report names every exit, its city and ASN, the refills and the failure", () => {
  const verdict = evaluatePoolGate(health());
  const report = buildPoolReport({ gate: { ...verdict, attempts: 2, waitedMs: 4_000 } });

  assert.equal(report.minReady, POOL_GATE_FALLBACK_TARGET);
  assert.equal(report.gate.ok, true);
  assert.equal(report.gate.attempts, 2);
  assert.equal(report.gate.waitedMs, 4_000);
  assert.equal(report.gate.refills, 5);
  assert.deepEqual(
    report.gate.exits.map((exit: { ip: string; city: string; asn: string }) => [
      exit.ip,
      exit.city,
      exit.asn,
    ]),
    THREE.map((exit) => [exit.ip, exit.city, exit.asn]),
  );

  const refused = buildPoolReport({
    gate: evaluatePoolGate(health({ ready: 0, pool: [] })),
  });
  assert.equal(refused.gate.ok, false);
  assert.equal(refused.gate.reason, "short-of-exits");
  assert.match(refused.gate.detail, /0 of 3/, "a failed gate says why");
  assert.deepEqual(refused.final, null, "a gate that failed has no run to report on");
});

test("no credential reaches the report or the file it is written to", () => {
  const account = "operator@example.test";
  const password = "correct-horse-battery";
  const env = { TUXLER_USERNAME: account, TUXLER_PASSWD: password };

  const verdict = evaluatePoolGate(
    health({
      ok: false,
      ready: 0,
      pool: [],
      lastError: { reason: "connect-failed", message: `login failed for ${account}` },
      parked: true,
      session: { state: "failed", frames: [] },
    }),
  );
  const report = buildPoolReport({ gate: verdict, env });
  const text = JSON.stringify(report);

  assert.ok(!text.includes(account), "the report carried the account");
  assert.ok(!text.includes(password), "the report carried the password");
  assert.match(text, /\[redacted\]/);

  const dir = mkdtempSync(join(tmpdir(), "pool-report-"));
  try {
    const path = join(dir, "pool-report.json");
    writePoolReport(path, report);
    const written = readFileSync(path, "utf8");
    assert.ok(!written.includes(account));
    assert.ok(!written.includes(password));
    assert.equal(JSON.parse(written).gate.reason, "connect-failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.equal(redactCredentials(`a ${account} b`, env), "a [redacted] b");
  assert.equal(
    redactCredentials("198.51.100.11 and 7018", env),
    "198.51.100.11 and 7018",
    "an exit address and an ASN are the proof, not a credential",
  );
});

test("a final snapshot adds the run's counts and keeps the gate's verdict", () => {
  const gate = buildPoolReport({ gate: evaluatePoolGate(health()) });
  const final = finalSnapshot(
    health({ ready: 4, pool: [EXIT(21), EXIT(22), EXIT(23), EXIT(24)], refills: 17, reconnects: 1 }),
    null,
    "2026-11-25T12:00:00.000Z",
  );

  const merged = mergeFinalReport(gate, final);
  assert.equal(merged.gate.ok, true, "the gate's verdict is not rewritten by the end state");
  assert.equal(merged.final.refills, 17);
  assert.equal(merged.final.reconnects, 1);
  assert.equal(merged.final.exits.length, 4);
  assert.equal(merged.final.checkedAt, "2026-11-25T12:00:00.000Z");

  const lost = finalSnapshot(undefined, "the control port did not answer", "2026-11-25T12:00:01.000Z");
  const stillMerged = mergeFinalReport(gate, lost);
  assert.equal(stillMerged.final.ok, false);
  assert.match(stillMerged.final.error, /did not answer/);
});

test("the gate is the requested exit count, one handshake each, and a report beside the screenshots", () => {
  // The rule that replaced the fixed three: a five-exit run waits for five, and
  // the bound grows with it, so a healthy five-exit pool is not failed for being
  // slow. Three handshakes is the old three minutes, unchanged.
  assert.equal(POOL_GATE_HANDSHAKE_MS * 3, 180_000);
  assert.equal(gateTimeoutMs(3), 180_000);
  assert.equal(gateTimeoutMs(5), 300_000);
  assert.equal(POOL_GATE_TIMEOUT_MS, gateTimeoutMs(POOL_GATE_FALLBACK_TARGET));
  assert.ok(POOL_GATE_POLL_MS > 0 && POOL_GATE_POLL_MS < POOL_GATE_TIMEOUT_MS);
  assert.equal(POOL_REPORT_PATH, "pool-report.json");
});

test("the requested target is the run's own variable, and three when it names none", () => {
  assert.equal(requestedTarget({ TUXLER_POOL_TARGET: "5" }), 5);
  assert.equal(requestedTarget({ TUXLER_POOL_TARGET: " 3 " }), 3);
  assert.equal(requestedTarget({}), POOL_GATE_FALLBACK_TARGET);
  assert.equal(
    requestedTarget({ TUXLER_POOL_TARGET: "five" }),
    POOL_GATE_FALLBACK_TARGET,
    "a target the client would refuse to start on is not a number to wait for",
  );
});

test("a five-exit run needs five ready exits, not three", () => {
  const five = [EXIT(11), EXIT(12), EXIT(13), EXIT(14), EXIT(15)];

  const four = evaluatePoolGate(
    health({ ready: 4, pool: five.slice(0, 4), liveExitLimit: 5 }),
    5,
  );
  assert.equal(four.ok, false, "four ready exits are short of a five-exit target");
  assert.equal(four.reason, "short-of-exits");
  assert.equal(four.retryable, true, "the fifth handshake may still land");
  assert.equal(four.required, 5);
  assert.match(four.detail ?? "", /4 of 5/);

  const complete = evaluatePoolGate(health({ ready: 5, pool: five, liveExitLimit: 5 }), 5);
  assert.equal(complete.ok, true);
  assert.equal(complete.required, 5);
  assert.equal(complete.liveExitLimit, 5);
});

test("the target is capped by the exits the client can actually hold", () => {
  // A single-session client cannot produce five exits; asking for them would
  // fail a healthy pool forever. The limit the client reports wins when it is
  // smaller, and the report still says which target was asked for.
  assert.equal(requiredReady({ liveExitLimit: 1 }, 5), 1);
  assert.equal(requiredReady({ liveExitLimit: 3 }, 5), 3);
  assert.equal(requiredReady({ liveExitLimit: 8 }, 5), 5, "a larger pool is not a larger ask");
  assert.equal(requiredReady(null, 5), 5, "nothing read yet still states what the run asked for");

  const verdict = evaluatePoolGate(
    health({ ready: 1, pool: [EXIT(14)], liveExitLimit: 1 }),
    5,
  );
  assert.equal(verdict.ok, true);
  assert.equal(verdict.required, 1);
});

test("a parent exit counts toward the target without being counted as leasable", () => {
  // A five-exit pool dials four child sessions through the root's exit. That
  // root answers and is reported ready, but it is never leased, so the pool can
  // hand out four while reporting five. The gate requires the ready count the
  // pool publishes (parents included) and never a fifth leasable exit, which no
  // five-exit pool could offer.
  const five = [EXIT(11), EXIT(12), EXIT(13), EXIT(14), EXIT(15)];
  const verdict = evaluatePoolGate(health({ ready: 5, pool: five, liveExitLimit: 5 }), 5);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.exits.length, 5, "the parent is one of the five the report names");
  assert.equal(requiredReady({ liveExitLimit: 5 }, 5), 5, "the requirement is the target, not target + 1");
});

test("a five-exit wait covers five handshakes, not the three-minute bound", async () => {
  const clock = fakeClock();
  const five = [EXIT(11), EXIT(12), EXIT(13), EXIT(14), EXIT(15)];
  const client = scriptedClient([
    health({ ready: 4, pool: five.slice(0, 4), liveExitLimit: 5 }),
  ]);

  const verdict = await waitForPoolGate({
    controlUrl: "http://127.0.0.1:41000",
    target: 5,
    pollMs: 60_000,
    fetcher: client.fetcher,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "short-of-exits");
  assert.equal(verdict.required, 5);
  assert.equal(verdict.waitedMs, gateTimeoutMs(5), "the deadline is five handshakes");
  assert.ok(verdict.waitedMs > 180_000, "three minutes would have failed a healthy five-exit pool");
});


function gateEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "TUXLER_ENABLED",
    "TUXLER_CONTROL_URL",
    "TUXLER_POOL_TARGET",
  ]) {
    delete childEnv[name];
  }
  return Object.assign(childEnv, env);
}

function runGate(
  env: Record<string, string>,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
    cwd: VONI,
    env: gateEnv(env),
    encoding: "utf8",
    timeout: 30_000,
  });
}

/**
 * The same run, without blocking this process: a scripted client served from a
 * test is only answered while the test's own event loop is free.
 */
function runGateAsync(
  env: Record<string, string>,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: VONI,
      env: gateEnv(env),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout, stderr }));
  });
}

test("the gate refuses to run at all while the flag is off", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-off-"));
  try {
    const path = join(dir, "pool-report.json");
    const result = runGate({ TUXLER_ENABLED: "false" }, ["--report", path]);
    assert.equal(result.status, 2, "the workflow skips this step; a manual run must not pass");
    assert.match(result.stderr, /TUXLER_ENABLED/);
    assert.throws(() => readFileSync(path, "utf8"), "a disabled gate writes no report");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gate with no control address fails fast and writes the reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-nourl-"));
  try {
    const path = join(dir, "pool-report.json");
    const result = runGate({ TUXLER_ENABLED: "true" }, ["--report", path]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /TUXLER_CONTROL_URL/);
    const report = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(report.gate.ok, false);
    assert.equal(report.gate.reason, "bad-control-url");
    assert.equal(report.gate.ready, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate cannot click, because it holds no browser", () => {
  const text = readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(text, /playwright|chromium|newContext/i, "the gate is not a click path");
  // The account is read once, only so a report can scrub it; it is never printed.
  assert.doesNotMatch(text, /console\.[a-z]+\([^)]*TUXLER_(?:USERNAME|PASSWD|PASSWORD|EMAIL)/);
});

test("a gate that could not reach the client carries the client's own reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-log-"));
  const account = "operator@example.test";
  const env = { TUXLER_USERNAME: account, TUXLER_PASSWD: "correct-horse-battery" };
  try {
    const log = join(dir, "tuxler-client.log");
    writeFileSync(
      log,
      [
        `tuxler-proxy: serving 127.0.0.1:41000`,
        `{"ok":false,"lastError":{"reason":"credential-missing","message":"login for ${account} was refused"}}`,
        `tuxler-proxy: relay closed the session`,
      ].join("\n"),
    );

    const tail = readClientLogTail(log, 2);
    assert.ok(tail !== null);
    assert.match(tail, /relay closed/, "the tail keeps the last lines, not the whole file");
    assert.doesNotMatch(tail, /serving 127\.0\.0\.1:41000/, "the earliest lines are dropped");
    assert.equal(readClientLogTail(join(dir, "absent.log")), null, "no log is not an error");

    const report = buildPoolReport({
      gate: { ...evaluatePoolGate(null), clientLog: tail },
      env,
    });
    const text = JSON.stringify(report);
    assert.match(text, /relay closed the session/, "the client's reason is in the artifact");
    assert.ok(!text.includes(account), "the account is not");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gate that ran short of exits carries the client's own reason too", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-short-log-"));
  const account = "operator@example.test";
  const env = { TUXLER_USERNAME: account, TUXLER_PASSWD: "correct-horse-battery" };
  try {
    const log = join(dir, "tuxler-client.log");
    writeFileSync(
      log,
      [
        `tuxler-proxy: serving 127.0.0.1:41000`,
        `tuxler-proxy: login for ${account} accepted`,
        `tuxler-proxy: refill returned 1 exit, 2 short of the gate`,
      ].join("\n"),
    );

    const verdict = evaluatePoolGate(health({ ready: 1, pool: THREE.slice(0, 1) }));
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, "short-of-exits", "the port opened; only the pool was thin");

    const report = buildPoolReport({ gate: attachClientLog(verdict, log), env });
    assert.equal(report.gate.reason, "short-of-exits");
    assert.match(
      report.gate.clientLog ?? "",
      /2 short of the gate/,
      "a thin pool quotes the client's log, not only an unreachable port",
    );
    assert.ok(
      !JSON.stringify(report).includes(account),
      "the tail is redacted like the rest of the report",
    );
    assert.match(report.gate.clientLog, /login for \[redacted\] accepted/);

    const passed = attachClientLog(evaluatePoolGate(health()), log);
    assert.ok(!("clientLog" in passed), "a passing gate reads no log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a huge client log is quoted by its end, not rejected as one oversized field", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-log-cap-"));
  try {
    const log = join(dir, "tuxler-client.log");
    const inventory = Array.from({ length: 40 }, (_, at) => `refill #${at} ${"x".repeat(900)}`);
    writeFileSync(log, [...inventory, "refill #40 reason=limit the bucket is spent"].join("\n"));

    const tail = readClientLogTail(log);
    assert.ok(tail !== null);
    assert.ok(
      tail.length <= MAX_CLIENT_LOG_CHARS,
      "the quote stays inside the report parser's field cap",
    );
    assert.match(tail, /the bucket is spent/, "the end of the log is the part kept");

    const report = buildPoolReport({
      gate: attachClientLog(evaluatePoolGate(health({ ready: 0, pool: [] })), log),
      env: {},
    });
    assert.ok(
      JSON.stringify(report).length < 16_000,
      "an oversized quote would make the whole gate record unparseable",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a report path the workflow uploads is written, even from a failed gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-write-"));
  try {
    const path = join(dir, POOL_REPORT_PATH);
    writePoolReport(path, buildPoolReport({ gate: evaluatePoolGate(null) }));
    const report = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(report.gate.ok, false);
    assert.equal(report.gate.reason, "control-unreachable");
    writeFileSync(path, JSON.stringify({ ...report, gate: { ...report.gate, reason: "quota-spent" } }));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).gate.reason, "quota-spent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a silence the pool reconnects from is not a terminal gate", () => {
  // A real run failed at 44 s on `relay-silent` while the reconnect that cured it
  // was already under way. The deadline is what bounds a silence, not the verdict.
  const verdict = evaluatePoolGate(
    health({
      ready: 0,
      pool: [],
      lastError: { reason: "relay-silent", message: "the relay did not answer the change" },
      session: { state: "failed", frames: [] },
    }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.retryable, true, "the pool repairs a silence by reconnecting");
});

test("a session failure that no reconnect repairs is terminal", () => {
  const verdict = evaluatePoolGate(
    health({
      ready: 0,
      pool: [],
      lastError: { reason: "login-rejected", message: "the account was refused" },
      session: { state: "failed", frames: [] },
    }),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "login-rejected");
  assert.equal(verdict.retryable, false, "waiting cannot fix a rejected login");
});

test("one live exit satisfies the gate when the client reports the protocol limit", () => {
  // A session owns one live exit: a newer change kills the older port. A run held
  // one ready US exit and was failed as short-of-exits against a target of three.
  const verdict = evaluatePoolGate(
    health({ ready: 1, pool: [EXIT(14)], liveExitLimit: 1 }),
  );
  assert.equal(verdict.ok, true);
  assert.equal(verdict.ready, 1);
});

test("the artifact carries the count the run asked for and the limit the pool holds", () => {
  // Ticket 22 reads these from the stored report, so the gate must write both:
  // a required count alone cannot tell five exits from five given a one-session
  // client.
  const five = [EXIT(11), EXIT(12), EXIT(13), EXIT(14), EXIT(15)];
  const verdict = evaluatePoolGate(health({ ready: 5, pool: five, liveExitLimit: 5 }), 5);
  const report = buildPoolReport({ gate: verdict, env: {} });

  assert.equal(report.minReady, 5, "the required count is the target");
  assert.equal(report.liveExitLimit, 5, "and the pool's own ceiling rides beside it");
  assert.equal(report.gate.required, 5);

  const single = buildPoolReport({
    gate: evaluatePoolGate(health({ ready: 1, pool: [EXIT(14)], liveExitLimit: 1 }), 5),
    env: {},
  });
  assert.equal(single.minReady, 1, "a one-session client is required to hold one, not five");
  assert.equal(single.liveExitLimit, 1, "and the report says why the ask was cut down");
});

test("a failed gate writes its report and no click row; a pool-only run cannot fail one", async () => {
  // The click path: the gate refuses this pool at once (a rejected login is not a
  // state a refill heals), writes the reason, and exits non-zero — so the click
  // step that follows never runs and no click row exists. The pool-only run reads
  // the same client and exits 0: `--final` is the report half, not the gate's
  // readiness rule, and a held pool that is short is a fact to display.
  const refusedHealth = health({
    ok: false,
    ready: 1,
    pool: [EXIT(14)],
    liveExitLimit: 5,
    lastError: { reason: "login-rejected", message: "the account was refused" },
    parked: true,
    session: { state: "failed", frames: [] },
  });
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(refusedHealth));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const controlUrl = `http://127.0.0.1:${port}`;

  const dir = mkdtempSync(join(tmpdir(), "gate-poolonly-"));
  try {
    const clickReport = join(dir, "click-report.json");
    const click = await runGateAsync(
      { TUXLER_ENABLED: "true", TUXLER_CONTROL_URL: controlUrl, TUXLER_POOL_TARGET: "5" },
      ["--report", clickReport],
    );
    assert.equal(click.status, 1, "the click path is refused, so its next step never runs");
    assert.match(click.stderr, /login-rejected/, "the refusal names the client's own reason");

    const refused = JSON.parse(readFileSync(clickReport, "utf8"));
    assert.equal(refused.gate.ok, false);
    assert.equal(refused.gate.reason, "login-rejected");
    assert.equal(refused.gate.required, 5, "the failure states what the run asked for");

    const poolReport = join(dir, "pool-report.json");
    const poolOnly = await runGateAsync(
      { TUXLER_ENABLED: "true", TUXLER_CONTROL_URL: controlUrl, TUXLER_POOL_TARGET: "5" },
      ["--final", "--report", poolReport],
    );
    assert.equal(poolOnly.status, 0, "a held pool that is short is reported, never a failed run");
    assert.match(poolOnly.stdout, /final/);

    const stored = JSON.parse(readFileSync(poolReport, "utf8"));
    assert.equal(stored.final.ok, true, "the end-of-run half records the client it read");
    assert.equal(stored.final.ready, 1);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pool-only workflow runs only the report half of the gate", () => {
  // `tuxler-pool.yml` reuses this script's writer (`--final`) for its per-minute
  // health report. If that invocation ever lost the flag, a short pool would end
  // the hold instead of reporting it — the readiness rule belongs to a click.
  const workflow = readFileSync(
    resolve(VONI, "..", ".github/workflows/tuxler-pool.yml"),
    "utf8",
  );
  const invocations = workflow.match(/browser-pool-gate\.mjs[^\n]*/g) ?? [];
  assert.ok(invocations.length > 0, "the hold reports health through this script");
  for (const invocation of invocations) {
    assert.match(invocation, /--final/, "the pool-only run never runs the click gate");
  }
});

