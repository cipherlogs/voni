/**
 * The one state the `/email` console renders.
 *
 * The console used to compute the same facts more than once — the 24-hour click
 * total on three different scopes, clicks-per-day in at least eight places, pool
 * health in two cards, the target list twice — so two panels could disagree and
 * neither was obviously wrong. This module is the single derivation: the page
 * reads its rows once, hands them here, and every section renders a field of the
 * result. No component recomputes a number.
 *
 * It is pure on purpose. There is no database, no fetch, no `next/*`, and no
 * clock read that was not passed in: `now` is an input, so an age, a staleness
 * verdict and two renders of the same rows all agree. Every rule it applies
 * already lives in a module the rest of the app uses, and this file calls those
 * rules rather than restating them:
 *
 * - the effective pool limit is `pool-limit.ts`, never a second minimum;
 * - "the pool is stopped" is the hold `pool-control.ts` writes, read the same
 *   way the proxy card reads it (every system held);
 * - a stale report is `proxy-policy.ts`'s threshold;
 * - a source's clicks-per-day is `volume.ts` or `sources.ts`, and the pace
 *   range is `pace.ts`;
 * - a click is scoped by `click-report.ts`'s producer, and a row is the shape
 *   `clicks.ts` returns.
 *
 * Two rules here are structural rather than cosmetic, because they were the two
 * contradictions the console shipped with:
 *
 * - `volume.clicksPerDay` is computed once and handed to `pace.configured`, so
 *   the aggregate and the schedule's rate cannot differ.
 * - A stopped pool has no live reading: `pool.live` and `pool.perOs[].live` are
 *   `"none"` whenever the pool is not scheduled, so a Stop can never render as
 *   Live-then-Stale. Disabled (the source is off) is a different fact from
 *   stopped (the operator held it), and both are different from a crash.
 */

import type { AffiliateClickRow } from "./clicks";
import type { ClickProducer, ClickProxyKind } from "./click-report";
import type { LiveSnapshot } from "./live";
import { formatCount } from "./format";
import {
  UNSAVED_INTERVAL_SECONDS,
  UNSAVED_WINDOW_SECONDS,
  paceRange,
} from "./pace";
import {
  effectivePoolLimit,
  reportedPoolLimit,
} from "./pool-limit";
import {
  isProxyReportStale,
  proxyReportAge,
  type ProxyExitView,
  type ProxyHealthRead,
  type ProxyParkedFor,
  type ProxySettings,
} from "./proxy-policy";
import type { SourceConfig } from "./source-config";
import { RUNNER_OSES, type RunnerOs } from "./runner-os";
import { clicksPerDay as runnerClicksPerDay } from "./sources";
import type { TargetView } from "./target-state";
import { clicksPerDay as grafanaClicksPerDay } from "./volume";

/**
 * The window every console total is measured over.
 *
 * One figure, because the console shows one 24-hour total per scope: a second
 * window constant anywhere else is how two panels end up counting different
 * hours.
 */
export const CONSOLE_WINDOW_HOURS = 24;

/** "Top failures" is a short list, not a log. */
export const CONSOLE_FAILURE_LIMIT = 5;

/** The two sources whose own facts the console states once each. */
export type ConsoleSourceId = "grafana" | "github";

/**
 * Whether a source is running. `unavailable` is the read itself failing —
 * "we could not see the check" — which is not the same as "the operator turned
 * it off", and must never render as either a zero or an off switch.
 */
export type SourceState = "enabled" | "disabled" | "unavailable";

/** One source's own numbers, so the enabled indicator and the rate are one read. */
export interface SourceView {
  id: ConsoleSourceId;
  label: string;
  state: SourceState;
  /** Clicks/day this source is configured to send; null when it could not be read. */
  clicksPerDay: number | null;
  /** Clicks this source recorded in the console's window. */
  clicksLast24h: number;
}

/**
 * Why the pool is or is not running.
 *
 * `disabled` is the source switch; `stopped` is the operator's hold. They are
 * kept apart because they send the operator to different controls.
 */
export type PoolHold = "scheduled" | "stopped" | "disabled";

/** How current the pool reading is. `none` is nothing to read, or nothing running. */
export type PoolLive = "live" | "stale" | "none";

/** One exit the pool holds, labelled with the system that reported it. */
export interface PoolExitView extends ProxyExitView {
  /** The system whose run reported this exit; null for a live client read. */
  os: RunnerOs | null;
}

/** One operating system's share of the pool: its hold, its report, its exits. */
export interface OsPoolView {
  os: RunnerOs;
  hold: PoolHold;
  live: PoolLive;
  /** Exits that system last reported ready; null when it never reported. */
  ready: number | null;
  /** When its newest report arrived, ISO; null when it never reported. */
  reportedAt: string | null;
  /** How long ago that was, in words; null when it never reported. */
  age: string | null;
}

/** Clicks for one trailing window, with the window stated once. */
export interface WindowTotals {
  hours: number;
  total: number;
  byStatus: { status: number | null; count: number }[];
  byDevice: { device: string | null; count: number }[];
  avgMs: number | null;
}

/** The scope the activity section is narrowed to. `all` is every producer. */
export type ClickScope = ClickProducer | "all";

/** One failure reason, grouped for the scope it belongs to. */
export interface FailureView {
  reason: string;
  count: number;
}

/** One click as the table renders it: serialisable, with the producer kept. */
export interface ClickRow {
  id: string;
  ranAt: string;
  target: string;
  source: string | null;
  status: number | null;
  ms: number | null;
  finalUrl: string | null;
  userAgent: string | null;
  device: string | null;
  browser: string | null;
  exitIp: string | null;
  exitCountry: string | null;
  exitAsn: string | null;
  proxyKind: ClickProxyKind | null;
  failureReason: string | null;
  producer: ClickProducer;
  runnerOs: RunnerOs | null;
}

/** The one clicks-per-day figure, and the sentence that says what it counts. */
export interface ConsoleVolume {
  clicksPerDay: number;
  basis: string;
}

export interface ConsoleState {
  targets: { rows: TargetView[]; activeCount: number };
  sources: { grafana: SourceView; github: SourceView };
  pool: {
    hold: PoolHold;
    live: PoolLive;
    /**
     * Why the pool stopped refilling, or null when it is still trying. A parked
     * pool is stated once by the pool card; it must never look merely idle.
     */
    parked: ProxyParkedFor;
    effectiveLimit: number;
    ready: number;
    exits: PoolExitView[];
    perOs: OsPoolView[];
  };
  volume: ConsoleVolume;
  pace: {
    configured: number;
    measured: number;
    ceiling: number;
    range: [number, number];
  };
  clicks: {
    totals: WindowTotals;
    failures: FailureView[];
    rows: ClickRow[];
    scope: ClickScope;
  };
}

/** The part of Grafana's check the console counts clicks from. */
export interface GrafanaCheckRow {
  enabled: boolean;
  frequencyMs: number;
  probeIds: readonly number[];
  clicksPerRun: number;
}

/** An aggregate the caller already read; the derivation supplies the window. */
export type ConsoleTotals = Omit<WindowTotals, "hours">;

/** One producer's grouped failure reasons, as the caller read them. */
export interface FailureGroup {
  producer: ClickProducer;
  rows: readonly FailureView[];
}

/**
 * The rows the page already reads, unchanged.
 *
 * Every field here is a read `/email` performs today — the targets, the
 * Grafana check, the two click aggregates, the page of click rows, the GitHub
 * source row, the proxy settings and read, and the live snapshot. Nothing is
 * fetched or recomputed behind this type: the page passes what it has, so
 * rewiring it to the console is a deletion of duplicate arithmetic rather than
 * an extra query.
 *
 * `grafanaCheck: null` is the read failing, not the check being off. `scope` is
 * the resolved `?source=` value — `null` is All.
 */
export interface ConsoleRows {
  now: Date;
  targets: readonly TargetView[];
  /**
   * The enabled subset of `targets`, derived once by the caller.
   *
   * The pace and the runner summary both count "the targets that will actually
   * run", and the page needs the same list to hand `summariseRunnerClicks`.
   * Passing it in is what keeps that derivation to one filter: `targets` stays
   * the card's full list, this stays the one the arithmetic uses.
   */
  activeTargets: readonly TargetView[];
  grafanaCheck: GrafanaCheckRow | null;
  /** Click totals for the window, Grafana only. */
  grafanaTotals: ConsoleTotals;
  /** Click totals for the window, for the selected scope. */
  scopeTotals: ConsoleTotals;
  /** One page of click rows for the selected scope, newest first. */
  rows: readonly AffiliateClickRow[];
  github: SourceConfig | null;
  proxySettings: ProxySettings;
  proxyHealth: ProxyHealthRead;
  live: LiveSnapshot;
  scope: ClickProducer | null;
  /** Grouped failure reasons by producer; the scope selects which apply. */
  failures?: readonly FailureGroup[];
}

/** The one producer the console schedules itself. */
const GITHUB: ConsoleSourceId = "github";

function inScope(scope: ClickScope, producer: ClickProducer): boolean {
  return scope === "all" || scope === producer;
}

/** Clicks/day Grafana's check sends, or null when its read failed. */
function grafanaVolume(check: GrafanaCheckRow | null): number | null {
  if (check === null) return null;
  if (!check.enabled) return 0;
  return grafanaClicksPerDay(
    check.frequencyMs,
    check.probeIds.length,
    check.clicksPerRun,
  );
}

/** Clicks/day the runner source's saved schedule is worth; 0 when it is off. */
function githubVolume(config: SourceConfig | null, targetCount: number): number {
  if (config === null || !config.enabled) return 0;
  return runnerClicksPerDay(
    config.intervalSeconds,
    config.windowSeconds,
    config.segmentSeconds,
    config.restartSeconds,
    targetCount,
    RUNNER_OSES.length,
  );
}

/**
 * The sentence beside the one clicks-per-day figure.
 *
 * It names the same number it is handed and says which sources made it, so a
 * reader never has to reconcile the aggregate with a card's own rate. A source
 * whose read failed is named as a gap rather than counted as zero: "we could
 * not read it" and "it sends nothing" are different facts.
 */
function volumeBasis(
  total: number,
  grafana: number | null,
  github: number,
): string {
  const head = `${formatCount(total)} clicks/day`;
  const parts: string[] = [];

  if (grafana === null) {
    parts.push("Grafana's check could not be read, so its volume is not counted");
  } else {
    parts.push(`${formatCount(grafana)} from Grafana's check`);
  }
  parts.push(`${formatCount(github)} from the GitHub schedule`);

  if (total === 0 && grafana !== null) {
    return `${head}: no enabled source is scheduled to send clicks.`;
  }
  return `${head}: ${parts.join(" and ")}.`;
}

/** One grouped failure list for the scope, merged by reason and capped. */
function failureViews(
  scope: ClickScope,
  groups: readonly FailureGroup[],
): FailureView[] {
  const counts = new Map<string, number>();
  for (const group of groups) {
    if (!inScope(scope, group.producer)) continue;
    for (const row of group.rows) {
      const reason = row.reason.trim();
      if (reason === "" || row.count <= 0) continue;
      counts.set(reason, (counts.get(reason) ?? 0) + row.count);
    }
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    // Most frequent first, reason as the tie-break: the same order every render.
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
    .slice(0, CONSOLE_FAILURE_LIMIT);
}

function toClickRow(row: AffiliateClickRow): ClickRow {
  return {
    id: row.id,
    ranAt: row.ranAt.toISOString(),
    target: row.target,
    source: row.source,
    status: row.status,
    ms: row.ms,
    finalUrl: row.finalUrl,
    userAgent: row.userAgent,
    device: row.device,
    browser: row.browser,
    exitIp: row.exitIp,
    exitCountry: row.exitCountry,
    exitAsn: row.exitAsn,
    proxyKind: row.proxyKind,
    failureReason: row.failureReason,
    producer: row.producer,
    runnerOs: row.runnerOs,
  };
}

/**
 * Fold the rows into the one state the console renders.
 *
 * Every number in the result is computed here exactly once: the 24-hour total
 * per scope, the clicks-per-day figure and its basis, the pace figures, the
 * ready count, the effective limit, each system's hold and liveness, and the
 * active target count. Two calls with the same input return equal state.
 */
export function deriveConsoleState(input: ConsoleRows): ConsoleState {
  const { activeTargets } = input;

  // --- sources -------------------------------------------------------------
  const grafanaPerDay = grafanaVolume(input.grafanaCheck);
  const githubPerDay = githubVolume(input.github, activeTargets.length);

  const grafana: SourceView = {
    id: "grafana",
    label: "Grafana",
    state:
      input.grafanaCheck === null
        ? "unavailable"
        : input.grafanaCheck.enabled
          ? "enabled"
          : "disabled",
    clicksPerDay: grafanaPerDay,
    clicksLast24h: input.grafanaTotals.total,
  };

  const githubWindow =
    input.live.windows.find(
      (window) => window.minutes === CONSOLE_WINDOW_HOURS * 60,
    )?.total ?? 0;

  const github: SourceView = {
    id: GITHUB,
    label: "GitHub",
    state: input.github?.enabled === true ? "enabled" : "disabled",
    clicksPerDay: githubPerDay,
    clicksLast24h: githubWindow,
  };

  // --- volume and pace: one number, handed to both -------------------------
  // A source that could not be read contributes nothing rather than a guessed
  // figure, and the basis sentence says so; everything else is the sum of the
  // two rates each source already owns.
  const clicksPerDay = (grafanaPerDay ?? 0) + githubPerDay;
  const volume: ConsoleVolume = {
    clicksPerDay,
    basis: volumeBasis(clicksPerDay, grafanaPerDay, githubPerDay),
  };

  const paceSettings = {
    intervalSeconds: input.github?.intervalSeconds ?? UNSAVED_INTERVAL_SECONDS,
    windowSeconds: input.github?.windowSeconds ?? UNSAVED_WINDOW_SECONDS,
    targetCount: activeTargets.length,
    osCount: RUNNER_OSES.length,
  };
  const range = paceRange(paceSettings);
  const measuredLastHour =
    input.live.windows.find((window) => window.minutes === 60)?.total ?? 0;

  // --- pool ----------------------------------------------------------------
  const stopped = new Set(input.github?.stoppedOses ?? []);
  const scheduled = input.github?.enabled === true;
  const stoppedEverywhere = RUNNER_OSES.every((os) => stopped.has(os));

  const hold: PoolHold = !scheduled
    ? "disabled"
    : stoppedEverywhere
      ? "stopped"
      : "scheduled";

  const reported =
    input.proxyHealth.state === "reported" ? input.proxyHealth : null;
  const exitsReportedBy =
    input.proxyHealth.state === "reported" &&
    input.proxyHealth.source === "report"
      ? input.proxyHealth.runnerOs
      : null;
  const exits: PoolExitView[] = (reported?.health.pool ?? []).map((exit) => ({
    ...exit,
    os: exitsReportedBy,
  }));

  // The park is a fact the card states, not something it infers from an empty
  // pool: a relay that refuses every change carries the cause here.
  const parked: ProxyParkedFor =
    reported?.health.parked === true
      ? (reported.health.parkedFor ?? "hard")
      : null;

  // A stopped or disabled pool has no live reading — even while a cancel is
  // still winding down, and even though the last report is still on the row.
  // That is the rule that stops a Stop rendering as Live-then-Stale.
  const live: PoolLive =
    hold !== "scheduled"
      ? "none"
      : reported === null
        ? "none"
        : input.proxyHealth.state === "reported" &&
            input.proxyHealth.source === "report" &&
            isProxyReportStale(input.proxyHealth.receivedAt, input.now)
          ? "stale"
          : "live";

  const reportsByOs = new Map(input.live.exits.map((row) => [row.os, row]));
  const perOs: OsPoolView[] = RUNNER_OSES.map((os) => {
    const osHold: PoolHold = !scheduled
      ? "disabled"
      : stopped.has(os)
        ? "stopped"
        : "scheduled";
    const report = reportsByOs.get(os);

    return {
      os,
      hold: osHold,
      live:
        osHold !== "scheduled" || report === undefined
          ? "none"
          : isProxyReportStale(report.receivedAt, input.now)
            ? "stale"
            : "live",
      ready: report?.ready ?? null,
      reportedAt: report?.receivedAt ?? null,
      age:
        report === undefined
          ? null
          : proxyReportAge(report.receivedAt, input.now),
    };
  });

  // --- clicks --------------------------------------------------------------
  const scope: ClickScope = input.scope ?? "all";

  return {
    targets: { rows: [...input.targets], activeCount: activeTargets.length },
    sources: { grafana, github },
    pool: {
      hold,
      live,
      parked,
      // The helper picks the limit, so the console cannot promise a number the
      // pool does not report. `reported` is `null` when the pool said nothing.
      effectiveLimit: effectivePoolLimit(
        input.proxySettings.poolTarget,
        reportedPoolLimit(input.proxyHealth),
      ).limit,
      ready: exits.length,
      exits,
      perOs,
    },
    volume,
    pace: {
      // The same value, not a second sum: the aggregate and the schedule's
      // configured rate are one figure.
      configured: clicksPerDay,
      measured: Math.round(measuredLastHour * 24),
      ceiling: range.maxPerDay,
      range: [range.minPerDay, range.maxPerDay],
    },
    clicks: {
      // The totals are the scope's own read, passed through unchanged: a scope
      // narrows what is shown, it never rescales a number.
      totals: { hours: CONSOLE_WINDOW_HOURS, ...input.scopeTotals },
      failures: failureViews(scope, input.failures ?? []),
      rows: input.rows
        .filter((row) => inScope(scope, row.producer))
        .map(toClickRow),
      scope,
    },
  };
}
