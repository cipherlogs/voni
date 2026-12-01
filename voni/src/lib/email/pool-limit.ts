/**
 * The pool's effective limit: the smaller of what the operator asked for and
 * what the pool says it can hold.
 *
 * Tuxler keeps one live exit per session, so a saved target of five used to be
 * rendered as "1 of 5 exits ready" — a number the pool could never hold. The
 * console must show the limit it actually has, and say which of the two numbers
 * won so the header can explain a gap rather than just showing a smaller one.
 *
 * The rule lives here, once. The pool header, the save receipt and the derived
 * console state all read it; none of them takes a minimum of its own, so they
 * cannot disagree with each other. When the pool really does hold five — a
 * report that says so — the same helper returns five and no UI code changes.
 *
 * This module is deliberately I/O-free: it takes numbers and a health read that
 * has already been parsed, so the client card can import it.
 */

import {
  PROXY_POOL_TARGET_DEFAULT,
  asPoolSize,
  type ProxyHealthRead,
} from "./proxy-policy";

/** Which of the two numbers is the limit. */
export type PoolLimitWinner = "requested" | "reported";

/**
 * Why that number won.
 *
 * `reported-below-requested` is the only case with a gap to explain; the other
 * two mean the console may state the limit without hedging.
 */
export type PoolLimitReason =
  | "reported-below-requested"
  | "reported-meets-requested"
  | "reported-missing";

export interface EffectivePoolLimit {
  /** The number the console may show. Never zero, never the old one-exit cap. */
  readonly limit: number;
  /** What the operator asked for; kept so a header can name it when it differs. */
  readonly requested: number;
  /** What the pool reported, or null when it reported nothing usable. */
  readonly reported: number | null;
  readonly winner: PoolLimitWinner;
  readonly reason: PoolLimitReason;
}

/**
 * The limit the console may promise.
 *
 * `reported` is the pool's own ceiling (the client's `liveExitLimit`). An
 * absent, zero, negative or fractional report is not a ceiling: a pool that says
 * nothing must not be rendered as a pool of zero exits, and it must not be
 * silently capped to the measured one-exit law either, so the saved request
 * answers in that case. A request the caller cannot read falls back to the same
 * default the settings reader applies.
 */
export function effectivePoolLimit(
  requested: number,
  reported?: number | null,
): EffectivePoolLimit {
  const wanted = asPoolSize(requested) ?? PROXY_POOL_TARGET_DEFAULT;
  const poolSays = asPoolSize(reported);

  if (poolSays === null) {
    return {
      limit: wanted,
      requested: wanted,
      reported: null,
      winner: "requested",
      reason: "reported-missing",
    };
  }

  if (poolSays < wanted) {
    return {
      limit: poolSays,
      requested: wanted,
      reported: poolSays,
      winner: "reported",
      reason: "reported-below-requested",
    };
  }

  return {
    limit: wanted,
    requested: wanted,
    reported: poolSays,
    winner: "requested",
    reason: "reported-meets-requested",
  };
}

/**
 * The pool's ceiling as a health read states it, or null when the read says
 * nothing about one.
 *
 * Both sources answer here: a live client's `/health` states `liveExitLimit`,
 * and a stored Segment report carries the same number in its artifact. A report
 * written before that field existed says nothing, and null is then the honest
 * answer — the helper falls back to the saved request rather than inventing a
 * size. The required-ready count (`minReady`) is never consulted: it is what a
 * run asked for, not what the pool can hold.
 */
export function reportedPoolLimit(read: ProxyHealthRead): number | null {
  if (read.state !== "reported") return null;
  return read.health.liveExitLimit ?? null;
}

/**
 * The gap in operator words — "1 of 5 requested" — or null when there is none.
 *
 * Null rather than "5 of 5": a header that says the pool matches the request is
 * noise, and the surfaces that show the limit already say it once.
 *
 * The console card holds the limit as a number (the derived state does not keep
 * the two inputs), so it calls this form; `poolLimitGap` is the same sentence
 * for callers that still hold the whole `EffectivePoolLimit`.
 */
export function poolLimitGapText(
  limit: number,
  requested: number,
): string | null {
  return limit < requested ? `${limit} of ${requested} requested` : null;
}

export function poolLimitGap(limit: EffectivePoolLimit): string | null {
  if (limit.reason !== "reported-below-requested") return null;
  return poolLimitGapText(limit.limit, limit.requested);
}
