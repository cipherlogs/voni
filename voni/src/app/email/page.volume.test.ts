/**
 * The console's one volume figure is derived, not composed on the page.
 *
 * Ticket 09 put the aggregate on the page; ticket 12 moved it into
 * `deriveConsoleState`, where it is computed once and handed to the pace basis
 * as the same value. These assertions pin the page to that contract: it passes
 * the two source rows once and renders `state.volume` and each source's derived
 * `clicksPerDay`; it no longer imports a volume formula of its own.
 *
 * The arithmetic itself is exercised at the bottom, so the numbers the spec
 * quotes (8,640 / 34,560 / 17,280) are still checked against the modules the
 * derivation calls rather than promised in a comment.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { clicksPerDay as grafanaClicksPerDay } from "@/lib/email/volume";
import { clicksPerDay as runnerClicksPerDay } from "@/lib/email/sources";
import { RUNNER_OSES } from "@/lib/email/runner-os";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");

/** The one subtree allowed to read data, slice from its declaration onward. */
const controlData = page.slice(page.indexOf("async function EmailControlData("));

test("the page hands the two source rows to the one derivation", () => {
  assert.match(
    page,
    /import\s*\{[^}]*deriveConsoleState[^}]*\}\s*from "@\/lib\/email\/console-state"/,
  );
  assert.equal(
    controlData.split("deriveConsoleState({").length - 1,
    1,
    "one derivation per request",
  );
  assert.match(
    controlData,
    /grafanaCheck: checkResult\.ok\s*\n\s*\?\s*\{\s*\n\s*enabled: checkResult\.data\.enabled,\s*\n\s*frequencyMs: checkResult\.data\.frequencyMs,\s*\n\s*probeIds: checkResult\.data\.probeIds,\s*\n\s*clicksPerRun: checkResult\.data\.clicksPerRun,/,
    "Grafana's four inputs are the ones the check already carries",
  );
  assert.match(
    controlData,
    /grafanaCheck: checkResult\.ok[\s\S]*?: null,/,
    "a check that cannot be read is unknown (null), not a disabled check",
  );
  assert.match(controlData, /github: githubConfig,/);
});

test("every section renders a field of the derived state", () => {
  assert.match(controlData, /volume=\{state\.volume\}/);
  assert.match(controlData, /pace=\{state\.pace\}/);
  assert.match(
    controlData,
    /clicksPerDay=\{state\.sources\.grafana\.clicksPerDay\}/,
  );
  assert.match(
    controlData,
    /clicksPerDay=\{state\.sources\.github\.clicksPerDay\}/,
  );
  assert.match(controlData, /targetCount=\{state\.targets\.activeCount\}/);
});

test("the page adds no day arithmetic of its own", () => {
  // From the one derivation to the end of the render: the rows feeding it are
  // allowed to compute a coverage cutoff, the console's displayed rates are not.
  const rendered = controlData.slice(controlData.indexOf("const state = deriveConsoleState"));
  assert.doesNotMatch(rendered, /clicksPerDay\(/);
  assert.doesNotMatch(rendered, /runnerClicksPerDay|grafanaClicksPerDay/);
  assert.doesNotMatch(rendered, /86_400|3_600|24 \* 60|DAY_MS/);
  assert.doesNotMatch(rendered, /totalClicksPerDay|grafanaVolume|githubVolume/);
});

test("the console has exactly one clicks-per-day sum, in the derivation", () => {
  // Ticket 14's red case: a second clicks-per-day sum anywhere in the panels
  // lets the aggregate and a source disagree. The derivation owns the number;
  // the only remaining call in a component is the Grafana chart's bars, which
  // plots the same function for the intervals the form offers.
  const read = (name: string): string =>
    readFileSync(new URL(`../../components/${name}`, import.meta.url), "utf8");

  const sums = ["pace-card.tsx", "targets-card.tsx", "github-source-card.tsx", "affiliate-control-panel.tsx"]
    .map((name) => [name, (read(name).match(/clicksPerDay\(/g) ?? []).length] as const);

  assert.deepEqual(
    sums,
    [
      ["pace-card.tsx", 0],
      ["targets-card.tsx", 0],
      ["github-source-card.tsx", 0],
      // The chart's seven bars, built from one call site and read by the preview.
      ["affiliate-control-panel.tsx", 1],
    ],
    "a panel that sums a rate again can disagree with the aggregate",
  );

  // And the aggregate itself is the derived field, not a sum of the source
  // headers: the pace card's configured rate is the same value.
  assert.match(controlData, /volume=\{state\.volume\}/);
  assert.match(controlData, /pace=\{state\.pace\}/);
  assert.match(
    controlData,
    /clicksPerDay=\{state\.sources\.grafana\.clicksPerDay\}/,
  );
  assert.match(
    controlData,
    /clicksPerDay=\{state\.sources\.github\.clicksPerDay\}/,
  );
});

test("one 24-hour total per scope: no live-panel figure, one per source", () => {
  // US 26/28. The live panel's "Last 24 hours" figure was GitHub-only while the
  // activity table's total followed `?source=`, so a Grafana scope left an
  // unlabelled GitHub number on screen. The panel now states only live windows;
  // each source's 24-hour total is the derived `sources.*.clicksLast24h`.
  const read = (name: string): string =>
    readFileSync(new URL(`../../components/${name}`, import.meta.url), "utf8");
  const live = read("live-panel.tsx");

  assert.doesNotMatch(live, /Last 24 hours/);
  assert.doesNotMatch(live, /minutes: 1440/);
  assert.doesNotMatch(live, /1440/, "the panel renders no 24-hour window");

  assert.match(controlData, /clicksLast24h=\{state\.sources\.grafana\.clicksLast24h\}/);
  assert.match(controlData, /clicksLast24h=\{state\.sources\.github\.clicksLast24h\}/);
  assert.equal(
    controlData.match(/clicksLast24h=/g)?.length,
    2,
    "one derived 24-hour total per source scope",
  );
});

test("the imported functions still produce the spec's numbers", () => {
  // GitHub: a 60 s segment plus a 60 s restart gap over 12 h, four targets,
  // three OSes: 360 cycles x 3 x 4 clicks.
  assert.equal(runnerClicksPerDay(60, 12 * 3_600, 60, 60, 4, RUNNER_OSES.length), 1_848);
  // Today's measured shape: one 15 s pass over five targets, a 24 h window,
  // replaced two minutes after it goes silent.
  assert.equal(runnerClicksPerDay(15, 24 * 3_600, 15, 120, 5, RUNNER_OSES.length), 5_505);
  // Grafana: 5-minute check on four probes at three clicks per run.
  assert.equal(grafanaClicksPerDay(5 * 60_000, 4, 3), 3_456);
});
