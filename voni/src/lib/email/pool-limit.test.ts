/**
 * The pool's effective limit: what the console may promise, not what the
 * operator asked for.
 *
 * The card used to say "1 of 5 exits ready" while the pool held one exit,
 * because it read the saved target as if it were the pool's ceiling. The limit
 * is the smaller of the two, and the helper is the only place that chooses it —
 * so the header, the save receipt and (later) the derived console state cannot
 * disagree with each other or with the pool.
 *
 * A pool that reports nothing usable is a pool whose ceiling the console does
 * not know. Guessing zero would read as "no pool", and guessing the measured
 * one-exit law would be a second place that hardcodes the old cap, so the saved
 * request is the honest fallback: it is the number the operator chose.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { parseHealthReport } from "./proxy-health";
import { PROXY_POOL_TARGET_DEFAULT } from "./proxy-policy";
import {
  effectivePoolLimit,
  poolLimitGap,
  reportedPoolLimit,
} from "./pool-limit";

test("a pool that reports fewer exits than requested wins, and says so", () => {
  const limit = effectivePoolLimit(5, 1);

  assert.equal(limit.limit, 1, "the pool's own ceiling is the limit");
  assert.equal(limit.requested, 5, "the request is still named");
  assert.equal(limit.reported, 1);
  assert.equal(limit.winner, "reported");
  assert.equal(limit.reason, "reported-below-requested");
  assert.equal(poolLimitGap(limit), "1 of 5 requested");
});

test("a report equal to the request leaves the request as the limit", () => {
  const limit = effectivePoolLimit(5, 5);

  assert.equal(limit.limit, 5);
  assert.equal(limit.winner, "requested", "an equal report does not change the limit");
  assert.equal(limit.reason, "reported-meets-requested");
  assert.equal(poolLimitGap(limit), null, "no gap means no sentence about one");
});

test("a report above the request does not raise the limit above what was asked", () => {
  const limit = effectivePoolLimit(3, 8);

  assert.equal(limit.limit, 3, "the operator's ceiling is not raised by the pool");
  assert.equal(limit.requested, 3);
  assert.equal(limit.reported, 8, "the report is kept so a header can explain it");
  assert.equal(limit.winner, "requested");
  assert.equal(limit.reason, "reported-meets-requested");
  assert.equal(poolLimitGap(limit), null);
});

test("a missing or unreadable report falls back to the request, never to zero or one", () => {
  for (const reported of [null, undefined, 0, -2, 2.5, Number.NaN]) {
    const limit = effectivePoolLimit(5, reported);

    assert.equal(limit.limit, 5, `reported ${String(reported)} must not shrink the limit`);
    assert.equal(limit.requested, 5);
    assert.equal(limit.reported, null, "an unusable report is absent, not rounded");
    assert.equal(limit.winner, "requested");
    assert.equal(limit.reason, "reported-missing");
    assert.equal(poolLimitGap(limit), null);
  }
});

test("a garbage request falls back to the saved default rather than rendering zero", () => {
  const limit = effectivePoolLimit(Number.NaN, null);

  assert.ok(limit.limit > 0, "the console never shows a pool of zero exits");
  assert.equal(limit.limit, PROXY_POOL_TARGET_DEFAULT);
  assert.equal(limit.limit, limit.requested);
});

test("the reported limit is read from a live health answer and absent in a stored report", () => {
  const body = {
    ok: true,
    ready: true,
    pool: [
      {
        exitId: "198.51.100.10:40001",
        ip: "198.51.100.10",
        country: "US",
        asn: "7018",
        city: "Austin",
        state: "TX",
      },
    ],
    buckets: [],
    refills: 0,
    reconnects: 0,
    lastError: null,
    session: { state: "connected" },
    liveExitLimit: 1,
  };

  const live = parseHealthReport(body);
  assert.notEqual(live, null);
  assert.equal(
    reportedPoolLimit({ state: "reported", source: "live", health: live! }),
    1,
    "the client's own ceiling reaches the helper",
  );

  const withoutLimit = parseHealthReport({ ...body, liveExitLimit: undefined });
  assert.notEqual(withoutLimit, null);
  assert.equal(
    reportedPoolLimit({ state: "reported", source: "live", health: withoutLimit! }),
    null,
    "a body that carries no ceiling is unknown, not one",
  );

  assert.equal(reportedPoolLimit({ state: "unconfigured" }), null);
  assert.equal(
    reportedPoolLimit({ state: "unreachable", message: "the client is down" }),
    null,
  );
});
