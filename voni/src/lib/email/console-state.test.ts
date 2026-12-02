/**
 * The console state: one pure derivation from the rows the page already reads.
 *
 * The console used to show the same fact more than once and with different
 * answers — three 24-hour totals on three different scopes, clicks-per-day in at
 * least eight places, pool health in two cards. These assertions are about what
 * an operator reads: the number the page shows, the sentence that names it, and
 * the state of the pool after a Stop. They are written against the derivation,
 * never against the shape of a query.
 *
 * The clock is an input, so every age and every staleness verdict is fixed to
 * the fixture's `now` and two derivations of the same rows are the same object
 * in value.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { AffiliateClickRow } from "./clicks";
import type { ClickProducer } from "./click-report";
import type { LiveSnapshot } from "./live";
import { healthFromPoolReport } from "./proxy-health";
import type { ProxyHealthData } from "./proxy-policy";
import type { TuxlerPoolReport } from "./pool-report";
import type { SourceConfig } from "./source-config";
import { RUNNER_OSES, type RunnerOs } from "./runner-os";
import type { TargetView } from "./target-state";
import {
  CONSOLE_WINDOW_HOURS,
  deriveConsoleState,
  type ConsoleRows,
  type FailureGroup,
} from "./console-state";

const NOW = new Date("2026-12-01T18:00:00.000Z");

function target(id: string, enabled = true): TargetView {
  return { id, url: `https://affiliate.example/${id}`, enabled };
}

function config(overrides: Partial<SourceConfig> = {}): SourceConfig {
  return {
    producer: "github",
    enabled: true,
    intervalSeconds: 60,
    windowSeconds: 86_400,
    windowStartHour: 0,
    segmentSeconds: 360,
    restartSeconds: 15,
    stoppedOses: [],
    lastDispatchedAt: null,
    ...overrides,
  };
}

function exit(ip: string, city: string | null = "Austin") {
  return {
    ip,
    port: 40_000 + Number(ip.split(".").at(-1)),
    country: "US",
    asn: "7018",
    city,
    state: city === null ? null : "TX",
  };
}

function health(overrides: Partial<ProxyHealthData> = {}): ProxyHealthData {
  return {
    ok: true,
    ready: true,
    pool: [exit("198.51.100.10")],
    buckets: [],
    refills: 0,
    reconnects: 0,
    lastError: null,
    liveExitLimit: 1,
    account: null,
    session: { state: "connected" },
    ...overrides,
  };
}

/** One operating system's stored pool report, `secondsAgo` before NOW. */
function osReport(os: RunnerOs, ready: number, secondsAgo = 30) {
  return {
    os,
    receivedAt: new Date(NOW.getTime() - secondsAgo * 1_000).toISOString(),
    ok: true,
    ready,
    liveExitLimit: 1,
  };
}

function liveSnapshot(
  overrides: Partial<LiveSnapshot> = {},
): LiveSnapshot {
  return {
    now: NOW.toISOString(),
    windows: [
      { minutes: 5, total: 1, ok: 1, failed: 0 },
      { minutes: 60, total: 12, ok: 10, failed: 2 },
      { minutes: 1440, total: 124, ok: 110, failed: 14 },
    ],
    byOs: RUNNER_OSES.map((os) => ({
      os,
      lastClickAt: null,
      clicksLastHour: 0,
    })),
    failures: [],
    exits: [],
    lastDispatchAt: null,
    enabled: true,
    ...overrides,
  };
}

function clickRow(
  id: string,
  producer: ClickProducer,
  overrides: Partial<AffiliateClickRow> = {},
): AffiliateClickRow {
  return {
    id,
    ranAt: new Date(NOW.getTime() - 60_000),
    target: "https://affiliate.example/a",
    source: null,
    finalUrl: "https://landing.example/",
    status: 200,
    ms: 420,
    userAgent: "Mozilla/5.0",
    device: "desktop",
    browser: "Chrome",
    producer,
    runnerOs: producer === "github" ? "ubuntu" : null,
    passId: null,
    exitIp: null,
    exitCountry: null,
    exitAsn: null,
    proxyKind: "none",
    failureReason: null,
    ...overrides,
  };
}

function totals(total: number) {
  return {
    total,
    byStatus: [{ status: 200, count: total }],
    byDevice: [{ device: "desktop", count: total }],
    avgMs: 420,
  };
}

function rows(overrides: Partial<ConsoleRows> = {}): ConsoleRows {
  return {
    now: NOW,
    targets: [target("a")],
    activeTargets: [target("a")],
    grafanaCheck: {
      enabled: true,
      frequencyMs: 300_000,
      probeIds: [7, 13],
      clicksPerRun: 2,
    },
    grafanaTotals: totals(3_500),
    scopeTotals: totals(3_500),
    rows: [clickRow("g1", "grafana")],
    github: config(),
    proxySettings: { country: "US", poolTarget: 5 },
    proxyHealth: { state: "reported", source: "live", health: health() },
    live: liveSnapshot(),
    scope: null,
    failures: [],
    ...overrides,
  };
}

test("the derivation returns the whole console state from the rows, with no I/O", () => {
  const state = deriveConsoleState(rows());

  assert.deepEqual(
    Object.keys(state).sort(),
    ["clicks", "pace", "pool", "sources", "targets", "volume"],
    "the state is exactly the six sections the console renders",
  );

  assert.equal(state.targets.activeCount, 1);
  assert.equal(state.targets.rows.length, 1);

  assert.deepEqual(state.sources.grafana, {
    id: "grafana",
    label: "Grafana",
    state: "enabled",
    // 5-minute check × 2 probes × 2 clicks.
    clicksPerDay: 1_152,
    clicksLast24h: 3_500,
  });
  assert.equal(state.sources.github.state, "enabled");
  assert.equal(state.sources.github.clicksLast24h, 124);

  assert.equal(state.pool.hold, "scheduled");
  assert.equal(state.pool.live, "live");
  assert.equal(state.pool.ready, 1);
  assert.equal(state.pool.exits.length, 1);
  assert.equal(state.pool.exits[0]?.ip, "198.51.100.10");
  assert.equal(
    state.pool.exits[0]?.os,
    null,
    "a live client read is not attributable to one system",
  );
  assert.equal(state.pool.perOs.length, RUNNER_OSES.length);

  assert.equal(state.clicks.totals.hours, CONSOLE_WINDOW_HOURS);
  assert.equal(state.clicks.totals.total, 3_500);
  assert.equal(state.clicks.scope, "all");
  assert.equal(state.clicks.rows.length, 1);
  assert.equal(state.clicks.rows[0]?.producer, "grafana");
  assert.equal(state.pace.ceiling > 0, true);
});

test("an effective limit below the requested target is reported as effective", () => {
  const state = deriveConsoleState(
    rows({
      proxySettings: { country: "US", poolTarget: 5 },
      proxyHealth: {
        state: "reported",
        source: "live",
        health: health({ liveExitLimit: 1 }),
      },
    }),
  );

  assert.equal(
    state.pool.effectiveLimit,
    1,
    "the pool's own ceiling is what the console promises",
  );
  assert.equal(state.pool.ready, 1, "the exits shown are the pool's own list");

  const unknown = deriveConsoleState(
    rows({
      proxySettings: { country: "US", poolTarget: 5 },
      proxyHealth: {
        state: "reported",
        source: "live",
        health: health({ liveExitLimit: null }),
      },
    }),
  );
  assert.equal(
    unknown.pool.effectiveLimit,
    5,
    "a pool that reports no ceiling must not be read as a pool of one",
  );
});

test("the console reads the pool's own limit from a stored report, not the required count", () => {
  // A pool of five whose gate required three: `minReady: 3` is what the run
  // asked for, `liveExitLimit: 5` is what the pool can hold.
  const report: TuxlerPoolReport = {
    enabled: true,
    minReady: 3,
    liveExitLimit: 5,
    gate: {
      ok: true,
      reason: null,
      detail: null,
      attempts: 1,
      waitedMs: 1_000,
      checkedAt: "2026-12-01T17:59:00.000Z",
      ready: 3,
      exits: [
        { exitId: "e1", ip: "198.51.100.10", country: "US", asn: "7018", city: "Austin", state: "TX" },
        { exitId: "e2", ip: "198.51.100.11", country: "US", asn: "7922", city: "Dallas", state: "TX" },
        { exitId: "e3", ip: "198.51.100.12", country: "US", asn: "22773", city: "Phoenix", state: "AZ" },
      ],
      refills: 0,
      reconnects: 0,
      lastError: null,
      clientLog: null,
    },
    final: null,
  };

  const fromReport = deriveConsoleState(
    rows({
      // Asked for more than any pool can hold, so the report has to answer.
      proxySettings: { country: "US", poolTarget: 8 },
      proxyHealth: {
        state: "reported",
        source: "report",
        health: healthFromPoolReport(report),
        receivedAt: new Date("2026-12-01T17:59:30.000Z"),
        runnerOs: "ubuntu",
      },
    }),
  );

  assert.equal(
    fromReport.pool.effectiveLimit,
    5,
    "the console promises the five exits the report states",
  );
  assert.equal(fromReport.pool.ready, 3, "three of them were ready");

  const fromLive = deriveConsoleState(
    rows({
      proxySettings: { country: "US", poolTarget: 8 },
      proxyHealth: {
        state: "reported",
        source: "live",
        health: health({ liveExitLimit: 5 }),
      },
    }),
  );

  assert.equal(
    fromLive.pool.effectiveLimit,
    fromReport.pool.effectiveLimit,
    "a stored report and a live read of the same pool cannot disagree",
  );
});

test("a stopped hold renders as stopped, never as live", () => {
  const stopped = deriveConsoleState(
    rows({
      github: config({ stoppedOses: [...RUNNER_OSES] }),
      // A report that arrived a moment ago and a live client both say "live".
      proxyHealth: { state: "reported", source: "live", health: health() },
      live: liveSnapshot({
        exits: RUNNER_OSES.map((os) => osReport(os, 0)),
      }),
    }),
  );

  assert.equal(stopped.pool.hold, "stopped");
  assert.equal(
    stopped.pool.live,
    "none",
    "a stopped pool has no live reading, even while a cancel winds down",
  );
  for (const row of stopped.pool.perOs) {
    assert.equal(row.hold, "stopped", `${row.os} is on hold`);
    assert.equal(row.live, "none", `${row.os} is not live while stopped`);
  }

  // One held system is not a stopped pool: the other two keep reporting.
  const partial = deriveConsoleState(
    rows({
      github: config({ stoppedOses: ["ubuntu"] }),
      live: liveSnapshot({
        exits: RUNNER_OSES.map((os) => osReport(os, 1)),
      }),
    }),
  );
  assert.equal(partial.pool.hold, "scheduled");
  assert.equal(partial.pool.live, "live");
  assert.equal(
    partial.pool.perOs.find((row) => row.os === "ubuntu")?.hold,
    "stopped",
  );
  assert.equal(
    partial.pool.perOs.find((row) => row.os === "windows")?.hold,
    "scheduled",
  );
});

test("a disabled source is not a stopped pool", () => {
  const state = deriveConsoleState(
    rows({ github: config({ enabled: false, stoppedOses: [] }) }),
  );

  assert.equal(state.pool.hold, "disabled");
  assert.equal(state.pool.live, "none");
  assert.equal(state.sources.github.state, "disabled");
});

test("volume is computed once, and is the number the pace basis names", () => {
  const state = deriveConsoleState(rows({ github: config({ enabled: false }) }));

  assert.equal(
    state.pace.configured,
    state.volume.clicksPerDay,
    "the pace card's configured rate is the same value, not a second sum",
  );
  assert.equal(
    state.volume.clicksPerDay,
    1_152,
    "one enabled source contributes its own figure",
  );
  assert.equal(
    state.volume.basis.startsWith(`${(1_152).toLocaleString("en-US")} clicks/day`),
    true,
    `the basis sentence names the same figure: ${state.volume.basis}`,
  );
  assert.match(state.volume.basis, /Grafana/);
  assert.match(state.volume.basis, /GitHub/);
});

test("a disabled source contributes zero, and never makes the total unavailable", () => {
  // Ticket 13. "Off" is not "unknown": the source's own rate is 0, the other
  // source's figure still makes up the total, and nothing renders a gap.
  const state = deriveConsoleState(
    rows({ github: config({ enabled: false }) }),
  );

  assert.equal(state.sources.github.state, "disabled");
  assert.equal(
    state.sources.github.clicksPerDay,
    0,
    "a disabled source sends nothing; it is not a missing read",
  );
  assert.equal(state.sources.grafana.state, "enabled");
  assert.equal(
    state.volume.clicksPerDay,
    state.sources.grafana.clicksPerDay,
    "the total is the enabled source's figure",
  );
  assert.doesNotMatch(
    state.volume.basis,
    /could not be read/,
    "a disabled source is not reported as a gap",
  );
  assert.match(state.volume.basis, /0 from the GitHub schedule/);
});

test("an unreadable Grafana check reads as unavailable, never as zero", () => {
  const state = deriveConsoleState(
    rows({
      grafanaCheck: null,
      github: config({ enabled: true }),
    }),
  );

  assert.equal(state.sources.grafana.state, "unavailable");
  assert.equal(
    state.sources.grafana.clicksPerDay,
    null,
    "a rate nobody could read is null, not 0",
  );
  assert.notEqual(state.sources.grafana.clicksPerDay, 0);
  assert.equal(
    state.volume.clicksPerDay,
    state.sources.github.clicksPerDay,
    "the total falls back to the source that could be read",
  );
  assert.match(
    state.volume.basis,
    /Grafana's check could not be read/,
    "the sentence names the gap rather than silently dropping it",
  );
});

test("a Grafana read that failed names the gap instead of counting it as zero", () => {
  const state = deriveConsoleState(
    rows({
      grafanaCheck: null,
      github: config({ enabled: false }),
    }),
  );

  assert.equal(state.sources.grafana.state, "unavailable");
  assert.equal(state.sources.grafana.clicksPerDay, null);
  assert.equal(state.pace.configured, state.volume.clicksPerDay);
  assert.match(state.volume.basis, /Grafana[\s\S]*could not be read/);
});

test("each source's 24-hour total is its own, and a scope never rescales it", () => {
  // US 26/28. The page shows one 24-hour total per scope: Grafana's own, GitHub's
  // own, and the selected scope in the activity surface. Selecting a scope must
  // not move another source's total.
  const all = deriveConsoleState(rows());
  const githubScope = deriveConsoleState(
    rows({ scope: "github", scopeTotals: totals(5_000) }),
  );
  const grafanaScope = deriveConsoleState(
    rows({ scope: "grafana", scopeTotals: totals(9_999) }),
  );

  assert.equal(all.sources.grafana.clicksLast24h, 3_500);
  assert.equal(all.sources.github.clicksLast24h, 124);
  assert.equal(
    githubScope.sources.github.clicksLast24h,
    all.sources.github.clicksLast24h,
    "the GitHub total is the runner window, not the selected scope's aggregate",
  );
  assert.equal(
    githubScope.sources.grafana.clicksLast24h,
    3_500,
    "a GitHub scope leaves Grafana's total alone",
  );
  assert.equal(
    grafanaScope.sources.github.clicksLast24h,
    124,
    "a Grafana scope leaves the GitHub total alone",
  );
  assert.notEqual(
    grafanaScope.sources.github.clicksLast24h,
    grafanaScope.clicks.totals.total,
    "the source total is not read off the activity scope's total",
  );
});

test("the derived pool carries the park, and its cause", () => {
  const parked = deriveConsoleState(
    rows({
      proxyHealth: {
        state: "reported",
        source: "live",
        health: health({ parked: true, parkedFor: "quota", pool: [] }),
      },
    }),
  );
  assert.equal(
    parked.pool.parked,
    "quota",
    "a parked pool is a state the card renders, not a silent stall",
  );

  const hard = deriveConsoleState(
    rows({
      proxyHealth: {
        state: "reported",
        source: "live",
        health: health({ parked: true, parkedFor: "hard", pool: [] }),
      },
    }),
  );
  assert.equal(hard.pool.parked, "hard");

  const cleared = deriveConsoleState(rows());
  assert.equal(cleared.pool.parked, null, "clearing the park clears the state");
});

test("a scope filters totals without changing them", () => {
  const failures: FailureGroup[] = [
    {
      producer: "grafana",
      rows: [{ reason: "no-response", count: 3 }],
    },
    {
      producer: "github",
      rows: [{ reason: "exit-unavailable", count: 2 }],
    },
  ];
  const allRows = [
    clickRow("g1", "grafana"),
    clickRow("h1", "github", { status: null, failureReason: "exit-unavailable" }),
  ];

  const all = deriveConsoleState(
    rows({
      scope: null,
      scopeTotals: totals(3_724),
      rows: allRows,
      failures,
    }),
  );
  const grafana = deriveConsoleState(
    rows({
      scope: "grafana",
      scopeTotals: totals(3_724),
      rows: allRows,
      failures,
    }),
  );

  assert.equal(all.clicks.scope, "all");
  assert.equal(grafana.clicks.scope, "grafana");
  assert.equal(all.clicks.totals.total, 3_724);
  assert.equal(
    grafana.clicks.totals.total,
    3_724,
    "the scope's own total is passed through, never rescaled",
  );

  assert.deepEqual(
    grafana.clicks.rows.map((row) => row.producer),
    ["grafana"],
    "the scope narrows the table",
  );
  assert.equal(all.clicks.rows.length, 2);

  assert.deepEqual(
    grafana.clicks.failures,
    [{ reason: "no-response", count: 3 }],
    "another producer's failure never appears in this scope",
  );
  assert.deepEqual(
    all.clicks.failures.map((failure) => failure.reason).sort(),
    ["exit-unavailable", "no-response"],
    "All merges each producer's reasons once",
  );
});

test("every operating system has a row, and a silent one does not hide the rest", () => {
  const state = deriveConsoleState(
    rows({
      live: liveSnapshot({ exits: [osReport("windows", 1)] }),
    }),
  );

  assert.deepEqual(
    state.pool.perOs.map((row) => row.os),
    [...RUNNER_OSES],
  );

  const ubuntu = state.pool.perOs.find((row) => row.os === "ubuntu");
  const windows = state.pool.perOs.find((row) => row.os === "windows");
  assert.equal(ubuntu?.live, "none");
  assert.equal(ubuntu?.ready, null);
  assert.equal(windows?.live, "live");
  assert.equal(windows?.ready, 1);
  assert.equal(windows?.age, "just now", "the age comes from the injected clock");
});

test("an old report is stale, and two derivations of one input agree", () => {
  const input = rows({
    proxyHealth: {
      state: "reported",
      source: "report",
      health: health(),
      receivedAt: new Date(NOW.getTime() - 3 * 3_600_000),
      runnerOs: "ubuntu",
    },
    live: liveSnapshot({ exits: [osReport("ubuntu", 1, 4 * 3_600)] }),
  });

  const first = deriveConsoleState(input);
  const second = deriveConsoleState(input);

  assert.equal(first.pool.live, "stale");
  assert.equal(
    first.pool.exits[0]?.os,
    "ubuntu",
    "a stored report says which system held the exit",
  );
  assert.equal(first.pool.perOs.find((row) => row.os === "ubuntu")?.live, "stale");
  assert.deepEqual(first, second);
});
