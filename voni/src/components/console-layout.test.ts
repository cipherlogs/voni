import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

/**
 * Ticket 17: the console survives a 390 px screen and speaks plainly.
 *
 * The defects were structural, so the guards are structural too. A phone-sized
 * card used to lay its header out as `1fr auto`, which crushed the description
 * into the 88 px the action pill left over and put the title 4 px from the
 * pills; a four-pixel progress track read as a stray underline; and the pace
 * card wrote "3 runners x 1 target" beside copy that used "×". Each assertion
 * below names the structure that makes the defect impossible, not a screenshot
 * pixel.
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");
const component = (name: string): string =>
  readFileSync(join(here, name), "utf8");

const card = component("ui/card.tsx");
const progress = component("ui/progress.tsx");
const burst = component("burst-card.tsx");
const pace = component("pace-card.tsx");
const panel = component("affiliate-control-panel.tsx");
const targets = component("targets-card.tsx");
const live = component("live-panel.tsx");
const actions = readFileSync(join(srcRoot, "app/email/actions.ts"), "utf8");

/** The console's own copy: every card on `/email`, plus the actions' sentences. */
const CONSOLE_COPY = [
  "targets-card.tsx",
  "pace-card.tsx",
  "affiliate-control-panel.tsx",
  "github-source-card.tsx",
  "burst-card.tsx",
  "proxy-card.tsx",
  "rotation-card.tsx",
  "live-panel.tsx",
  "source-card.tsx",
];

test("a card header falls back to one column when the card is narrow", () => {
  // The two-column `1fr auto` grid is what crushed descriptions at 390 px: the
  // action took its width first, leaving the description an 88 px column. The
  // header now starts as one column and only becomes two when the *card* (not
  // the viewport, and not the header, which cannot query itself) is wide
  // enough for both.
  assert.match(
    card,
    /group\/card @container\/card flex flex-col/,
    "the card is the container its header measures",
  );
  const header = card.slice(
    card.indexOf("function CardHeader"),
    card.indexOf("function CardTitle"),
  );
  assert.doesNotMatch(
    header,
    /@container\/card-header/,
    "the header does not query itself: a container query only reaches descendants",
  );
  assert.match(
    header,
    /grid auto-rows-min grid-cols-1 items-start/,
    "the header is a single-column grid before anything else",
  );
  assert.match(
    header,
    /has-data-\[slot=card-action\]:@min-\[28rem\]\/card:grid-cols-\[1fr_auto\]/,
    "two columns only where the card itself is wide enough",
  );
  assert.ok(
    header.indexOf("grid-cols-1") <
      header.indexOf("@min-[28rem]/card:grid-cols-[1fr_auto]"),
    "the single column is the base the wide rule upgrades",
  );
  assert.match(
    header,
    /@max-\[28rem\]\/card:grid-rows-none/,
    "the two-row template is dropped with the two-column one",
  );

  const action = card.slice(
    card.indexOf("function CardAction"),
    card.indexOf("function CardContent"),
  );
  assert.match(
    action,
    /@max-\[28rem\]\/card:col-start-1/,
    "the action drops to its own row instead of holding column 2",
  );
  assert.match(action, /@max-\[28rem\]\/card:row-start-auto/);
  assert.match(action, /@max-\[28rem\]\/card:justify-self-start/);

  // No card may re-introduce a fixed column pair for its own header.
  for (const name of CONSOLE_COPY) {
    assert.doesNotMatch(
      component(name),
      /has-data-\[slot=card-action\]:grid-cols|grid-cols-\[1fr_auto\]/,
      `${name} uses the shared header, not a local column pair`,
    );
  }
});

test("the activity table is the only horizontal scroller on the console", () => {
  // A phone must not have to scroll the page sideways. Cards clip their own
  // overflow (the shared Card does), and the one wide thing — the click table —
  // moves inside its own scroller.
  assert.match(
    card,
    /group\/card @container\/card flex flex-col[\s\S]*?overflow-hidden/,
    "a card clips what would otherwise widen the page",
  );

  const scrollers: string[] = [];
  for (const name of CONSOLE_COPY) {
    if (component(name).includes("overflow-x-auto")) scrollers.push(name);
  }
  assert.deepEqual(scrollers, ["affiliate-control-panel.tsx"]);

  const surface = panel.slice(
    panel.indexOf("export function ClickSurface"),
    panel.indexOf("function ControlsSection"),
  );
  assert.match(surface, /overflow-x-auto/, "the table has the one scroller");
  assert.match(surface, /<table className="w-full min-w-max text-sm">/);

  // And no card sets a fixed pixel width that a 390 px viewport cannot fit.
  for (const name of CONSOLE_COPY) {
    assert.doesNotMatch(
      component(name),
      /(?:min-|max-)?w-\[\d+px\]/,
      `${name} carries no fixed pixel width`,
    );
  }
});

test("the console writes one multiplication sign", () => {
  // V12: "3 runners x 1 target" sat beside "4 probes × every 60 min".
  for (const name of CONSOLE_COPY) {
    const text = component(name);
    assert.doesNotMatch(
      text,
      /\b(?:runners?|targets?|probes?|clicks?|passes?|sessions?)\s+x\s+\d/i,
      `${name} uses ×, not x`,
    );
  }
  assert.doesNotMatch(
    actions,
    /\b(?:runners?|targets?|probes?|clicks?|passes?|sessions?)\s+x\s+\d/i,
    "the action sentences use × too",
  );

  assert.match(pace, /× \{targetCount\} target/, "the ceiling line uses ×");
  assert.match(panel, /× every \{frequency\} min ×/, "the volume line keeps ×");
});

test("a progress bar is a bar, and a non-zero fill is visible", () => {
  // V4: a 4 px track with a 0.17 % fill read as a stray underline under the
  // sentence. The track can be made taller, and any non-zero value keeps a
  // minimum visible fill instead of rounding away.
  assert.match(
    progress,
    /const hasFill = typeof value === "number" && value > 0;/,
    "the wrapper knows whether there is a fill to show",
  );
  assert.match(
    progress,
    /hasFill \? "min-w-1" : undefined/,
    "a tiny non-zero fill keeps a visible minimum width",
  );
  assert.match(progress, /trackClassName/, "a caller can size the track it needs");

  const budget = burst.slice(
    burst.indexOf("function BudgetBar"),
    burst.indexOf("export function BurstCard"),
  );
  assert.match(
    budget,
    /trackClassName="h-2"/,
    "the budget bar is 8 px, not the 4 px rule that read as an underline",
  );
  assert.match(
    budget,
    /VU-hours/,
    "the bar is labelled, so it cannot be mistaken for a separator",
  );
  assert.match(budget, /of \{FREE_VU_HOURS\}/, "and it states the figure it shows");
});

test("a label and its value cannot sit glued together", () => {
  // V5: "Last 24 hours" sat 1 px under the value above it with no separator.
  // A label that names a value now carries a hairline rule between the two.
  const field = panel.slice(
    panel.indexOf("function StatusField"),
    panel.indexOf("function SaveSubmitButton"),
  );
  assert.match(field, /border-b/, "the label is separated from its value");
  assert.match(field, /gap-2/, "and the pair is spaced, not stacked at 2 px");

  const windows = live.slice(
    live.indexOf('aria-label="Clicks by window"'),
    live.indexOf('aria-label="Runners by operating system"'),
  );
  assert.match(windows, /border-b/, "each window label is separated from its count");
});

test("the Targets card's header keeps the aggregate across the full row", () => {
  // The volume line and Pause all span the header at both widths: one column
  // below 28rem, both columns above it. `col-span-full` is valid in either.
  assert.match(
    targets,
    /<div className="col-span-full w-full">\s*<PauseAllControl/,
    "the aggregate is not dropped into the action's column",
  );
  assert.doesNotMatch(
    targets,
    /grid-cols-\[|col-start-2/,
    "the card does not lay out its own header columns",
  );
});
