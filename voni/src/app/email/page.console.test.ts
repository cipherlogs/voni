/**
 * Ticket 12: the shell renders one derived console state.
 *
 * The page used to compute the day arithmetic, the active-target set and the
 * pool's effective limit beside the components that rendered them, so two
 * panels could disagree. These assertions pin the shape that makes that
 * impossible: one `deriveConsoleState` call, every section handed a field of
 * the result, one place pool state appears, and a real page → section → card
 * heading order.
 *
 * Read as source, like the rest of the `/email` tests: this runner cannot render
 * a React Server Component. Each assertion names an observable structure, not a
 * helper's private shape, and the one-pool-section and heading cases were proven
 * red against the pre-rebuild page before the code changed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const component = (name: string): string =>
  readFileSync(join(here, "../../components", name), "utf8");

const page = readFileSync(join(here, "page.tsx"), "utf8");
const live = component("live-panel.tsx");
const proxy = component("proxy-card.tsx");
const affiliate = component("affiliate-control-panel.tsx");
const lock = component("email-lock-button.tsx");
const card = component("ui/card.tsx");
const collapsibleTitle = component("collapsible-card-title.tsx");

const gateBody = page.slice(
  page.indexOf("async function EmailPageGate("),
  page.indexOf("export default async function EmailControlPage("),
);
const dataBody = page.slice(page.indexOf("async function EmailControlData("));

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("the page derives the console state once and hands fields of it down", () => {
  assert.match(
    page,
    /import\s*\{[^}]*deriveConsoleState[^}]*\}\s*from "@\/lib\/email\/console-state"/,
    "the one derivation is imported, not restated",
  );
  assert.equal(
    occurrences(dataBody, "deriveConsoleState({"),
    1,
    "one derived state per request: a second call is how two panels disagree",
  );

  // Each section reads a field of the result instead of computing the fact.
  assert.match(dataBody, /pool=\{state\.pool\}/);
  assert.match(dataBody, /targets=\{state\.targets\.rows\}/);
  assert.match(dataBody, /activeCount=\{state\.targets\.activeCount\}/);
  assert.match(dataBody, /volume=\{state\.volume\}/);
  assert.match(dataBody, /pace=\{state\.pace\}/);
  assert.match(dataBody, /clicks=\{state\.clicks\.rows\}/);
  assert.match(
    dataBody,
    /clicksPerDay=\{state\.sources\.grafana\.clicksPerDay\}/,
    "the Grafana header reads the derived volume",
  );
  assert.match(
    dataBody,
    /clicksPerDay=\{state\.sources\.github\.clicksPerDay\}/,
    "the GitHub header reads the same one",
  );
});

test("the duplicate arithmetic ticket 11 listed is gone from the page", () => {
  for (const duplicate of [
    "effectivePoolLimit",
    "reportedPoolLimit",
    "totalClicksPerDay",
    "githubVolume",
    "grafanaVolume",
    "toClickRow",
    "isProxyReportStale",
    "proxyReportAge",
    "fromHourly",
    "currentRate",
  ]) {
    assert.ok(
      !dataBody.includes(duplicate),
      `${duplicate} is a second computation of a fact the state holds`,
    );
  }

  // The active targets are derived once on the page and handed to the state,
  // which uses the same list for the pace and the runner summary. One filter —
  // never a second `state.targets.rows.filter(...)` after the derivation.
  assert.equal(
    dataBody.match(/\.filter\(\(target\) => target\.enabled\)/g)?.length,
    1,
    "the active target list is filtered exactly once",
  );
  assert.match(dataBody, /activeTargets,/, "the one list is handed to the state");
  assert.doesNotMatch(
    dataBody,
    /state\.targets\.rows\.filter/,
    "the page never re-filters the derived rows",
  );

  // Neither volume nor pace arithmetic survives on the page: both are fields.
  assert.doesNotMatch(dataBody, /clicksPerDay\(/);
  assert.doesNotMatch(dataBody, /paceRange\(/);
  assert.doesNotMatch(dataBody, /runnerClicksPerDay|grafanaClicksPerDay/);
});

test("activity is one scope and one server-side page, from the URL", () => {
  // Ticket 15. `?source=` stays the one scope control and `?page=` reaches
  // older clicks: the query asks for one row past the page to know whether an
  // Older link exists, and the links keep the scope.
  assert.match(dataBody, /parseClickSource\(params\.source\)/);
  assert.match(dataBody, /const page = parseClickPage\(params\.page\)/);
  assert.match(
    dataBody,
    /listAffiliateClicks\(PAGE_CLICK_LIMIT \+ 1, selectedSource \?\? undefined, page\)/,
    "the read is a page plus one, so 'older' is a fact, not a guess",
  );
  assert.match(dataBody, /clicks\.slice\(0, PAGE_CLICK_LIMIT\)/);
  assert.match(dataBody, /clickPageHref\(selectedSource, page \+ 1\)/);
  assert.match(dataBody, /clickPageHref\(selectedSource, page - 1\)/);
  assert.match(page, /totals=\{state\.clicks\.totals\}/);
  assert.match(page, /failures=\{state\.clicks\.failures\}/);
});

test("headings nest page -> section -> card, never inverted", () => {
  assert.equal(
    occurrences(gateBody, "<h1"),
    1,
    "the unlocked page has exactly one h1",
  );
  assert.equal(
    occurrences(page.slice(0, page.indexOf("async function EmailPageGate(")), "<h1"),
    1,
    "the locked gate screen has its own single h1",
  );
  assert.equal(
    occurrences(dataBody, "<h1"),
    0,
    "the data boundary never renders a second page title",
  );

  assert.equal(
    occurrences(dataBody, "<h2"),
    4,
    "Pool, Targets, Delivery and Activity are section headings",
  );
  assert.equal(
    occurrences(dataBody, 'aria-labelledby="email-'),
    4,
    "each section heading labels its section",
  );
  assert.equal(
    occurrences(dataBody, "<h3"),
    0,
    "card titles are rendered by the cards, at the card level",
  );

  // CardTitle defaults to h2 — a card outside `/email` is still its own
  // section — and the `/email` cards opt into the card level explicitly, so the
  // console nests h1 → h2 section → h3 card without changing another route.
  assert.match(card, /level = 2/, "CardTitle defaults to h2");
  assert.match(
    collapsibleTitle,
    /level=\{level\}/,
    "the folding card title forwards the level it is given",
  );
  for (const name of [
    "pace-card.tsx",
    "live-panel.tsx",
    "proxy-card.tsx",
    "targets-card.tsx",
    "rotation-card.tsx",
    "affiliate-control-panel.tsx",
    "source-card.tsx",
  ]) {
    assert.match(
      component(name),
      /level=\{3\}/,
      `${name} renders its card title one level under the section`,
    );
    assert.doesNotMatch(
      component(name),
      /<CardTitle[^>]*level=\{2\}/,
      `${name} must not render a card title at the section level`,
    );
  }
});

test("the lock control sits in the page header, not inside a source card", () => {
  assert.match(
    page,
    /import \{ EmailLockButton \} from "@\/components\/email-lock-button"/,
  );

  const lockAt = gateBody.indexOf("<EmailLockButton");
  const headerAt = gateBody.indexOf("<header");
  const suspenseAt = gateBody.indexOf("<Suspense");
  assert.ok(headerAt >= 0, "the page has a header");
  assert.ok(lockAt > headerAt, "the lock is inside the header");
  assert.ok(lockAt < suspenseAt, "the lock renders before any panel data");

  // The one lock key clears the page cookie, and the redirect it triggers is
  // the navigation, not a failure to report.
  assert.match(lock, /await lockPage\(\);/);
  assert.match(lock, /data-testid="email-lock-page"/);
  assert.match(lock, /void handleLockPage\(\)\.catch\(\(\) => \{\}\);/);
  assert.match(lock, /from "@\/app\/email\/actions"/);

  assert.doesNotMatch(affiliate, /LockPageButton/);
  assert.doesNotMatch(affiliate, /email-lock-page/);
  assert.doesNotMatch(
    affiliate,
    /lockPage/,
    "the source card no longer owns the page lock",
  );
});

test("pool state appears exactly once: the pool section", () => {
  assert.equal(occurrences(dataBody, "<ProxyCard"), 1);
  assert.equal(occurrences(dataBody, "<LivePanel"), 1);

  for (const poolFact of [
    "email-live-exits",
    "Exits ready",
    "liveExitLimit",
  ]) {
    assert.ok(
      !live.includes(poolFact),
      `live-panel still states pool state (${poolFact}); the pool section owns it`,
    );
  }

  for (const field of [
    "pool.hold",
    "pool.live",
    "pool.parked",
    "pool.effectiveLimit",
    "pool.ready",
    "pool.exits",
    "pool.perOs",
  ]) {
    assert.ok(
      proxy.includes(field),
      `the pool card renders ${field} from the one state`,
    );
  }

  // No other console card may read a pool ceiling or per-OS readiness.
  for (const name of [
    "pace-card.tsx",
    "targets-card.tsx",
    "rotation-card.tsx",
    "burst-card.tsx",
    "affiliate-control-panel.tsx",
    "github-source-card.tsx",
  ]) {
    assert.doesNotMatch(component(name), /liveExitLimit|snapshot\.exits/);
  }
});

test("the pool card states its condition once", () => {
  assert.equal(
    occurrences(proxy, "verdict.headline"),
    1,
    "the condition sentence is rendered once, not in badge, line and Alert",
  );
  assert.equal(
    occurrences(proxy, "exits ready"),
    1,
    "the ready count is stated once",
  );
  assert.doesNotMatch(
    proxy,
    /Last report, not a live reading/,
    "the stale Alert repeated the header's stale sentence",
  );
  assert.doesNotMatch(
    proxy,
    /The exits are stopped/,
    "the stopped Alert repeated the Stopped headline",
  );
});
