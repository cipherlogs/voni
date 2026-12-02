/**
 * The proxy card's rules, proved where they can be broken.
 *
 * Two things on `/email` are constraints rather than preferences: the country is
 * US and nothing else, and the pool target is a whole number from three to eight.
 * Both are refused server-side, so this file proves the parsers reject what the
 * form would never send, and then reads the action's own body to prove the
 * refusal happens before a write and before the input is trusted.
 *
 * The pool target has to mean something after it is saved, so the last test
 * carries a saved value into the real pool and reads its effective target back:
 * the number is validated, then capped to the one exit Tuxler keeps live.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { POOL_MAX, POOL_TARGET, createExitPool } from "@/lib/tuxler/pool";
import {
  PROXY_COUNTRY,
  asnLabel,
  PROXY_POOL_MAX,
  PROXY_POOL_MIN,
  PROXY_POOL_TARGET_DEFAULT,
  PROXY_PROVIDER,
  PROXY_HOLD_CHOICES,
  PROXY_HOLD_DEFAULT_MINUTES,
  PROXY_HOLD_MAX_MINUTES,
  PROXY_HOLD_MIN_MINUTES,
  describeProxyHealth,
  exitKey,
  failureWords,
  isProxyReportStale,
  parkedPoolSentence,
  parseProxyCountry,
  parseProxyHoldMinutes,
  parseProxyPoolTarget,
  proxyReportAge,
  resolveProxySettings,
  type ProxyExitView,
  type ProxyHealthData,
  type ProxyHealthRead,
} from "./proxy-policy";

const here = dirname(fileURLToPath(import.meta.url));
const actionsSource = readFileSync(
  join(here, "../../app/email/actions.ts"),
  "utf8",
);
const settingsSource = readFileSync(join(here, "proxy-settings.ts"), "utf8");
const schemaSource = readFileSync(join(here, "../db/schema.ts"), "utf8");

/** One exported action's body, from its declaration to the next `export`. */
function fnBody(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `${name} is exported`);
  const end = source.indexOf("\nexport ", start + 1);
  return source.slice(start, end === -1 ? source.length : end);
}

test("US is the only country the card accepts; every other value is refused", () => {
  assert.equal(PROXY_COUNTRY, "US");
  assert.equal(PROXY_PROVIDER, "tuxler");
  assert.equal(parseProxyCountry("US"), "US");
  assert.equal(parseProxyCountry("us"), "US", "case is not a different country");
  assert.equal(parseProxyCountry(" US "), "US", "whitespace is not a different country");

  for (const refused of ["GB", "CA", "USA", "U", "", "  ", null, undefined, 1, ["US"]]) {
    assert.equal(
      parseProxyCountry(refused),
      null,
      `${JSON.stringify(refused)} must be refused, not mapped to a country`,
    );
  }
});

test("the pool target is a whole number from three to eight", () => {
  assert.equal(PROXY_POOL_MIN, 3);
  assert.equal(PROXY_POOL_MAX, 8);
  assert.equal(PROXY_POOL_TARGET_DEFAULT, 5);

  for (const accepted of [3, 5, 8, "3", "8", " 5 "]) {
    const parsed = parseProxyPoolTarget(accepted);
    assert.equal(typeof parsed, "number", `${JSON.stringify(accepted)} is accepted`);
    assert.ok(parsed! >= 3 && parsed! <= 8);
  }

  for (const refused of [2, 9, 0, -1, 3.5, 8.5, "2", "9", "", "five", null, undefined, NaN, Infinity, [5]]) {
    assert.equal(
      parseProxyPoolTarget(refused),
      null,
      `${JSON.stringify(refused)} is outside 3–8 and must be refused`,
    );
  }
});

test("a stored row can never pass a non-US country down, and a bad target reads as the default", () => {
  assert.deepEqual(
    resolveProxySettings({ proxyCountry: "GB", proxyPoolTarget: 7 }),
    { country: "US", poolTarget: 7 },
    "the country is a constraint, not a stored choice: a hand-edited row still reads US",
  );
  assert.deepEqual(resolveProxySettings(null), {
    country: "US",
    poolTarget: PROXY_POOL_TARGET_DEFAULT,
  });
  assert.equal(
    resolveProxySettings({ proxyCountry: "US", proxyPoolTarget: 11 }).poolTarget,
    PROXY_POOL_TARGET_DEFAULT,
    "an out-of-range stored value is not a pool size",
  );
});

test("the card's bounds are the client's own, not a second copy that can drift", () => {
  assert.equal(PROXY_POOL_TARGET_DEFAULT, POOL_TARGET);
  assert.equal(PROXY_POOL_MAX, POOL_MAX);
});

test("a hold is a whole number of minutes from 5 to 120, defaulting to 30", () => {
  // US 3: the operator chooses how long the pool is held. The card offers four
  // choices inside the workflow's own 5–120 bound; anything outside it is
  // refused rather than clamped, because a silent clamp holds a pool for a time
  // nobody asked for.
  assert.equal(PROXY_HOLD_DEFAULT_MINUTES, 30);
  assert.equal(PROXY_HOLD_MIN_MINUTES, 5);
  assert.equal(PROXY_HOLD_MAX_MINUTES, 120);
  assert.deepEqual([...PROXY_HOLD_CHOICES], [15, 30, 60, 120]);
  for (const choice of PROXY_HOLD_CHOICES) {
    assert.ok(
      choice >= PROXY_HOLD_MIN_MINUTES && choice <= PROXY_HOLD_MAX_MINUTES,
      `${choice} is a hold the workflow accepts`,
    );
    assert.equal(parseProxyHoldMinutes(choice), choice);
    assert.equal(parseProxyHoldMinutes(String(choice)), choice, "a form value is a string");
  }

  for (const refused of [0, 4, 121, 2.5, -30, "", "soon", null, undefined, NaN, Infinity, [30]]) {
    assert.equal(
      parseProxyHoldMinutes(refused),
      null,
      `${JSON.stringify(refused)} is not a hold the workflow accepts`,
    );
  }
});

test("one ASN spelling, shared by the proxy card and the click table", () => {
  assert.equal(asnLabel("7018"), "AS7018");
  assert.equal(asnLabel("as7018"), "AS7018");
  assert.equal(asnLabel(" 7018 "), "AS7018", "surrounding space is not a different ASN");
  assert.equal(asnLabel(null), null, "nothing reported stays nothing reported");
  assert.equal(asnLabel(""), null);
});

test("a saved pool target is bounded by the pool's session count, at one and at five", () => {
  const saved = resolveProxySettings({ proxyCountry: "US", proxyPoolTarget: 8 });
  const session = {
    snapshot: () => ({
      state: "connected" as const,
      account: { resetAt: null, changesUsed: null },
    }),
    requestChange: async () => {
      throw new Error("the pool target test never spends a change");
    },
  };
  // The pool is the only thing that fills exits; constructing it with the saved
  // value is what "the setting reaches the client" means. At the default one
  // session, Tuxler's one-live-exit law caps the saved eight and the cap is
  // reported — today's behaviour, unchanged.
  const pool = createExitPool({
    session: session as never,
    relayHost: "server1.ipsharkk.com",
    target: saved.poolTarget,
  });
  assert.equal(pool.snapshot().liveExitLimit, 1, "the cap is on the report");
  assert.equal(pool.snapshot().target, 1, "the saved eight is capped to the live exit");

  const smaller = createExitPool({
    session: session as never,
    relayHost: "server1.ipsharkk.com",
    target: resolveProxySettings({ proxyPoolTarget: 3 }).poolTarget,
  });
  assert.equal(smaller.snapshot().target, 1);

  // The same saved value at the session count the runner now dispatches: five
  // exits are five sessions, so the pool reports five and holds five.
  for (const target of [5, 8]) {
    const five = createExitPool({
      session: session as never,
      relayHost: "server1.ipsharkk.com",
      target,
      sessions: 5,
      depth: 0,
    });
    assert.equal(five.snapshot().liveExitLimit, 5, `${target}: the session count is the limit`);
    assert.equal(
      five.snapshot().target,
      target === 8 ? 5 : target,
      `${target}: the target is bounded by the sessions, not by one`,
    );
  }
});

test("the action gates first, refuses a non-US country and a bad target before writing", () => {
  const save = fnBody(actionsSource, "saveProxy");

  assert.match(
    save,
    /if \(!\(await requirePageUnlock\(\)\)\) return locked\(\);/,
    "the page password is the only authorization on the card",
  );
  assert.ok(
    save.indexOf("requirePageUnlock()") < save.indexOf("formData.get("),
    "the gate runs before the form is read",
  );
  assert.ok(
    save.indexOf("parseProxyCountry(") < save.indexOf("parseProxyPoolTarget("),
    "the country is settled before the pool target",
  );
  assert.ok(
    save.indexOf("parseProxyCountry(") < save.indexOf("writeProxySettings("),
    "a refused country is refused before anything is written",
  );
  assert.ok(
    save.indexOf("parseProxyPoolTarget(") < save.indexOf("writeProxySettings("),
    "a refused target is refused before anything is written",
  );
  assert.match(
    save,
    /if \(country === null\) \{[\s\S]*?return \{[\s\S]*?\};/,
    "a refused country returns a message and stops",
  );
  assert.match(
    save,
    /if \(poolTarget === null\) \{[\s\S]*?return \{[\s\S]*?\};/,
    "a refused target returns a message and stops",
  );
  assert.match(save, /must be US/i, "the refusal says what the country must be");
  assert.match(save, /3 to 8/, "the refusal says the accepted range");
  assert.match(save, /writeProxySettings\(\{ poolTarget \}\)/);
  assert.match(save, /revalidatePath\("\/email"\)/, "a save refreshes the card and the pool read");
});

test("the save receipt names the saved request and the effective limit, never a bare five", () => {
  const save = fnBody(actionsSource, "saveProxy");

  assert.doesNotMatch(
    save,
    /The pool holds \$\{poolTarget\} US exits/,
    "the receipt stops claiming an exit count the pool may not hold",
  );
  assert.match(save, /readEffectivePoolLimit\(poolTarget\)/, "the receipt reads the one helper");
  assert.match(save, /poolLimitGap\(/, "a pool below the request is named in the receipt");
  assert.match(save, /limit\.requested/, "the request is still named");
  assert.match(save, /limit\.limit/, "and so is the limit that answers it");
});

test("the settings live on the one console row, and the write never trusts a submitted country", () => {
  const table = schemaSource.slice(
    schemaSource.indexOf('emailSettings = pgTable("email_settings"'),
  );
  const columns = table.slice(0, table.indexOf("});"));
  assert.match(columns, /proxyCountry: text\("proxy_country"\)/);
  assert.match(columns, /proxyPoolTarget: integer\("proxy_pool_target"\)/);

  assert.match(
    settingsSource,
    /export async function readProxySettings/,
    "one reader for the card and every future client start",
  );
  assert.match(
    settingsSource,
    /export async function writeProxySettings/,
    "one writer, so the two columns cannot be updated by different rules",
  );
  assert.match(
    settingsSource,
    /proxyCountry: PROXY_COUNTRY/,
    "the stored country is the constant, never `settings.country`",
  );
  assert.doesNotMatch(
    settingsSource,
    /proxyCountry: settings\.country/,
    "a submitted country is never written through",
  );
  assert.match(settingsSource, /\.onConflictDoUpdate\(/, "a first save creates the row");
});

function exit(ip: string, city: string): ProxyExitView {
  return {
    ip,
    port: 40_000 + Number(ip.split(".").at(-1)),
    country: "US",
    asn: "7018",
    city,
    state: null,
  };
}

function report(
  overrides: Partial<ProxyHealthData> = {},
): Extract<ProxyHealthRead, { state: "reported" }> {
  return {
    state: "reported",
    source: "live",
    health: {
      ok: true,
      ready: true,
      pool: [
        exit("198.51.100.10", "Austin"),
        exit("198.51.100.11", "Dallas"),
        exit("198.51.100.12", "Denver"),
        exit("198.51.100.13", "Boston"),
        exit("198.51.100.14", "Seattle"),
      ],
      buckets: [
        {
          clientIpHash: "abc",
          depth: 0,
          used: 2,
          limit: 10,
          remaining: 8,
          resetAt: "2026-11-26T00:00:00.000Z",
        },
      ],
      reconnects: 0,
      lastError: null,
      account: null,
      session: { state: "connected" },
      ...overrides,
    },
  };
}

test("the card tells client-down, short-of-exits and out-of-quota apart", () => {
  const down = describeProxyHealth({ state: "unconfigured" }, 5);
  assert.equal(down.status, "client-down");
  assert.match(down.headline, /no exit pool yet/i);

  const unreachable = describeProxyHealth(
    { state: "unreachable", message: "The client did not answer." },
    5,
  );
  assert.equal(unreachable.status, "client-down");
  assert.match(unreachable.detail, /falling back/i, "a down client says clicks will not fall back");

  const failed = describeProxyHealth(
    report({
      ok: false,
      ready: false,
      session: { state: "failed" as const },
      lastError: { reason: "login-rejected", message: "the relay refused the login" },
    }),
    5,
  );
  assert.equal(failed.status, "client-down");
  assert.match(failed.detail, /refused the login/);

  const short = describeProxyHealth(
    report({ ready: false, pool: [exit("198.51.100.10", "Austin")] }),
    5,
  );
  assert.equal(short.status, "short-of-exits");
  assert.match(short.headline, /short of exits/i);

  const empty = describeProxyHealth(report({ ready: false, pool: [] }), 5);
  assert.equal(empty.status, "short-of-exits");

  const quota = describeProxyHealth(
    report({
      ready: false,
      pool: [],
      buckets: [
        { clientIpHash: "a", depth: 0, used: 10, limit: 10, remaining: 0, resetAt: null },
        { clientIpHash: "b", depth: 1, used: 10, limit: 10, remaining: 0, resetAt: null },
      ],
      lastError: { reason: "quota-spent", message: "the change bucket has nothing left" },
    }),
    5,
  );
  assert.equal(quota.status, "out-of-quota");
  assert.match(quota.headline, /quota/i);
});

test("a live pool at its target is ok; a pool below it is short, not down", () => {
  const full = describeProxyHealth(report(), 5);
  assert.equal(full.status, "ok");
  assert.match(full.headline, /5 of 5/);

  const two = describeProxyHealth(
    report({
      pool: [
        exit("198.51.100.10", "Austin"),
        exit("198.51.100.11", "Dallas"),
      ],
    }),
    4,
  );
  assert.equal(two.status, "short-of-exits");
  assert.match(two.headline, /2 of 4/);
});

test("a parked pool says why it is parked instead of looking idle", () => {
  // US 24. A relay that refuses every change is not "short of exits": it will
  // not refill on its own. The park state is a status and a sentence, so the
  // operator can tell it from thin supply.
  const quota = describeProxyHealth(
    report({ parked: true, parkedFor: "quota", pool: [] }),
    5,
  );
  assert.equal(quota.status, "parked");
  assert.match(quota.detail, /the change budget is spent/i);

  const hard = describeProxyHealth(
    report({
      parked: true,
      parkedFor: "hard",
      pool: [],
      lastError: { reason: "not-available", message: "no exit was accepted" },
    }),
    5,
  );
  assert.equal(hard.status, "parked");
  assert.match(hard.detail, /no exit was available/i, "the park names the last cause");

  // Clearing the park returns the normal verdict, so the sentence is the park's
  // and not a permanent label.
  const cleared = describeProxyHealth(report(), 5);
  assert.equal(cleared.status, "ok");

  // A dead client still outranks a park: no supply is the more actionable fact.
  const down = describeProxyHealth(
    report({
      parked: true,
      parkedFor: "quota",
      session: { state: "failed" as const },
    }),
    5,
  );
  assert.equal(down.status, "client-down");
});

test("the parked sentence is stated once, in operator words", () => {
  assert.equal(parkedPoolSentence(null, null), null, "an unparked pool adds no sentence");
  assert.equal(
    parkedPoolSentence("quota", null),
    "Parked: the change budget is spent.",
  );
  assert.equal(
    parkedPoolSentence("hard", { reason: "not-available", message: "" }),
    "Parked: no exit was available.",
  );
  assert.equal(
    parkedPoolSentence("hard", null),
    "Parked: every change was refused.",
    "a park without a recorded failure still says it cannot refill",
  );
});

test("five exits are countable and distinct even when two share an address and a city", () => {
  // US 13. The measurement recorded 172.56.16.27 (Chicago) twice and
  // 99.48.1.58 (Richardson) twice. Keying a row by address and city collapses
  // those into one React key and makes two exits look like one.
  const pool: ProxyExitView[] = [
    { ip: "172.56.16.27", port: 32404, country: "US", asn: "21928", city: "Chicago", state: "IL" },
    { ip: "172.56.16.27", port: 32436, country: "US", asn: "21928", city: "Chicago", state: "IL" },
    { ip: "99.48.1.58", port: 41001, country: "US", asn: "7018", city: "Richardson", state: "TX" },
    { ip: "99.48.1.58", port: 41002, country: "US", asn: "7018", city: "Richardson", state: "TX" },
    { ip: "198.51.100.20", port: 42000, country: "US", asn: "7922", city: "Austin", state: "TX" },
  ];
  const keys = pool.map((entry, index) => exitKey(entry, index));

  assert.equal(new Set(keys).size, 5, "five exits render five distinct rows");
  assert.equal(keys[0], "172.56.16.27:32404", "the key is address plus relay port");
  assert.notEqual(keys[0], keys[1], "two exits at one address are still two exits");
  assert.notEqual(keys[2], keys[3], "and so are two at one address and city");
});

test("an exit with no reported port is still kept distinct by its position", () => {
  // A report written before the port existed must not collide with itself: the
  // fallback is the row's own position, not the address alone.
  const legacy = { ...exit("198.51.100.10", "Austin"), port: null };
  assert.equal(exitKey(legacy, 0), exitKey(legacy, 0), "the same row maps to the same key");
  assert.notEqual(
    exitKey(legacy, 0),
    exitKey(legacy, 1),
    "two unported exits at one address are still two rows",
  );
  assert.notEqual(
    exitKey(legacy, 0),
    exitKey({ ...legacy, ip: "198.51.100.11" }, 0),
    "a different address is a different row",
  );
});

test("failures are named in operator words, never as a reason code", () => {
  assert.equal(failureWords("no-us-exit"), "no US exit");
  assert.equal(failureWords("quota-spent"), "quota spent");
  assert.equal(failureWords("relay-silent"), "relay silent");
  assert.equal(failureWords("not-ready"), "the pool is not ready");

  const unknown = failureWords("some-new-code");
  assert.doesNotMatch(unknown, /some-new-code/, "an unknown reason is not printed as a code");
  assert.match(unknown, /failure/i);
});

test("a report's age is said in operator words", () => {
  const now = new Date("2026-11-26T09:02:00.000Z");
  assert.equal(proxyReportAge(new Date("2026-11-26T09:01:40.000Z"), now), "just now");
  assert.equal(proxyReportAge(new Date("2026-11-26T09:00:00.000Z"), now), "2 minutes ago");
  assert.equal(proxyReportAge(new Date("2026-11-26T08:02:00.000Z"), now), "1 hour ago");
  assert.equal(proxyReportAge(new Date("2026-11-26T05:02:00.000Z"), now), "4 hours ago");
  assert.equal(proxyReportAge(new Date("2026-11-24T09:02:00.000Z"), now), "2 days ago");
});

test("a report past the threshold is stale, and an unreadable age is never fresh", () => {
  const now = new Date("2026-11-26T09:02:00.000Z");
  assert.equal(isProxyReportStale(new Date("2026-11-26T09:00:00.000Z"), now), false);
  assert.equal(isProxyReportStale(new Date("2026-11-26T05:00:00.000Z"), now), true);
  assert.equal(isProxyReportStale("not a date", now), true, "unknown age must not look live");
});

test("with no client and no report the card explains the empty pool in plain words", () => {
  const read = describeProxyHealth({ state: "unconfigured" }, 5);

  assert.match(read.headline, /^No exit pool yet$/);
  assert.doesNotMatch(read.headline, /report/i, "the headline is a plain state, not a report noun");

  assert.match(read.detail, /pool of US exits/i, "the card says what it shows");
  assert.match(
    read.detail,
    /browser client builds while a Segment runs/i,
    "the detail names the run that builds the pool",
  );
  assert.match(
    read.detail,
    /no Segment has run since this console started keeping the results/i,
    "the detail says why it is empty",
  );
  assert.match(
    read.detail,
    /Start a Segment from the GitHub source card/i,
    "the detail tells the operator how to fill it",
  );
  assert.match(read.detail, /a couple of minutes into the run/i);
  assert.match(
    read.detail,
    /A click without a US exit fails rather than falling back to a direct connection\./,
    "the consequence of an empty pool stays truthful",
  );

  // The env var is an optional live read, never the fix to be prescribed.
  assert.doesNotMatch(read.detail, /TUXLER_CONTROL_URL/, "the primary copy never names an env var");
  assert.doesNotMatch(
    read.detail,
    /Set\s+[^.]*TUXLER_CONTROL_URL/,
    "the card never instructs giving the operator an env var to set",
  );
  assert.doesNotMatch(read.detail, /No proxy client address is configured/);
  assert.doesNotMatch(read.detail, /is not connected/);
});
