import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * Source-text guards for the target card's wiring.
 *
 * There is no runtime test for a client component's form bodies in this repo,
 * so this asserts the contract the server actions read: which fields each form
 * sends, that the pending state is per row, and that the actions arrive as
 * props from the page rather than being imported behind its back.
 */

const card = readFileSync(new URL("./targets-card.tsx", import.meta.url), "utf8");
const page = readFileSync(
  new URL("../app/email/page.tsx", import.meta.url),
  "utf8",
);
const panel = readFileSync(
  new URL("./affiliate-control-panel.tsx", import.meta.url),
  "utf8",
);

/**
 * Ticket 16: the list is rendered once, and the one-off click ticks from it.
 *
 * The Grafana card used to render its own checkbox list of the same targets
 * (`oneOffTargets`), so the operator chose targets twice and two lists could
 * disagree about what a click would visit. There is now one list: each row
 * carries the checkbox, associated with the one-off form by id, and the panel
 * submits it.
 */
function oneOffPicker(): string {
  const start = card.indexOf("function TargetRow(");
  const end = card.indexOf("function PauseAllControl(");
  assert.ok(start > 0 && end > start, "the row is a top-level function");
  return card.slice(start, end);
}

test("the card takes the actions as props and imports only their state types", () => {
  assert.match(card, /from "@\/lib\/email\/target-state"/);
  assert.match(card, /\bTargetState\b/);
  assert.match(card, /\bTargetView\b/);
  assert.match(
    card,
    /import type \{ PauseAllState, PauseOutcome \} from "@\/app\/email\/actions"/,
    "the pause-all result types come from the action module, not a local copy",
  );

  // The page owns the action imports; importing a value here would let the card
  // bypass the props the page passes and hide a page that wired the wrong one.
  assert.doesNotMatch(
    card,
    /import \{(?![^}]*\btype\b)[^}]*\} from "@\/app\/email\/actions"/,
  );
});

test("the page imports the three actions and passes them to the card", () => {
  const actionsImport = page.match(
    /import \{([^}]*)\} from "@\/app\/email\/actions";/,
  );
  assert.ok(actionsImport, "the page imports its actions from one module");

  for (const name of ["addTarget", "toggleTarget", "removeTarget"]) {
    assert.match(
      actionsImport[1],
      new RegExp(`\\b${name}\\b`),
      `${name} is imported by the page`,
    );
    assert.match(page, new RegExp(`${name}=\\{${name}\\}`));
  }
});

test("the add form sends the URL field the action reads", () => {
  assert.match(card, /action=\{action\}[\s\S]*?name="url"/);
  assert.match(
    card,
    /placeholder="https:\/\/www\.glizzitrium\.com\/BCMPW39K\/XXXX\/\?creative_id=123"/,
  );
});

test("pause and resume send the row id and the target's new enabled value", () => {
  assert.match(
    card,
    /action=\{toggleAction\}[\s\S]*?name="id"[\s\S]*?name="enabled"[\s\S]*?<\/form>/,
  );
  assert.match(card, /value=\{target\.enabled \? "false" : "true"\}/);
});

test("remove sends the row id", () => {
  assert.match(
    card,
    /action=\{removeAction\}[\s\S]*?name="id"[\s\S]*?<\/form>/,
  );
});

test("each write control is a LoadingButton with its own pending flag", () => {
  assert.match(card, /import \{ LoadingButton \} from "@\/components\/loading-button"/);
  assert.match(card, /pending=\{pending\}/);
  assert.match(card, /pending=\{toggling\}/);
  assert.match(card, /pending=\{removing\}/);

  // Per-row hooks, not one list-wide boolean: pausing one target must not
  // blank every other row's buttons.
  assert.match(card, /useIntentActionState\(\s*toggleTarget,\s*INITIAL,?/);
  assert.match(card, /useActionState\(\s*removeTarget,\s*INITIAL,?\s*\)/);
});

/**
 * Ticket 09: the aggregate volume line and Pause all. The console exists to
 * show one number — what every enabled source adds up to per day — so these
 * assertions pin where that number comes from, what it says when Grafana
 * cannot be read, and that pausing everything is one labelled act rather than
 * an unlabelled spinner.
 */
test("the header states the one derived volume with its basis, from ConsoleState", () => {
  // Ticket 13/14. The line used to be assembled here — "Total N clicks/day
  // across M enabled sources" plus a second per-source breakdown that rendered
  // `clicksPerDay ?? 0`, so an unreadable Grafana check printed 0. The one
  // sentence now comes from the derivation, which names every source and the
  // gap when one could not be read.
  assert.match(card, /data-testid="email-targets-volume"/);
  assert.match(card, /\{volume\.basis\}/, "the derived basis is the one line");
  assert.doesNotMatch(card, /clicksPerDay \?\? 0/, "an unreadable rate is not zero");
  assert.doesNotMatch(card, /describeSource|sourceRows/, "no second per-source line");
  assert.match(card, /volume: ConsoleVolume/, "the card takes the derived volume");
  assert.match(
    card,
    /activeCount: number/,
    "the active count is handed in, not recounted from the rows",
  );
  assert.doesNotMatch(card, /targets\.filter\(/, "the card keeps no count of its own");
});

test("a disabled source contributes zero through the derivation, not an unavailable total", () => {
  // The basis names the source's own figure, so a disabled source reads as 0 in
  // that clause while the total stays the other source's number. There is no
  // "paused" branch here to disagree with the header badge.
  assert.doesNotMatch(card, /state === "disabled"/);
  assert.doesNotMatch(card, /state === "unavailable"/);
  assert.doesNotMatch(card, /Unavailable/);
});

test("Pause all is beside the aggregate line and posts to its own action", () => {
  assert.match(card, /pauseAll:/, "the action arrives as a prop");
  assert.match(card, /<form action=\{pauseAction\}>/);
  assert.match(card, /Pause all/);
  assert.match(
    card,
    /pauses the enabled targets and every continuous source[\s\S]*?queued GitHub segment keeps running/,
    "the copy says what Pause all now does, and what it still leaves alone",
  );
  assert.match(
    page,
    /pauseAllSources/,
    "the page imports the action",
  );
  assert.match(page, /pauseAll=\{pauseAllSources\}/);
});

test("Pause all names the targets it paused as its own outcome", () => {
  // One act, three parts. The target list is no longer left alone, and its
  // outcome is a sentence of its own: a silent Grafana or a refused target
  // write must not be able to hide behind the other's success.
  assert.match(card, /function targetsLine\(/);
  assert.match(card, /state\.targets/);
  assert.match(card, /could not be paused/);
  assert.match(card, /all targets paused/);
  assert.match(card, /already paused/);
  assert.match(
    card,
    /state\.grafana[\s\S]*?state\.github[\s\S]*?state\.targets/,
    "the toast lists each of the three outcomes",
  );
});

test("the target list is the only place a one-off target is chosen", () => {
  const ids = readFileSync(
    new URL("../lib/email/one-off-form.ts", import.meta.url),
    "utf8",
  );
  assert.match(ids, /export const ONE_OFF_CLICK_FORM_ID = "email-one-off-click";/);
  assert.match(
    card,
    /import \{ ONE_OFF_CLICK_FORM_ID \} from "@\/lib\/email\/one-off-form"/,
    "the one form id is shared, not copied as a string",
  );

  const row = oneOffPicker();
  assert.match(
    row,
    /form=\{ONE_OFF_CLICK_FORM_ID\}/,
    "the checkbox belongs to the one-off form in the Grafana card",
  );
  assert.match(row, /name="target"/, "it submits the field the action reads");
  assert.match(row, /value=\{target\.id\}/);
  assert.match(
    row,
    /target\.enabled \?[\s\S]{0,400}?name="target"/,
    "a paused row has no tick to submit: the action would refuse it",
  );
  assert.equal(
    card.split('name="target"').length - 1,
    1,
    "one list, one checkbox per row",
  );

  // And no second list anywhere else: the panel's old picker is gone.
  assert.doesNotMatch(panel, /oneOffTargets|OneOffTargetView/);
  assert.doesNotMatch(panel, /name="target"/);
  assert.doesNotMatch(page, /oneOffTargets/);
  assert.match(
    panel,
    /id=\{ONE_OFF_CLICK_FORM_ID\}/,
    "the form the row's checkbox names exists",
  );

  // The list must stay in the DOM while folded: it is that form's fields, and
  // an unmounted row would submit nothing from a card the operator never
  // opened.
  assert.match(
    card,
    /<CollapsibleContent keepMounted>/,
    "folding the Targets card does not empty the one-off selection",
  );
});

test("each affected source has its own pending line", () => {
  assert.match(card, /Pausing Grafana…/);
  assert.match(card, /Disabling GitHub…/);
  assert.match(
    card,
    /pausingAll \?[\s\S]*?Pausing Grafana…[\s\S]*?Disabling GitHub…/,
    "both lines render together while the single request runs",
  );
});

test("add, pause and remove results are toasts only", () => {
  assert.match(
    card,
    /useActionToast\(state, TARGET_ERROR_TITLE, \{ successTitle: "Target added" \}\)/,
  );
  assert.match(
    card,
    /successTitle: pauseIntent \? "Target paused" : "Target resumed"/,
  );
  assert.match(
    card,
    /useIntentActionState\(\s*toggleTarget,\s*INITIAL,\s*\(formData\) => formData\.get\("enabled"\) === "false",/,
    "pause/resume titles read the submitted value, not the revalidated row",
  );
  assert.doesNotMatch(
    card,
    /successTitle: target\.enabled \?/,
    "revalidation must not be able to invert the title",
  );
  assert.match(
    card,
    /useActionToast\(removeState, TARGET_ERROR_TITLE, \{\s*successTitle: "Target removed"/,
  );
  assert.doesNotMatch(card, /<FeedbackAlert/, "no duplicate inline surface");
  // The pending lines stay: they show work in progress, not a result.
  assert.match(card, /Pausing Grafana…/);
});

test("per-source outcomes keep their sentences, in the toast", () => {
  assert.match(card, /state\.grafana/);
  assert.match(card, /state\.github/);
  assert.match(card, /check paused/);
  assert.match(card, /source disabled/);
  assert.match(card, /was already paused/);
  assert.match(card, /could not be paused/);
  assert.match(card, /could not be disabled/);
  assert.match(card, /successTitle: "Paused all targets and sources"/);
  assert.match(card, /details\.join\(" "\)/, "both lines ride in one toast");
  assert.doesNotMatch(
    card,
    /email-targets-pause-grafana|email-targets-pause-github/,
    "no inline outcome paragraphs remain",
  );
});
