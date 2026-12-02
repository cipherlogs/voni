/**
 * The proxy card, read as source because this runner cannot render a client
 * component.
 *
 * What has to survive a future edit is visible in the file: US is a fact, not a
 * dropdown; the target is bounded where the operator types it and again on the
 * server; every save is visibly pending and reports through the toast; and the
 * three pool states the operator must tell apart are actually three branches,
 * not one "unavailable" sentence.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const card = readFileSync(join(here, "proxy-card.tsx"), "utf8");
const page = readFileSync(join(here, "../app/email/page.tsx"), "utf8");

test("US is not a choice: the form posts it, and the card says so", () => {
  assert.match(
    card,
    /<input type="hidden" name="country" value=\{PROXY_COUNTRY\} \/>/,
    "the country travels as a fixed value, not a control",
  );
  assert.doesNotMatch(
    card,
    /name="country"[^>]*<(?:Select|Input)/,
    "there is no country picker to pick wrong",
  );
  assert.doesNotMatch(card, /<Select[\s\S]{0,200}?United Kingdom/, "no alternate country is offered");
  assert.match(card, /US only/i, "the card tells the operator why there is no choice");
  assert.match(card, /PROXY_PROVIDER/, "the provider is shown, and it is the only one");
});

test("the pool target is bounded at the input and again on the server", () => {
  assert.match(card, /name="poolTarget"/);
  assert.match(card, /type="number"/);
  assert.match(card, /min=\{PROXY_POOL_MIN\}/);
  assert.match(card, /max=\{PROXY_POOL_MAX\}/);
  assert.match(card, /defaultValue=\{settings\.poolTarget\}/);
  assert.match(card, /disabled=\{saving\}/);
  assert.match(
    card,
    /Three to eight|3 (?:to|–|-)8/i,
    "the description names the accepted range",
  );
});

test("a save is visibly pending and reports through the toast", () => {
  assert.match(card, /useActionState\(action, INITIAL\)/);
  assert.match(card, /<LoadingButton/);
  assert.match(card, /pending=\{saving\}/);
  assert.match(card, /pendingText="Saving…"/);
  assert.match(card, /useActionToast\(state, "Could not save the proxy settings"/);
  assert.match(card, /successTitle: "Proxy saved"/);
});

test("client-down, short-of-exits and out-of-quota are three different stories", () => {
  // The verdict is computed once, on the server, from the health read; the card
  // must keep the three statuses separate rather than flattening them.
  for (const status of ["client-down", "short-of-exits", "out-of-quota"]) {
    assert.match(
      card,
      new RegExp(`["']?${status}["']?\\s*:`),
      `${status} has its own presentation`,
    );
  }
  assert.match(card, /verdict\.headline/);
  assert.match(card, /verdict\.detail/);
});

test("the card shows the exits, their cities, changes spent and the last failure", () => {
  assert.match(card, /const exits = pool\.exits/, "ready exits are the derived list");
  assert.match(card, /exit\.ip/);
  assert.match(card, /exit\.city/);
  assert.match(card, /exit\.asn/);
  assert.match(card, /bucket\.remaining/, "remaining quota per bucket");
  assert.match(card, /bucket\.limit/);
  assert.match(card, /bucket\.used/, "changes spent is the refill count the relay meters");
  assert.match(card, /bucket\.resetAt/);
  assert.match(card, /failureWords\(/, "the last failure is named in operator words");
});

test("the page renders the card with its action, and no dead locked prop", () => {
  assert.match(card, /data-testid="email-proxy-card"/);
  assert.match(page, /<ProxyCard/, "the page renders the card");
  assert.match(page, /action=\{saveProxy\}/, "the action arrives as a prop");
  assert.doesNotMatch(
    card,
    /locked/,
    "the gate renders before the card, so a locked branch would be unreachable",
  );
});

test("the header shows the derived effective limit, not the bare requested target", () => {
  assert.match(
    card,
    /pool: ConsoleState\["pool"\]/,
    "the pool state arrives as one prop",
  );
  assert.match(card, /of \{pool\.effectiveLimit\} exits ready/, "the header counts against that limit");
  assert.doesNotMatch(
    card,
    /of \{settings\.poolTarget\} exits ready/,
    "the header no longer promises the target the pool cannot hold",
  );
  assert.match(
    card,
    /poolLimitGapText\(pool\.effectiveLimit, settings\.poolTarget\)/,
    "a gap is explained, not just shown as a smaller number",
  );
  assert.doesNotMatch(card, /Math\.min\(/, "the card takes no minimum of its own");
  assert.doesNotMatch(
    card,
    /effectivePoolLimit\(|reportedPoolLimit\(/,
    "the one helper already picked the limit in the derivation",
  );
  assert.match(
    card,
    /describeProxyHealth\(health, settings\.poolTarget, pool\.effectiveLimit\)/,
    "the verdict is told the same limit, so the headline cannot disagree with the count",
  );
});

test("provenance says whether the numbers are live or came from a Segment report", () => {
  assert.match(card, /Live client/, "a live read is named as one");
  assert.match(card, /data-testid="email-proxy-provenance"/);
  assert.match(
    card,
    /Last Segment report · \$\{health\.runnerOs\}/,
    "a report names its runner OS",
  );
  assert.match(
    card,
    /pool\.perOs\.find\(\(row\) => row\.os === stored\.runnerOs\)\?\.age/,
    "a report names the age the derived state already measured",
  );
  assert.match(card, /"Stale report"/, "a stale report gets its own badge, not Ready");
  assert.match(card, /nothing here is live/, "a stale report says it is not live");
  assert.doesNotMatch(
    card,
    /Last report, not a live reading/,
    "the stale condition is stated once, not in a second Alert",
  );
});

test("a report with no bucket snapshot reads as unknown, never as 0 of 0 changes", () => {
  assert.match(card, /carries no bucket snapshot/);
  assert.doesNotMatch(card, /0 of 0 changes/);
});

test("the Start area lets the operator choose how long the pool is held", () => {
  // US 3. The hold used to be a constant, so every start held for the same
  // thirty minutes. The choice is a select inside the Start form and travels to
  // the action as `holdMinutes`.
  assert.match(card, /name="holdMinutes"/, "the chosen hold is submitted with Start");
  assert.match(
    card,
    /PROXY_HOLD_CHOICES\.map/,
    "the options come from the one list the server validates against",
  );
  assert.match(card, /PROXY_HOLD_DEFAULT_MINUTES/, "the select opens on thirty minutes");
  assert.match(card, /Hold for/, "the control is labelled");
  assert.doesNotMatch(
    card,
    /for 30 minutes/,
    "the copy no longer promises a fixed thirty-minute hold",
  );
});

test("a parked pool says so once, instead of looking idle", () => {
  // US 24. The park is a field of the derived pool, and the sentence is the
  // proxy policy's own, so the card adds no second wording.
  assert.match(card, /pool\.parked/, "the park arrives with the derived pool");
  assert.match(card, /parkedPoolSentence\(pool\.parked, failure\)/);
  assert.match(
    card,
    /parkedSentence !== null\s*\?/,
    "the park is a condition branch, not a silent badge",
  );
});

test("each exit row is keyed and labelled by its own port", () => {
  // US 13. Two exits at one address and city are two exits; a key built from
  // `${ip}:${city}` renders one colliding row.
  assert.match(card, /exits\.map\(\(exit, index\)/, "the row has its own position");
  assert.match(card, /key=\{exitKey\(exit, index\)\}/);
  assert.match(card, /exit\.port/, "the relay port is visible");
  assert.doesNotMatch(
    card,
    /key=\{`\$\{exit\.ip\}:\$\{exit\.city/,
    "the address and city cannot be the row's identity",
  );
});

test("the page reads the report-aware health and passes the derived pool", () => {
  assert.match(page, /readProxyHealthOrReport\(\)/);
  assert.match(page, /pool=\{state\.pool\}/, "pool facts arrive as the derived state");
  assert.match(page, /health=\{proxyHealth\}/, "the card keeps the change budget read");
  assert.doesNotMatch(
    card,
    /now: Date|proxyReportAge\(|isProxyReportStale\(/,
    "one clock decided every age before the card rendered",
  );
});

/**
 * Tickets 08 and 09: Start and Stop.
 *
 * Read as source, like the rest of this file: what must survive an edit is that
 * a hold renders as **Stopped** rather than as Live-then-Stale, that the two
 * controls keep their own pending state, and that an unconfirmed stop is never
 * printed with the word "Stopped".
 */
test("a held pool reads Stopped, which is not Live and not a crash", () => {
  assert.match(
    card,
    /const stopped = pool\.hold === "stopped"/,
    "the header's stop is the hold the derived state carries",
  );
  assert.match(
    card,
    /const disabled = pool\.hold === "disabled"/,
    "the source switch is a different hold from an operator stop",
  );
  assert.match(
    card,
    /\{stopped\s*\?\s*"Stopped"\s*:/,
    "the badge says Stopped before it says Stale or a verdict",
  );
  assert.ok(
    card.indexOf('"Stopped"') < card.indexOf('"Stale report"'),
    "a stop outranks a stale report in the same badge",
  );
  assert.match(card, /Stopped: nothing dispatches the exits until Start\./);
  assert.match(
    card,
    /no clicks are scheduled; Start exits\s+still holds the pool on its own/,
    "a disabled source must not claim nothing can schedule the exits while Start is on the card",
  );
  assert.doesNotMatch(
    card,
    /nothing schedules the exits/,
    "the disabled sentence contradicted the pool-only Start control",
  );
  assert.match(
    card,
    /const showLastReport = pool\.ready > 0 && pool\.live === "none"/,
    "the last report's count is not presented as the pool's current state",
  );
  assert.doesNotMatch(
    page,
    /stoppedOses/,
    "the card no longer re-derives the hold from the source row",
  );
});

test("Start and Stop are two controls with their own pending state", () => {
  // Two separate hooks, one per control: pressing Start must not make Stop look
  // busy, and each result lands in its own rows.
  const starts = card.match(/useActionState\(startPool, INITIAL_POOL\)/g) ?? [];
  const stops = card.match(/useActionState\(stopPool, INITIAL_POOL\)/g) ?? [];
  assert.equal(starts.length, 1, "Start owns one action state");
  assert.equal(stops.length, 1, "Stop owns its own, not a shared one");
  assert.match(card, /pending=\{starting\}/);
  assert.match(card, /pendingText="Starting…"/);
  assert.match(card, /pending=\{stopping\}/);
  assert.match(card, /pendingText="Stopping…"/);
  assert.match(card, /<LoadingButton/);
  assert.match(card, />\s*Start exits\s*</);
  assert.match(card, />\s*Stop exits\s*</);
  assert.doesNotMatch(
    card,
    /const \[poolState, poolAction, poolPending\]/,
    "one shared flag over both controls is the pattern this replaces",
  );
});

test("pending and result are shown per system, never as one shared word", () => {
  assert.match(
    card,
    /RUNNER_OSES\.map\(\(os\) => \{/,
    "one row per operating system",
  );
  assert.match(card, /data-testid=\{`\$\{testId\}-\$\{os\}`\}/);
  assert.match(
    card,
    /pending \? pendingText : \(system\?\.label \?\? "Not reached"\)/,
    "each row says what is happening to that system",
  );
  assert.match(
    card,
    /system\.detail/,
    "the action's own sentence per system, not one re-derived here",
  );
  assert.match(card, /systems=\{state\.systems\}/, "Stop renders its per-system outcomes");
});

test("the outcome is a toast; only a blocking refusal gets an inline Alert", () => {
  assert.match(card, /useActionToast\(feedback, titles\.error/);
  assert.match(card, /successTitle: titles\.success/);
  assert.match(card, /warningTitle: titles\.warning/);
  assert.match(card, /warning: "Stop requested, still cancelling"/);
  assert.match(card, /warning: "Partly started"/);
  assert.match(
    card,
    /function isBlockingRefusal\(state: PoolControlState\): boolean \{[\s\S]*?state\.refused === true/,
    "an Alert is for a refusal no retry can fix inside the request",
  );
  assert.match(
    card,
    /\(blocking \? \{ ok: false \} : state\)/,
    "the same sentence is never shown twice: the toast yields to the Alert",
  );
  assert.match(card, /<Alert variant="destructive" data-testid="email-proxy-start-error">/);
  assert.match(card, /data-testid="email-proxy-stop-error"/);
});
