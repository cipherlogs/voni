/**
 * What the click table says about the exit a click used.
 *
 * Attribution is only honest if every row can answer: a pooled click names the
 * address, country and ASN the exit reported; a manual override says so; a row
 * written before the pool existed says "No proxy" instead of inventing one or
 * printing `undefined`. Ticket 07 stores the columns; this module is the one
 * place that turns them into words, so the table cannot grow a second rule.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { describeClickExit, type ClickExitAttribution } from "./click-exit";

const here = dirname(fileURLToPath(import.meta.url));
const panelSource = readFileSync(
  join(here, "../../components/affiliate-control-panel.tsx"),
  "utf8",
);
const pageSource = readFileSync(join(here, "../../app/email/page.tsx"), "utf8");
const stateSource = readFileSync(join(here, "console-state.ts"), "utf8");
const tableSource = readFileSync(join(here, "click-table.ts"), "utf8");

test("a pooled click names its exit address, country and ASN", () => {
  assert.equal(
    describeClickExit({
      proxyKind: "pool",
      exitIp: "198.51.100.10",
      exitCountry: "US",
      exitAsn: "7018",
    }),
    "198.51.100.10 · US · AS7018",
  );
});

test("a row with no exit reads as no proxy, never as undefined", () => {
  const rows: ClickExitAttribution[] = [
    {},
    { proxyKind: null },
    { proxyKind: "none" },
    { proxyKind: undefined, exitIp: null },
  ];
  for (const row of rows) {
    assert.equal(describeClickExit(row), "No proxy");
  }
  assert.doesNotMatch(describeClickExit({}), /undefined|null/);
});

test("a manual override is named as one, not as a pool exit", () => {
  assert.equal(describeClickExit({ proxyKind: "manual" }), "Manual proxy");
  assert.equal(
    describeClickExit({ proxyKind: "manual", exitIp: "198.51.100.10" }),
    "Manual proxy",
    "a manual address is not an exit the pool issued",
  );
});

test("half an attribution is still honest", () => {
  assert.equal(
    describeClickExit({ proxyKind: "pool", exitIp: "198.51.100.10" }),
    "198.51.100.10 · US",
    "the country is US by construction, so a missing country is not unknown",
  );
  assert.equal(
    describeClickExit({ proxyKind: "pool" }),
    "Pool exit (address not recorded)",
  );
});

test("a click that failed before a browser opened names why", () => {
  assert.equal(
    describeClickExit({ proxyKind: "none", failureReason: "no-us-exit" }),
    "No proxy · no US exit",
  );
  assert.equal(
    describeClickExit({ failureReason: "quota-spent" }),
    "No proxy · quota spent",
  );
  assert.equal(
    describeClickExit({ proxyKind: "pool", failureReason: "bad-exit" }),
    "Pool exit (address not recorded) · the client returned an unusable exit",
    "a lease the runner could not use is named in operator words",
  );
});

test("the clicks table shows the exit and reads the shared helper", () => {
  assert.match(panelSource, /describeClickExit/, "the table calls the one rule");
  // Ticket 15 chooses the columns per scope; the Exit column is declared once,
  // and a scope that records no exit (Grafana, a one-off click) drops it.
  assert.match(
    tableSource,
    /\{ id: "exit", label: "Exit" \}/,
    "the table's client-safe half has an Exit column for the scopes that can fill it",
  );
  assert.match(
    panelSource,
    /case "exit":[\s\S]{0,40}return describeClickExit\(click\);/,
  );
  // Ticket 12 moved the row mapping into the one derivation, so the page
  // hands the rows over once and renders `state.clicks.rows`.
  assert.match(
    stateSource,
    /exitIp: row\.exitIp,/,
    "the derivation forwards the stored exit rather than dropping it",
  );
  assert.match(pageSource, /rows: clicks\.slice\(0, PAGE_CLICK_LIMIT\),/);
  assert.match(pageSource, /clicks=\{state\.clicks\.rows\}/);
});
