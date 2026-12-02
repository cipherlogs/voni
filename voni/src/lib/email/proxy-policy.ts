/**
 * The proxy card's rules: what the country and the pool target are allowed to be,
 * and how a health report becomes an operator sentence.
 *
 * This module is deliberately free of I/O so the client card can import it. The
 * read itself lives in `proxy-health.ts` and the database boundary in
 * `proxy-settings.ts`; neither of those is allowed to grow a second rule about
 * what counts as a US exit or a valid pool target.
 *
 * The country is not a setting in the "preference" sense. The client refuses an
 * exit that is not US, so the page has nothing to offer but US; a request that
 * names anything else is a client that does not match this console, and the
 * action refuses it. The pool target is a preference, but a bounded one: the
 * client never holds more than eight exits, and five is the size its plan fills
 * to.
 */

import type { RunnerOs } from "./runner-os";

/** The only provider the runner uses today. */
export const PROXY_PROVIDER = "tuxler";
/** The only country the client serves. Not a default — a constraint. */
export const PROXY_COUNTRY = "US";
/** Below this the pool cannot absorb a replacement without a refill. */
export const PROXY_POOL_MIN = 3;
/** The client's hard ceiling (`POOL_MAX`). */
export const PROXY_POOL_MAX = 8;
/** What the pool fills to until the operator chooses another size. */
export const PROXY_POOL_TARGET_DEFAULT = 5;
/** Where the console finds the running client's control API. */
export const PROXY_HEALTH_URL_ENV = "TUXLER_CONTROL_URL";
/** The shortest hold the workflow accepts; below it a start spends a change for nothing. */
export const PROXY_HOLD_MIN_MINUTES = 5;
/** The longest hold the workflow's timeout is sized above. */
export const PROXY_HOLD_MAX_MINUTES = 120;
/** What Start holds when the operator does not choose. */
export const PROXY_HOLD_DEFAULT_MINUTES = 30;
/** The durations the Start control offers; every one is inside 5–120. */
export const PROXY_HOLD_CHOICES = [15, 30, 60, 120] as const;

export type ProxyCountry = typeof PROXY_COUNTRY;

export interface ProxySettings {
  readonly country: ProxyCountry;
  readonly poolTarget: number;
}

/** One ready exit, as `/health` reports it. */
export interface ProxyExitView {
  ip: string;
  /**
   * The relay port the exit answers through. Two exits can share an address and
   * a city (`172.56.16.27` Chicago was measured twice), so the port is what
   * makes five rows countable. Null when an older report did not carry one.
   */
  port: number | null;
  country: string;
  asn: string | null;
  city: string | null;
  state: string | null;
}

/** One address the relay meters changes against. Depth 0 is the root. */
export interface ProxyBucketView {
  clientIpHash: string | null;
  depth?: number;
  parentId?: string | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
}

export interface ProxyFailureView {
  reason: string;
  message: string;
}

/** The part of `/health` the card reads. Extra fields from the client are ignored. */export interface ProxyHealthData {
  ok: boolean;
  ready: boolean;
  pool: ProxyExitView[];
  buckets: ProxyBucketView[];
  /** Change attempts since the client started; a stored report carries it too. */
  refills?: number | null;
  reconnects: number;
  lastError: ProxyFailureView | null;
  /**
   * Whether the pool stopped refilling on purpose, and why: `quota` is a spent
   * change budget, `hard` a refusal another change cannot fix. Absent is "not
   * parked"; a parked pool must never render as merely idle.
   */
  parked?: boolean;
  parkedFor?: ProxyParkedFor;
  /**
   * The pool's own ceiling: how many live exits it can hold. The client states
   * it in `/health`, and a stored report carries the same number in its
   * artifact; null means neither stated one, and the effective-limit helper
   * then falls back to the saved request.
   */
  liveExitLimit?: number | null;
  account: { tier: string; premium: boolean | null; clientIp: string | null } | null;
  session: {
    state: "starting" | "connected" | "failed" | "stopped";
    handshakeMs?: number | null;
    silentForMs?: number | null;
  };
}

/** Where a reported pool came from: the live client, or the last push. */
export type ProxyHealthSource = "live" | "report";

/** Why a pool stopped refilling: a spent budget, or a refusal no change fixes. */
export type ProxyParkedFor = "quota" | "hard" | null;

/** What the server read, before it becomes a sentence. */
export type ProxyHealthRead =
  | { state: "unconfigured" }
  | { state: "unreachable"; message: string }
  | { state: "reported"; source: "live"; health: ProxyHealthData }
  | {
      state: "reported";
      source: "report";
      health: ProxyHealthData;
      /** When the app accepted the report; the card ages it from this. */
      receivedAt: Date;
      runnerOs: RunnerOs;
    };

export type ProxyStatus =
  | "ok"
  | "parked"
  | "client-down"
  | "short-of-exits"
  | "out-of-quota";

/**
 * A stored report older than this is labelled stale. The runner pushes at the
 * end of a Segment (bounded at ~5.6 h), so three hours is comfortably inside a
 * Segment: a report past it cannot be the pool as it is now.
 */
export const PROXY_REPORT_STALE_MS = 3 * 60 * 60 * 1_000;

function reportMillis(at: Date | string | number): number {
  if (at instanceof Date) return at.getTime();
  if (typeof at === "string") return Date.parse(at);
  return at;
}

/**
 * How long ago a stored report arrived, in operator words.
 *
 * Invalid input is not "just now": an age the app cannot read must not make a
 * report look fresh, so it reads as unknown.
 */
export function proxyReportAge(
  receivedAt: Date | string | number,
  now: Date | number = Date.now(),
): string {
  const received = reportMillis(receivedAt);
  const at = typeof now === "number" ? now : now.getTime();
  if (!Number.isFinite(received) || !Number.isFinite(at)) {
    return "at an unknown time";
  }
  const seconds = Math.max(0, Math.floor((at - received) / 1_000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** A report past the threshold is historical, never a live reading. */
export function isProxyReportStale(
  receivedAt: Date | string | number,
  now: Date | number = Date.now(),
  staleAfterMs: number = PROXY_REPORT_STALE_MS,
): boolean {
  const received = reportMillis(receivedAt);
  const at = typeof now === "number" ? now : now.getTime();
  if (!Number.isFinite(received) || !Number.isFinite(at)) return true;
  return at - received >= staleAfterMs;
}

/**
 * One ASN, one spelling. The pool reports digits, Team Cymru reports `AS7018`,
 * and a table cell must not show both forms for one network: `null` (nothing
 * reported) stays `null` so each surface can say so in its own words.
 */
export function asnLabel(asn: string | null | undefined): string | null {
  if (asn === null || asn === undefined) return null;
  const trimmed = asn.trim();
  if (trimmed === "") return null;
  return trimmed.toUpperCase().startsWith("AS") ? trimmed.toUpperCase() : `AS${trimmed}`;
}

export interface ProxyVerdict {
  status: ProxyStatus;
  headline: string;
  detail: string;
}

export const PROXY_STATUS_LABELS: Record<ProxyStatus, string> = {
  ok: "Ready",
  parked: "Parked",
  "client-down": "Client down",
  "short-of-exits": "Short of exits",
  "out-of-quota": "Out of quota",
};

/**
 * The one sentence a parked pool carries.
 *
 * A park is not thin supply: the pool will not refill until it is restarted, so
 * the sentence says what stopped it rather than leaving "0 ready" to look idle.
 * `hard` names the failure that caused the park; without one recorded it still
 * refuses to say nothing.
 */
export function parkedPoolSentence(
  parked: ProxyParkedFor,
  lastError: ProxyFailureView | null,
): string | null {
  if (parked === null) return null;
  if (parked === "quota") return "Parked: the change budget is spent.";
  if (lastError === null) return "Parked: every change was refused.";
  return `Parked: ${failureWords(lastError.reason)}.`;
}

/**
 * The row identity of one exit: the relay port, not the address.
 *
 * The probe recorded two exits at one address *and city*, so `${ip}:${city}` is
 * not an identity — it collapses a real five-exit pool into colliding keys and
 * duplicate-looking rows. A report written before the port existed falls back
 * to the row's position so those rows are still distinct.
 */
export function exitKey(exit: ProxyExitView, index = 0): string {
  return `${exit.ip}:${exit.port ?? `unknown-${index}`}`;
}

/**
 * The country a submitted form names, or `null` when it is not US.
 *
 * Case and surrounding whitespace are not a different country, so `us` is the
 * same answer; `USA`, `GB`, an empty field and anything that is not a string are
 * not, and must never be mapped to a country the client would then serve.
 */
export function parseProxyCountry(value: unknown): ProxyCountry | null {
  if (typeof value !== "string") return null;
  return value.trim().toUpperCase() === PROXY_COUNTRY ? PROXY_COUNTRY : null;
}

/**
 * A whole number of exits, one or more, or null when the value is not one.
 *
 * Shared by every reader of a pool size — a submitted target, a stored target,
 * and the pool's own reported ceiling — so none of them can accept `2.5` or
 * render `0 of 0` while the others refuse it.
 */
export function asPoolSize(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return null;
  }
  return value;
}

/**
 * The pool size a submitted form names, or `null` when it is outside 3–8.
 *
 * A whole number only: the pool counts exits, so `3.5` is not a size. The
 * default is applied by the reader, never by a refusal — a submitted out-of-range
 * value is a refusal, not a quiet reset to five.
 */
export function parseProxyPoolTarget(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  const size = asPoolSize(parsed);
  if (size === null || size < PROXY_POOL_MIN || size > PROXY_POOL_MAX) return null;
  return size;
}

/** The target the client should fill to, defaulting only when nothing valid was stored. */
export function resolveProxyPoolTarget(value: unknown): number {
  return parseProxyPoolTarget(value) ?? PROXY_POOL_TARGET_DEFAULT;
}

/**
 * How long a Start may hold the pool, in whole minutes from 5 to 120.
 *
 * The bounds are the workflow's own, so a value the card offers and a value the
 * action accepts cannot drift. An out-of-range submission is refused rather than
 * clamped: a silent clamp holds the exits for a duration nobody chose.
 */
export function parseProxyHoldMinutes(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (
    !Number.isInteger(parsed) ||
    parsed < PROXY_HOLD_MIN_MINUTES ||
    parsed > PROXY_HOLD_MAX_MINUTES
  ) {
    return null;
  }
  return parsed;
}

/**
 * What a stored row means.
 *
 * The country is always US: a hand-edited `GB` is not a country this console can
 * pass down, so it reads as the constraint rather than as a choice. A stored
 * target outside the range is not a pool size either, so it falls back to five —
 * the reader's default, not a rewrite of the row.
 */
export function resolveProxySettings(
  row: { proxyCountry?: string | null; proxyPoolTarget?: number | null } | null | undefined,
): ProxySettings {
  return {
    country: PROXY_COUNTRY,
    poolTarget: resolveProxyPoolTarget(row?.proxyPoolTarget),
  };
}

/**
 * The last failure in operator words.
 *
 * `lastError.reason` is a protocol-side name (`no-us-exit`, `quota-spent`, …).
 * An operator reading the console needs the fact, not the code; an unknown
 * reason must not be echoed as if the operator could act on it, so it becomes a
 * plain sentence with the code left out.
 */
const FAILURE_WORDS: Record<string, string> = {
  "no-us-exit": "no US exit",
  "quota-spent": "quota spent",
  "relay-silent": "relay silent",
  "not-ready": "the pool is not ready",
  "credential-missing": "no account credential",
  "connect-failed": "the relay could not be reached",
  "redirect-failed": "the relay would not redirect the session",
  "conformance-failed": "the relay's probe checks failed",
  "echo-failed": "the relay's echo check failed",
  "second-connection-failed": "the relay's second connection failed",
  "login-rejected": "the relay refused the login",
  "socket-closed": "the relay closed the session",
  "not-us": "the exit was not in the US",
  hosting: "the exit was a hosting address",
  "lookup-failed": "the exit's owner could not be checked",
  "name-lookup-failed": "the exit's owner did not answer",
  limit: "quota spent",
  "not-entitled": "the account is not entitled to changes",
  "no-change": "the relay did not return an exit",
  "not-available": "no exit was available",
  overloaded: "the relay was overloaded",
  "exit-unavailable": "the exit was unavailable",
  "bad-exit": "the client returned an unusable exit",
  incomplete: "the relay's reply was incomplete",
  unrecognised: "the relay's reply was not understood",
  "listener-failed": "the exit's local port could not be opened",
};

export function failureWords(reason: string | null | undefined): string {
  if (reason === null || reason === undefined || reason === "") {
    return "no failure reported";
  }
  return FAILURE_WORDS[reason] ?? "the client reported a failure";
}

function everyBucketSpent(buckets: ProxyBucketView[]): boolean {
  if (buckets.length === 0) return false;
  return buckets.every(
    (bucket) => bucket.remaining !== null && bucket.remaining <= 0,
  );
}

function nextReset(buckets: ProxyBucketView[]): string | null {
  let earliest: number | null = null;
  for (const bucket of buckets) {
    if (bucket.resetAt === null) continue;
    const at = Date.parse(bucket.resetAt);
    if (Number.isNaN(at)) continue;
    if (earliest === null || at < earliest) earliest = at;
  }
  if (earliest === null) return null;
  return `${new Date(earliest).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function describeCities(pool: ProxyExitView[]): string {
  const cities = [
    ...new Set(
      pool
        .map((exit) => exit.city)
        .filter((city): city is string => city !== null && city !== ""),
    ),
  ];
  if (cities.length === 0) return "The exits did not report a city.";
  return `Cities: ${cities.join(", ")}.`;
}

/**
 * One sentence an operator can act on, drawn from the read.
 *
 * The order is deliberate: a dead client is not "short of exits", because no
 * amount of supply fixes it; an exhausted bucket is not "short of exits" either,
 * because the pool cannot spend its way out; and only then does a live client
 * below its target count as thin supply.
 *
 * `effectiveLimit` is the pool's real ceiling when the caller already knows it —
 * the console does, because the pool reports it. Without it the saved target is
 * read as the ceiling, which is what every other caller assumes. It is taken as
 * given rather than re-resolved: an effective limit of one is a real pool size,
 * while a saved target outside 3–8 is not.
 */
export function describeProxyHealth(
  read: ProxyHealthRead,
  target: number,
  effectiveLimit?: number | null,
): ProxyVerdict {
  const wanted = asPoolSize(effectiveLimit) ?? resolveProxyPoolTarget(target);

  if (read.state === "unconfigured") {
    return {
      status: "client-down",
      headline: "No exit pool yet",
      detail:
        `This card shows the pool of US exits the browser client builds while a ` +
        `Segment runs, and what that run sent back. It is empty because no ` +
        `Segment has run since this console started keeping the results. Start ` +
        `a Segment from the GitHub source card; the pool appears here a couple ` +
        `of minutes into the run. A click without a US exit fails rather than ` +
        `falling back to a direct connection.`,
    };
  }

  if (read.state === "unreachable") {
    return {
      status: "client-down",
      headline: "The client is down",
      detail:
        `${read.message} A click without a US exit fails rather than falling ` +
        `back to a direct connection.`,
    };
  }

  const health = read.health;
  const ready = health.pool.length;

  if (health.session.state !== "connected") {
    const why =
      health.lastError === null
        ? ""
        : ` It reports ${failureWords(health.lastError.reason)}.`;
    return {
      status: "client-down",
      headline: "The client is down",
      detail: `The relay session is ${
        health.session.state === "starting" ? "still starting" : "not running"
      }.${why}`,
    };
  }

  // A park outranks a short pool: no amount of waiting refills it, and the
  // count alone would read as idle supply rather than a stopped pool.
  if (health.parked === true) {
    const parkedFor = health.parkedFor ?? "hard";
    return {
      status: "parked",
      headline: PROXY_STATUS_LABELS.parked,
      detail:
        parkedPoolSentence(parkedFor, health.lastError) ??
        "Parked: every change was refused.",
    };
  }

  if (health.lastError?.reason === "quota-spent" || everyBucketSpent(health.buckets)) {
    const reset = nextReset(health.buckets);
    return {
      status: "out-of-quota",
      headline: "Out of quota",
      detail:
        `Every change bucket is spent, so no refill can start` +
        `${reset === null ? "" : ` until ${reset}`}. Ready exits keep serving; ` +
        `the pool cannot replace them.`,
    };
  }

  const failure =
    health.lastError === null
      ? ""
      : ` Last failure: ${failureWords(health.lastError.reason)}.`;

  if (ready === 0) {
    return {
      status: "short-of-exits",
      headline: "Short of exits",
      detail:
        `No US exit is ready.${failure} A click waits up to ten seconds, then ` +
        `fails rather than falling back.`,
    };
  }

  if (ready < wanted) {
    return {
      status: "short-of-exits",
      headline: `Short of exits: ${ready} of ${wanted} ready`,
      detail: `The pool fills to ${wanted}; a refill starts below three.${failure}`,
    };
  }

  return {
    status: "ok",
    headline: `${ready} of ${wanted} exits ready`,
    detail: describeCities(health.pool),
  };
}
