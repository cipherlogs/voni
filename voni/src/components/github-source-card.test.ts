/**
 * Source guards for the read-only GitHub source card.
 *
 * The card deliberately has no runtime behaviour to test in this repo (it is a
 * server component with no mutations), so what a reviewer must be able to
 * trust is asserted where it is written:
 *
 *   1. honest states are words — a never-run OS and a disabled source cannot
 *      render a measured-looking `0/4`;
 *   2. the card imports no mutation and renders no form;
 *   3. volume comes from `clicksPerDay`, never a second day arithmetic;
 *   4. the worst-OS status follows the fixed order (disabled, never, stale,
 *      live);
 *   5. every read happens in `EmailControlData`, behind `connection()`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { summariseRunnerClicks } from "@/lib/email/clicks";

const here = new URL(".", import.meta.url);
const card = readFileSync(new URL("./github-source-card.tsx", here), "utf8");
const page = readFileSync(new URL("../app/email/page.tsx", here), "utf8");

/** Index just past a comment or string literal starting at `i`, else `i`. */
function skipNonCode(src: string, i: number): number {
  if (src[i] === "/" && src[i + 1] === "/") {
    const newline = src.indexOf("\n", i);
    return newline < 0 ? src.length : newline + 1;
  }
  if (src[i] === "/" && src[i + 1] === "*") {
    const end = src.indexOf("*/", i + 2);
    return end < 0 ? src.length : end + 2;
  }
  const quote = src[i];
  if (quote === '"' || quote === "'" || quote === "`") {
    let j = i + 1;
    while (j < src.length && src[j] !== quote) {
      j += src[j] === "\\" ? 2 : 1;
    }
    return j + 1;
  }
  return i;
}

/** The body of `function name(...) { ... }`, braces included. */
function functionBody(src: string, name: string): string {
  const declaration = new RegExp(`function\\s+${name}\\s*\\(`);
  const match = declaration.exec(src);
  assert.ok(match, `expected ${name}() in the source`);

  const paramsOpen = src.indexOf("(", match.index);
  let depth = 0;
  let paramsClose = -1;
  for (let i = paramsOpen; i < src.length; i += 1) {
    const skipped = skipNonCode(src, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    if (src[i] === "(") depth += 1;
    if (src[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        paramsClose = i;
        break;
      }
    }
  }
  assert.ok(paramsClose > paramsOpen, `${name} has a parameter list`);

  const bodyOpen = src.indexOf("{", paramsClose);
  depth = 0;
  for (let i = bodyOpen; i < src.length; i += 1) {
    const skipped = skipNonCode(src, i);
    if (skipped !== i) {
      i = skipped - 1;
      continue;
    }
    if (src[i] === "{") depth += 1;
    if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(bodyOpen, i + 1);
    }
  }
  assert.fail(`${name} has a closed body`);
}

test("honest states: a never-run pass and a disabled source are words, not zeroes", () => {
  assert.match(card, /"Never run"/, "a never-run pass says so");
  assert.match(card, /"Not scheduled"/, "a disabled source is not scheduled");
  assert.match(
    card,
    /!osStats\.pass[\s\S]*?"Never run"/,
    "the no-pass branch precedes any numeric coverage",
  );
  assert.match(
    card,
    /!enabled[\s\S]*?"Not scheduled"/,
    "the disabled branch precedes any numeric coverage",
  );
  assert.match(
    card,
    /osStats\.pass\.total === 0[\s\S]*?"No active targets"/,
    "an all-paused list is not a 0/0 pass",
  );
  assert.match(
    card,
    /This source has no configuration row yet/,
    "a missing config row is said in words too",
  );
});

test("the enabled state is stated once: one header indicator, no second badge or body", () => {
  // Ticket 13. The header used to carry two identical outline badges — the
  // status badge and a health badge that repeated "Disabled" — plus a body
  // paragraph saying it again. One source, one enabled indicator.
  assert.equal(
    (card.match(/label: "Disabled"/g) ?? []).length,
    1,
    "the word Disabled labels exactly one indicator, in the header status",
  );
  assert.match(
    card,
    /status: !configured[\s\S]*?\{ label: "Disabled", variant: "outline" \}/,
    "the header status is the one enabled indicator",
  );
  assert.doesNotMatch(
    card,
    /data-testid="email-github-disabled"/,
    "no body paragraph restates the disabled state",
  );
  assert.doesNotMatch(
    card,
    /This source is disabled\. Nothing clicks from GitHub/,
    "the disabled sentence is gone",
  );
  assert.doesNotMatch(
    functionBody(card, "worstHealth"),
    /"Disabled"|!enabled/,
    "health describes the runs, not the switch",
  );
  assert.match(
    card,
    /!enabled\s*\n?\s*\?\s*\{ label: "Not scheduled", variant: "outline" \}/,
    "a disabled source's runs are not scheduled, said once as health",
  );
  // The toggle keeps a sentence that is true in both states instead of
  // prefixing it with "Enabled:"/"Disabled:".
  assert.doesNotMatch(card, /"Enabled: the ticker/);
  assert.doesNotMatch(card, /"Disabled: nothing is dispatched/);
});

test("controls arrive as props and no server action is imported", () => {
  assert.match(card, /["']use client["']/, "the card is interactive now");
  assert.match(card, /setEnabled:/, "enable/disable arrives as a prop");
  assert.match(card, /saveSchedule:/, "the schedule action arrives as a prop");
  assert.match(card, /dispatchNow:/, "dispatch arrives as a prop too");
  // Only the result types may cross the boundary, with `import type`: a value
  // import would let the card bypass the props the page passes.
  assert.match(
    card,
    /import type \{[^}]*ControlState[^}]*GithubDispatchState[^}]*\} from "@\/app\/email\/actions"/,
    "the action result types are imported, not restated",
  );
  assert.doesNotMatch(
    card,
    /import \{(?![^}]*\btype\b)[^}]*\} from "@\/app\/email\/actions"/,
    "no value is imported from the action module",
  );
  assert.doesNotMatch(card, /["']use server["']/);
});

test("volume is the one derived figure, not a local sum", () => {
  // Ticket 14. The card used to import and call `clicksPerDay` for a draft
  // preview; that was a second clicks-per-day figure which could disagree with
  // the header and the aggregate. The header now renders the derived value and
  // the card computes no rate at all.
  assert.doesNotMatch(
    card,
    /import\s*\{[^}]*clicksPerDay[^}]*\}\s*from "@\/lib\/email\/sources"/,
    "no local volume import",
  );
  assert.doesNotMatch(card, /clicksPerDay\(/, "no local volume call");
  assert.doesNotMatch(
    card,
    /86_400|86400/,
    "no second seconds-per-day arithmetic in the card",
  );
  assert.doesNotMatch(card, /function clicksPerDay/);
  assert.doesNotMatch(card, /@\/lib\/email\/volume/);
  assert.match(
    card,
    /formatCount\(sourceClicksPerDay\)/,
    "the header renders the figure the page derived",
  );
});

test("the card states its own 24-hour total, from the derived field", () => {
  // US 26/28. GitHub's 24-hour total is the console derivation's
  // `sources.github.clicksLast24h`; the card neither sums its rows nor reuses
  // the selected scope's total.
  assert.match(card, /clicksLast24h: number/, "the total arrives as a prop");
  assert.match(card, /formatCount\(clicksLast24h\)/, "the header renders the prop");
  assert.doesNotMatch(
    card,
    /windows\.find\([^)]*1440/,
    "the card does not read a window of its own",
  );
});

test("worst-OS status follows outside, never, stale, live", () => {
  const worst = functionBody(card, "worstHealth");

  const outsideAt = worst.indexOf("outsideWindow");
  const neverAt = worst.indexOf('includes("never")');
  const staleAt = worst.indexOf('includes("stale")');
  const liveAt = worst.indexOf('"Live"');

  assert.ok(outsideAt >= 0, "outside hours is handled");
  assert.ok(neverAt > outsideAt, "never-run is checked after outside hours");
  assert.ok(staleAt > neverAt, "stale is checked after never-run");
  assert.ok(liveAt > staleAt, "live is the fallback");

  assert.match(worst, /label: "Outside active hours"/);
  assert.match(worst, /label: "Never run"/);
  assert.match(worst, /label: "Stale"/);
  assert.match(worst, /label: "Live"/);
});

test("the GitHub card links only the stable workflow page", () => {
  assert.match(card, /href=\{workflowUrl\}/);
  assert.match(card, /Runs &amp; artifacts/);
  assert.doesNotMatch(
    card,
    /actions\/runs\//,
    "a dispatch has no run id, so no per-run URL is fabricated",
  );
  assert.doesNotMatch(card, /api\.github\.com/);
});

test("every read happens inside EmailControlData, behind the page boundary", () => {
  const data = functionBody(page, "EmailControlData");
  const gate = functionBody(page, "EmailPageGate");

  for (const read of [
    "readSourceConfig(",
    "newestClickByOs(",
    "runnerClicksSince(",
    "summariseRunnerClicks(",
  ]) {
    assert.ok(data.includes(read), `EmailControlData reads ${read}`);
    assert.ok(
      !gate.includes(read),
      `${read} must not run before the page gate`,
    );
  }

  assert.match(page, /await connection\(\);/, "the boundary is connection()");
  assert.match(
    page,
    /<AffiliateControlPanel[\s\S]*?<GithubSourceCard[\s\S]*?<BurstCard/,
    "the GitHub card sits between Grafana and Burst",
  );
  assert.match(page, /workflowUrl=\{BROWSER_CHECK_RUN_URL\}/);
});

test("each write control owns its pending state and its own changed text", () => {
  assert.match(
    card,
    /useActionState\(\s*saveSchedule,\s*INITIAL,?\s*\)/,
    "the schedule form tracks its own submission",
  );
  assert.match(
    card,
    /useIntentActionState\(\s*setEnabled,\s*INITIAL,/,
    "enable/disable tracks a second, independent submission, with its intent",
  );
  assert.match(card, /pending=\{savingSchedule\}/);
  assert.match(card, /pendingText="Saving…"/);
  assert.match(card, /pending=\{togglingSource\}/);
  assert.match(card, /pendingText=\{enabled \? "Disabling…" : "Enabling…"\}/);
  assert.match(
    card,
    /import \{ LoadingButton \} from "@\/components\/loading-button"/,
    "the house pending button, not a hand-rolled spinner",
  );

  // The two forms are separate: no shared boolean disables both controls.
  assert.doesNotMatch(card, /const \[pending/);
  assert.match(card, /<form action=\{saveScheduleAction\}/);
  assert.match(card, /<form\s+action=\{setEnabledAction\}/);
});

test("the preview describes the draft without quoting a second daily rate", () => {
  assert.match(
    card,
    /data-testid="email-github-preview"/,
    "the preview still says what the form would save",
  );
  // It describes passes, interval, window and target count — never a rate of
  // its own: the one clicks-per-day figure is the header's, from ConsoleState.
  assert.doesNotMatch(card, /clicks\/day with this pace/);
  assert.doesNotMatch(card, /previewPerDay|formatCount\(previewPerDay\)/);
  assert.match(card, /previewPerSegment/);
  // The header stays the derived figure, not the draft's.
  assert.match(
    card,
    /config === null \|\| sourceClicksPerDay === null[\s\S]*?formatCount\(sourceClicksPerDay\)/,
  );
});

test("schedule and enable results are toasts only, never an inline Alert", () => {
  assert.match(
    card,
    /import \{[^}]*useActionToast[^}]*\} from "@\/components\/action-feedback"/,
    "the toast helper lives in one module",
  );
  assert.doesNotMatch(card, /<FeedbackAlert/, "the duplicate inline surface is gone");
  assert.doesNotMatch(card, /data-testid="email-github-feedback"/);
  assert.doesNotMatch(card, /status-enter/, "no inline result Alert remains");

  assert.match(
    card,
    /useActionToast\(scheduleState, SOURCE_ERROR_TITLE, \{\s*successTitle: "Schedule saved"/,
    "a saved schedule is its own toast",
  );
  assert.match(
    card,
    /useActionToast\(enabledState, SOURCE_ERROR_TITLE, \{\s*successTitle: enableIntent === false \? "Source disabled" : "Source enabled"/,
    "the toggle names the state it just wrote",
  );
  assert.match(
    card,
    /useIntentActionState\(\s*setEnabled,\s*INITIAL,\s*\(formData\) => formData\.get\("enabled"\) === "true",/,
    "the title reads the submitted value, not the revalidated prop",
  );
  assert.doesNotMatch(
    card,
    /successTitle: enabled \?/,
    "revalidation must not be able to invert the title",
  );
});

test("targets x/x is the most recent pass, not a rolling window", () => {
  assert.match(
    card,
    /const PASS_BASIS = "most recent pass"/,
    "the basis is stated in words",
  );
  assert.match(card, /\(\{PASS_BASIS\}\)/, "and rendered beside the number");
  assert.match(
    card,
    /\$\{osStats\.pass\.hits\}\/\$\{osStats\.pass\.total\}/,
    "the numerator is the pass's hits, the denominator its active list",
  );
  assert.match(card, /const statsByOs = new Map\(/, "OS stats are keyed, not searched");
  assert.doesNotMatch(card, /byOs\.find\(/, "no linear lookup with a non-null assertion");

  const conclusion = functionBody(card, "passConclusionLabel");
  assert.match(conclusion, /"Complete"/);
  assert.match(conclusion, /"Partial"/);
  assert.match(conclusion, /"Failed"/);
  assert.match(conclusion, /"Never run"/);
  assert.match(
    conclusion,
    /complete[\s\S]*?partial[\s\S]*?Failed/,
    "the fixed conclusion order survives",
  );
});

test("a failed response is visible in words and never reads as unqualified Complete", () => {
  // A hit is any non-null status, so `targets x/x` can be full while every
  // response was a 500. The row therefore keeps the failed count in words.
  assert.match(
    card,
    /\$\{formatCount\(osStats\.failed\)\} of \$\{formatCount\(osStats\.clicks\)\} clicks failed/,
    "the failed count is spelled out in the row",
  );
  assert.match(
    card,
    /data-testid=\{`email-github-os-\$\{os\}-failures`\}/,
    "and rendered per OS, not only in aggregate",
  );
  assert.match(card, /clicks, none failed/, "a clean window still says so");

  // The word beside that count is the pass conclusion from the shared fold,
  // where Complete requires a delivered response on every shared target.
  assert.match(
    functionBody(card, "passConclusionLabel"),
    /pass\.conclusion === "complete"\) return "Complete"/,
    "the card's word is the fold's conclusion, never a second count",
  );

  const at = new Date("2026-11-23T08:00:00.000Z");
  const shared = ["https://a.example/one", "https://b.example/two"];
  const allError = summariseRunnerClicks(
    shared.map((target) => ({
      runnerOs: "ubuntu" as const,
      target,
      status: 500,
      passId: "pass-1",
      ranAt: at,
    })),
    shared,
  ).byOs.find((row) => row.os === "ubuntu");

  assert.equal(allError?.pass?.hits, 2, "x/x stays the response count");
  assert.equal(
    allError?.pass?.conclusion,
    "failed",
    "a pass of 500s is failed, never Complete",
  );

  const mixed = summariseRunnerClicks(
    [
      { runnerOs: "ubuntu", target: shared[0]!, status: 200, passId: "pass-2", ranAt: at },
      { runnerOs: "ubuntu", target: shared[1]!, status: 500, passId: "pass-2", ranAt: at },
    ],
    shared,
  ).byOs.find((row) => row.os === "ubuntu");
  assert.equal(
    mixed?.pass?.conclusion,
    "partial",
    "one delivered target among failures is partial",
  );
});

test("outside the active window the card says so instead of Stale", () => {
  assert.match(
    card,
    /import \{[^}]*insideWindow[^}]*\} from "@\/lib\/email\/sources"/,
    "the same window predicate the ticker uses",
  );
  assert.match(
    card,
    /const outsideWindow =[\s\S]*?enabled[\s\S]*?!insideWindow\(now, config\.windowSeconds, config\.windowStartHour\)/,
    "only an enabled source outside its own window",
  );
  const status = functionBody(card, "osStatus");
  assert.match(status, /if \(outsideWindow\) return "outside"/);
  assert.match(card, /if \(status === "outside"\) return "outline"/, "not destructive");
  assert.match(card, /"Outside active hours"/);
});

test("time selects show their labels closed, and the three windows are a radio group", () => {
  assert.match(card, /items=\{INTERVAL_ITEMS\}/, "the interval trigger shows 'Every 1 min'");
  assert.match(card, /items=\{START_HOUR_ITEMS\}/, "the start hour trigger shows '07:00 UTC'");
  assert.match(
    card,
    /const INTERVAL_ITEMS[\s\S]*?every|intervalOptionLabel/,
    "the label map is the same formatter the options render",
  );
  assert.match(
    card,
    /<RadioGroup[\s\S]*?WINDOW_SECONDS\.map[\s\S]*?<RadioGroupItem/,
    "three exclusive choices are a RadioGroup, not a Select",
  );
  assert.match(card, /name="window" value=\{draftWindow\}/, "the form still posts a window");
  assert.doesNotMatch(
    card,
    /<Select[\s\S]{0,200}WINDOW_SECONDS\.map/,
    "no window Select remains",
  );
});

test("the form fields are the actions' contract", () => {
  for (const field of ["interval", "window", "startHour", "enabled"]) {
    assert.match(
      card,
      new RegExp(`name="${field}"`),
      `${field} is posted under the name the action reads`,
    );
  }
  assert.match(card, /name="enabled"[\s\S]*?value=\{enabled \? "false" : "true"\}/);
  assert.match(card, /INTERVAL_SECONDS\.map/);
  assert.match(card, /WINDOW_SECONDS\.map/);
});

test("the page passes both actions to the card", () => {
  assert.match(
    page,
    /<GithubSourceCard[\s\S]*?setEnabled=\{setGithubSourceEnabled\}[\s\S]*?saveSchedule=\{saveGithubSchedule\}[\s\S]*?dispatchNow=\{dispatchGithubNow\}/,
    "the card gets all three server actions",
  );
  assert.doesNotMatch(
    page,
    /locked=\{/,
    "the gate renders before the console, so no card takes a lock state",
  );
  assert.match(
    page,
    /import \{[^}]*saveGithubSchedule[^}]*\} from "@\/app\/email\/actions"/,
  );
  assert.match(
    page,
    /import \{[^}]*dispatchGithubNow[^}]*\} from "@\/app\/email\/actions"/,
  );
});

test("every OS row carries its own Dispatch now, and each owns its pending state", () => {
  // One control per row: the dispatch form is rendered by the same map that
  // renders the per-OS rows, so a new OS cannot arrive without one.
  assert.match(
    card,
    /RUNNER_OSES\.map\(\(os\) => \{[\s\S]*?<DispatchControl\s+os=\{os\}/,
    "the runs-by-OS list renders one control per row",
  );
  assert.match(card, /name="os" value=\{os\}/, "the form posts the OS it belongs to");
  assert.match(card, /function DispatchControl/);

  const control = functionBody(card, "DispatchControl");
  assert.match(
    control,
    /useActionState\(\s*dispatchNow,\s*INITIAL_DISPATCH,?\s*\)/,
    "the pending flag lives in the row, not on the card",
  );
  assert.match(control, /pending=\{dispatching\}/);
  assert.match(control, /pendingText="Dispatching…"/);
  assert.doesNotMatch(control, /disabled=\{/, "nothing else disables a dispatch");
  assert.match(
    card,
    /import \{ LoadingButton \} from "@\/components\/loading-button"/,
  );

  // Nothing on the card shares that flag, so dispatching Ubuntu cannot disable
  // Windows or macOS — and the other two controls keep their own flags.
  assert.doesNotMatch(card, /const \[pending/);
  assert.doesNotMatch(card, /dispatching \|\|/);
  assert.doesNotMatch(card, /disabled=\{dispatching\}/);
  assert.equal((card.match(/useActionState\(/g) ?? []).length, 3);
  assert.equal(
    (card.match(/useIntentActionState\(/g) ?? []).length,
    1,
    "the enable toggle carries its submitted intent",
  );
});

test("a dispatched run is a toast action that opens the workflow", () => {
  const toast = functionBody(card, "useDispatchToast");
  assert.match(
    toast,
    /useActionToast\(\s*feedback,/,
    "the toast reads the derived result, not the raw dispatch state",
  );
  assert.match(
    toast,
    /manual \? "Could not run the check" : "Could not dispatch"/,
    "the error title is the card's own",
  );
  assert.match(
    toast,
    /\{ label: "View run", href: state\.runUrl \}/,
    "the run link is the toast action, not inline text",
  );
  assert.match(
    toast,
    /successTitle: manual \? "Run it yourself" : "Dispatched"/,
    "the title follows the mode, so a manual result never claims a dispatch",
  );
  const control = functionBody(card, "DispatchControl");
  assert.doesNotMatch(control, /<Alert/, "no inline result Alert in the row");
  assert.doesNotMatch(card, /View the run on GitHub/);
  assert.doesNotMatch(card, /api\.github\.com|authorization/);
});

test("a manual dispatch puts the exact command in the toast with a copy action", () => {
  assert.match(
    card,
    /const manual = state\.mode === "manual";/,
    "manual is a normal outcome, not an error",
  );
  assert.match(
    card,
    /const command = manual \? state\.fallback\?\.command : undefined;/,
  );
  assert.match(card, /import \{[^}]*copyCommand[^}]*\} from "@\/components\/action-feedback"/);

  const toast = functionBody(card, "useDispatchToast");
  assert.match(
    toast,
    /<code className="[^"]*break-all whitespace-pre-wrap[^"]*">/,
    "a long command wraps inside the toast",
  );
  assert.match(toast, /\{command\}/, "the command itself, not a summary");
  assert.match(
    toast,
    /\{ label: "Copy", onClick: \(\) => copyCommand\(command\) \}/,
    "the copy affordance is the toast action",
  );
  assert.match(toast, /timeout: command \? 12_000 : undefined/);
  assert.doesNotMatch(toast, /<pre|email-github-dispatch-\$\{os\}-copy/);
  // Neither the token nor any dispatch result is echoed into the command.
  assert.doesNotMatch(toast, /Bearer|authorization/i);
});

test("each OS dispatch owns its own toast, so two runs are two results", () => {
  assert.match(card, /function useDispatchToast/);

  const control = functionBody(card, "DispatchControl");
  assert.match(
    control,
    /useDispatchToast\(dispatchState\)/,
    "the effect lives in the row's own state",
  );

  const body = functionBody(card, "GithubSourceCard");
  assert.doesNotMatch(
    body,
    /dispatchState/,
    "the card shares no dispatch state between rows",
  );
  assert.doesNotMatch(card, /email-github-dispatch-\$\{os\}-result/);
});

// --- Restart: one control per OS, cancel then replace ---

test("every OS row has its own Restart, next to Dispatch now", () => {
  assert.match(
    card,
    /RUNNER_OSES\.map\(\(os\) => \{[\s\S]*?<DispatchControl\s+os=\{os\}[\s\S]*?<RestartControl\s+os=\{os\}/,
    "the same map that renders the row renders both controls",
  );
  assert.match(card, /function RestartControl/);

  const control = functionBody(card, "RestartControl");
  assert.match(
    control,
    /useActionState\(\s*restart,\s*INITIAL_DISPATCH,?\s*\)/,
    "the restart's pending flag lives in the row, not on the card",
  );
  assert.match(control, /pending=\{restarting\}/);
  assert.match(control, /pendingText="Restarting…"/);
  assert.doesNotMatch(control, /disabled=\{/, "nothing else disables a restart");
  assert.match(control, /name="os" value=\{os\}/);
  assert.match(
    control,
    /Cancels this OS&apos;s running segment, waits for it to stop, then/i,
    "the control says what a restart does, in order",
  );
});

test("Restart arrives as a prop and the page wires it", () => {
  assert.match(card, /restart:/, "the action arrives as a prop like the others");
  assert.match(
    page,
    /<GithubSourceCard[\s\S]*?restart=\{restartGithubSegment\}/,
    "the page passes the real action",
  );
  assert.match(
    page,
    /import \{[^}]*restartGithubSegment[^}]*\} from "@\/app\/email\/actions"/,
  );
});

test("a restart reports success and failure through the house toast", () => {
  assert.match(card, /function useRestartToast/);
  const toast = functionBody(card, "useRestartToast");
  assert.match(
    toast,
    /useActionToast\(state, "Could not restart the segment"/,
    "the failure title names the action, not a generic error",
  );
  assert.match(
    toast,
    /successTitle: "Restarted"/,
    "a success never claims a plain dispatch",
  );
  assert.match(
    toast,
    /\{ label: "View run", href: state\.runUrl \}/,
    "the replacement links to the workflow page as a toast action",
  );
  assert.doesNotMatch(toast, /<Alert/, "no inline result Alert in the row");
  assert.doesNotMatch(toast, /Bearer|authorization/i);
  assert.doesNotMatch(card, /actions\/runs\//, "the card never fabricates a run URL");

  const control = functionBody(card, "RestartControl");
  assert.match(
    control,
    /useRestartToast\(restartState\)/,
    "each row owns its restart result",
  );
});
