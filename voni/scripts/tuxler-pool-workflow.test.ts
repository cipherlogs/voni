import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  POOL_HOLD_INPUTS,
  POOL_HOLD_MAX_MINUTES,
  POOL_HOLD_WORKFLOW_FILE,
  dispatchPoolHold,
  poolHoldRunName,
  type PoolHoldInput,
} from "../src/lib/github/dispatch";
import { RUNNER_OS_VALUES, type RunnerOs } from "../src/lib/email/click-report";

/**
 * The pool-only workflow is a contract with a file this test cannot run: a
 * GitHub runner. It is read as text and compared with the dispatcher as code,
 * so a renamed input, a click step smuggled back in, a per-run concurrency
 * group or a raised timeout fails at review time instead of at 3am when Start
 * dispatches a run that holds nothing — or clicks a live target.
 *
 * That the exits really answer is not testable here: only a dispatched run can
 * prove a Tuxler relay accepted the client. What is provable is that the run
 * has no click in it, which is what makes Start safe to press.
 */

const REPO = resolve(fileURLToPath(import.meta.url), "../../..");
const WORKFLOW = readFileSync(
  resolve(REPO, ".github/workflows", POOL_HOLD_WORKFLOW_FILE),
  "utf8",
);

/** The input names and their `type:` lines, as declared by the workflow. */
function declaredInputs(text: string): { names: string[]; types: string[] } {
  const marker = "\non:\n  workflow_dispatch:\n    inputs:\n";
  const start = text.indexOf(marker);
  assert.notEqual(
    start,
    -1,
    `${POOL_HOLD_WORKFLOW_FILE} must be workflow_dispatch with an inputs block`,
  );
  const block = text.slice(start + marker.length);
  const names: string[] = [];
  const types: string[] = [];
  for (const line of block.split("\n")) {
    if (/^\S/.test(line)) break;
    const name = /^ {6}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (name) {
      names.push(name[1]!);
      continue;
    }
    const type = /^ {8}type:\s*(\S+)$/.exec(line);
    if (type) types.push(type[1]!);
  }
  return { names, types };
}

/** The lines of one named step, so a comment elsewhere cannot satisfy a check. */
function step(name: string): string {
  const marker = `      - name: ${name}\n`;
  const start = WORKFLOW.indexOf(marker);
  assert.notEqual(start, -1, `${POOL_HOLD_WORKFLOW_FILE} has no step named ${name}`);
  const rest = WORKFLOW.slice(start + marker.length);
  const ends = [
    rest.indexOf("\n      - name: "),
    rest.indexOf("\n      - uses: "),
  ].filter((index) => index !== -1);
  return ends.length === 0 ? rest : rest.slice(0, Math.min(...ends));
}

/** The shell script only: comments and `env:` lines are not the command. */
function runBlock(stepText: string): string {
  const marker = "\n        run: |\n";
  const start = stepText.indexOf(marker);
  assert.notEqual(start, -1, "the step runs a script");
  return stepText.slice(start + marker.length);
}

const SWITCH = "Check the pool switch";
const START = "Start the exit pool";
const HOLD = "Hold the exit pool";
const STOP = "Stop the exit pool";

test("the workflow is dispatch-only and declares exactly the dispatcher's inputs", () => {
  assert.match(
    WORKFLOW,
    /^on:\n {2}workflow_dispatch:\n/m,
    "the only trigger is workflow_dispatch",
  );
  assert.doesNotMatch(
    WORKFLOW,
    /^ {2}(?:push|pull_request|pull_request_target|schedule|workflow_call|workflow_run):/m,
    "no second trigger may start a pool nobody asked for",
  );

  const { names, types } = declaredInputs(WORKFLOW);
  assert.deepEqual(
    names,
    Object.values(POOL_HOLD_INPUTS),
    "the workflow declares the names dispatchPoolHold sends",
  );
  assert.equal(
    types.length,
    names.length,
    "every input declares its type, so none is inferred",
  );
  assert.ok(
    types.every((type) => type === "string"),
    "a dispatch input is a string, as the dispatcher stringifies it",
  );

  assert.match(
    WORKFLOW,
    /TUXLER_POOL_TARGET: \$\{\{ inputs\.target \}\}/,
    "the dispatched target reaches the variable the client reads",
  );
  // A pool-only run holds the target as a session count too, so five exits are
  // five sessions of one live exit each (ADR-0016). Without it the held pool is
  // a single-session pool and the console reads `liveExitLimit: 1`.
  assert.match(
    WORKFLOW,
    /TUXLER_POOL_SESSIONS: \$\{\{ inputs\.target \}\}/,
    "the dispatched target is also the session count the client is told",
  );
  assert.match(
    WORKFLOW,
    /TUXLER_POOL_HOLD_MINUTES: \$\{\{ inputs\.holdMinutes \}\}/,
    "the dispatched hold reaches the loop that enforces it",
  );
});

test("it holds the OS it was dispatched for, and queues rather than cancels", () => {
  assert.match(
    WORKFLOW,
    /concurrency:\n {2}group: tuxler-pool-\$\{\{ inputs\.os \}\}\n {2}cancel-in-progress: false/,
    "one queued run per OS: a second start must not overlap the first",
  );

  // The cancel path discovers runs by display title, so the name the workflow
  // prints and the name the dispatcher exports must be the same string.
  const runName = /^run-name:\s*"([^"]+)"\s*$/m.exec(WORKFLOW);
  assert.ok(runName, `${POOL_HOLD_WORKFLOW_FILE} declares a run-name`);
  for (const os of RUNNER_OS_VALUES) {
    const printed: string = runName[1]!.replace("${{ inputs.os }}", os);
    assert.equal(
      poolHoldRunName(os),
      printed,
      `the cancel path looks for "${printed}"`,
    );
  }

  assert.match(WORKFLOW, /permissions:\n {2}contents: read\n/);
  assert.doesNotMatch(
    WORKFLOW,
    /contents: write|permissions: write-all|pull-requests: write|actions: write/,
    "holding exits needs no write permission on the repository",
  );
});

test("its timeout stays under the runner ceiling", () => {
  const match = /timeout-minutes:\s*(\d+)/.exec(WORKFLOW);
  assert.ok(match, "the job declares a timeout: a hang must fail, not sit");
  const minutes = Number(match[1]);
  assert.ok(minutes <= 150, `timeout ${minutes} must stay at or under 150 minutes`);
  assert.ok(
    minutes > POOL_HOLD_MAX_MINUTES,
    "the timeout must outlast the longest hold the dispatcher may ask for",
  );
});

test("the hold loop refuses a hold the timeout could not cover", () => {
  const hold = step(HOLD);

  assert.match(
    hold,
    /case "\$TUXLER_POOL_HOLD_MINUTES" in/,
    "a hand-run input is checked before a single minute is held",
  );
  assert.match(
    hold,
    /-lt 5/,
    "a hold shorter than the dispatcher's floor is refused, not clamped",
  );
  assert.ok(
    hold.includes(`-gt ${POOL_HOLD_MAX_MINUTES}`),
    "the loop enforces the same ceiling as the dispatcher",
  );
  assert.match(hold, /minute=\$\(\(minute \+ 1\)\)/, "the loop is bounded by the input");
});

test("the pool-only run starts a client, reports every minute, and clicks nothing", () => {
  const start = step(START);
  assert.match(
    start,
    /node --import tsx scripts\/tuxler-proxy\.mts/,
    "the client is the app's own CLI",
  );
  assert.match(
    start,
    /> tuxler-client\.log 2>&1 < \/dev\/null &/,
    "the client outlives the step without holding the step's output open",
  );
  assert.match(start, /echo \$! > tuxler-client\.pid/, "teardown can find the process");
  assert.doesNotMatch(
    start,
    /--no-pool/,
    "the pool is the point: the client fills exits, it does not run a bare session",
  );

  const hold = step(HOLD);
  const script = runBlock(hold);
  assert.match(
    hold,
    /node --import tsx scripts\/browser-pool-gate\.mjs --final/,
    "one health read per minute, through the script that owns the report shape",
  );
  assert.match(
    script,
    /"\$VONI_APP_URL\/api\/email\/pool\/report"/,
    "the health report goes to the intake the console reads",
  );
  assert.match(script, /-H "x-voni-click-secret: \$POOL_REPORT_SECRET"/);
  assert.match(script, /-H "x-voni-runner-os: \$POOL_REPORT_OS"/);
  assert.match(script, /sleep 60/, "a minute between reports, not two");
  assert.match(
    hold,
    /POOL_REPORT_SECRET: \$\{\{ secrets\.EMAIL_CLICK_REPORT_SECRET \}\}/,
    "the intake checks the same secret the click reports use",
  );
  assert.match(hold, /POOL_REPORT_OS: \$\{\{ inputs\.os \}\}/, "the report carries its OS");
  assert.match(
    hold,
    /VONI_APP_URL: \$\{\{ vars\.VONI_APP_URL \|\| 'https:\/\/voni\.cc' \}\}/,
    "an operator can point a staging run at staging; production is the fallback",
  );

  const stop = step(STOP);
  assert.match(stop, /if: always\(\)/, "the client is torn down even when the hold failed");
  assert.match(stop, /kill "\$\(cat tuxler-client\.pid\)"/);

  // No click anywhere: no Playwright, no click runner, no affiliate target. A
  // pool-only start must be safe to press with the target list live.
  assert.doesNotMatch(WORKFLOW, /browser-click|playwright|chromium|--with-deps/i);
  assert.doesNotMatch(WORKFLOW, /eez\.es|affiliate/i);
  assert.doesNotMatch(
    WORKFLOW,
    /- name: [^\n]*click/i,
    "a step named for clicking is a click step however its body reads",
  );
});

test("the switch is honoured or the run fails at its first step with a sentence", () => {
  assert.match(
    WORKFLOW,
    /TUXLER_ENABLED: \$\{\{ inputs\.enabled \}\}/,
    "the switch is the dispatch input, so Start is honoured or named",
  );
  assert.doesNotMatch(
    WORKFLOW,
    /TUXLER_ENABLED: \$\{\{ vars\./,
    "the console cannot read a repository variable, so this run does not use one",
  );

  const check = step(SWITCH);
  assert.match(check, /if \[ "\$TUXLER_ENABLED" != "true" \]/, "only the exact word passes");
  assert.match(check, /TUXLER_ENABLED is not/, "the refusal names the switch");
  assert.match(check, /::error::/, "the annotation is what a reader sees first");
  assert.match(check, /exit 1/, "a switched-off pool is a red run, never a green no-op");

  // The step must run before anything is installed or held.
  const order = [SWITCH, "Checkout", START].map((name) =>
    name === "Checkout"
      ? WORKFLOW.indexOf("      - uses: actions/checkout@v4\n")
      : WORKFLOW.indexOf(`      - name: ${name}\n`),
  );
  for (const index of order) assert.notEqual(index, -1);
  assert.ok(order[0]! < order[1]!, "the switch is checked before the checkout");
  assert.ok(order[1]! < order[2]!, "and before the client is started");

  // Nothing is gated on the switch: a skip would be the silent no-op the input
  // exists to prevent. Only cleanup steps carry a condition, and it is always.
  const conditions = [...WORKFLOW.matchAll(/^\s+if:\s*(.+)$/gm)].map((m) => m[1]!.trim());
  assert.ok(conditions.length >= 1, "the teardown always runs");
  assert.ok(
    conditions.every((condition) => condition === "always()"),
    "no step may be skipped by the switch; the run fails instead",
  );
});

test("the dispatcher sends exactly those inputs, on main, as strings", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;

  const result = await dispatchPoolHold(
    { os: "ubuntu", target: 5, holdMinutes: 45, enabled: true },
    { fetcher, readSecret: async () => "ghp_test_token" },
  );

  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  assert.equal(result.mode, "dispatched");

  assert.equal(calls.length, 1);
  assert.match(
    calls[0]!.url,
    new RegExp(`/actions/workflows/${POOL_HOLD_WORKFLOW_FILE.replace(".", "\\.")}/dispatches$`),
  );

  const body = JSON.parse(String(calls[0]!.init.body)) as {
    ref: string;
    inputs: Record<string, string>;
  };
  assert.equal(body.ref, "main");
  assert.deepEqual(
    Object.keys(body.inputs).sort(),
    [...Object.values(POOL_HOLD_INPUTS)].sort(),
    "the input names are the workflow's own",
  );
  assert.equal(body.inputs[POOL_HOLD_INPUTS.os], "ubuntu");
  assert.equal(body.inputs[POOL_HOLD_INPUTS.target], "5");
  assert.equal(body.inputs[POOL_HOLD_INPUTS.holdMinutes], "45");
  assert.equal(
    body.inputs[POOL_HOLD_INPUTS.enabled],
    "true",
    "the switch rides the dispatch, or Start could not be honoured",
  );
});

test("no token hands back the manual command and makes no request", async () => {
  const fetcher = (async () => {
    throw new Error("an unconfigured dispatch must not reach GitHub");
  }) as unknown as typeof fetch;

  const result = await dispatchPoolHold(
    { os: "macos", target: 7, holdMinutes: 30, enabled: true },
    { fetcher, readSecret: async () => undefined },
  );

  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  assert.equal(result.mode, "manual");
  if (result.mode !== "manual") throw new Error("unreachable");
  assert.match(result.fallback.command, /gh workflow run tuxler-pool\.yml/);
  assert.match(result.fallback.command, /-f os=macos/);
  assert.match(result.fallback.command, /-f target=7/);
  assert.match(result.fallback.command, /-f holdMinutes=30/);
  assert.match(result.fallback.command, /-f enabled=true/);
});

test("an impossible request is refused before it reaches GitHub", async () => {
  const fetcher = (async () => {
    throw new Error("a refused dispatch must not reach GitHub");
  }) as unknown as typeof fetch;
  const deps = { fetcher, readSecret: async () => "ghp_test_token" };
  const base: PoolHoldInput = {
    os: "ubuntu",
    target: 5,
    holdMinutes: 30,
    enabled: true,
  };

  const badOs = await dispatchPoolHold({ ...base, os: "linux" as RunnerOs }, deps);
  const smallTarget = await dispatchPoolHold({ ...base, target: 2 }, deps);
  const longHold = await dispatchPoolHold({ ...base, holdMinutes: 121 }, deps);
  const fractional = await dispatchPoolHold({ ...base, holdMinutes: 1.5 }, deps);

  for (const result of [badOs, smallTarget, longHold, fractional]) {
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unreachable");
    assert.match(result.error, /^The pool hold was not dispatched: /);
  }
  assert.match(
    smallTarget.ok ? "" : smallTarget.error,
    /3 to 8/,
    "the refusal names the target range",
  );
  assert.match(
    longHold.ok ? "" : longHold.error,
    new RegExp(`5 to ${POOL_HOLD_MAX_MINUTES}`),
    "the refusal names the hold range",
  );
});
