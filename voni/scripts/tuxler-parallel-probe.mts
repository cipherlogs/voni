/**
 * Measurement gate for holding more than one live Tuxler exit.
 *
 * The pool ships `POOL_LIVE_EXITS = 1` because a second
 * `CHANGE_IP_COUNTRY_CITY` inside one session tears down the previous exit's
 * tunnel port. That law says nothing about *several* sessions, so before the
 * pool is rewritten to five exits this probe asks the only question that
 * matters: which structure yields five exits that each answer a real request?
 *
 * Two structures, both exactly as the production pool would drive them:
 *
 *   siblings      one root login, its exit acquired, then N-1 child sessions
 *                 logged in *through* that exit (the pool's own `dialBase`).
 *   independent   N separate logins from this machine, one exit each.
 *
 * Every exit is proven the only way an exit can be proven: a real HTTPS request
 * through its own loopback SOCKS port, with the answer's address compared to the
 * exit's. A port that opens and carries nothing is a dead exit, not a live one.
 *
 * Usage:
 *   node --env-file=.env.local --import tsx scripts/tuxler-parallel-probe.mts
 *   node --env-file=.env.local --import tsx scripts/tuxler-parallel-probe.mts --exits 5 --hold 60
 *   node --env-file=.env.local --import tsx scripts/tuxler-parallel-probe.mts --only siblings
 *
 * Credentials: TUXLER_EMAIL | TUXLER_USERNAME and TUXLER_PASSWORD | TUXLER_PASSWD.
 *
 * Spending: one location change per exit acquired, nothing else. It never runs
 * clicks and never runs in CI scheduling.
 */
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { startSession, type TuxlerSession } from "../src/lib/tuxler/control";
import { openUsExit, type TuxlerExit } from "../src/lib/tuxler/exit";
import {
  DEFAULT_RELAY_ENTRY_HOST,
} from "../src/lib/tuxler/exit";
import { exitTunnelDialer, tunneledTransport } from "../src/lib/tuxler/transport";
import { isEntryPoint } from "./entry-point.mjs";

const run = promisify(execFile);

const HOST = process.env.TUXLER_HOST ?? DEFAULT_RELAY_ENTRY_HOST;
const CONTROL_PORT = Number(process.env.TUXLER_CONTROL_PORT ?? 29990);
const EMAIL = process.env.TUXLER_EMAIL ?? process.env.TUXLER_USERNAME ?? "";
const PASSWORD = process.env.TUXLER_PASSWORD ?? process.env.TUXLER_PASSWD ?? "";
/** Where the exit is asked to prove itself. Any HTTPS endpoint that echoes the caller. */
const PROOF_URL = process.env.TUXLER_PROBE_URL ?? "https://api.ipify.org";

export type Structure = "siblings" | "independent";

export interface ExitProof {
  exitId: string;
  ip: string;
  city: string | null;
  state: string | null;
  asn: string;
  localPort: number;
  /** The address the endpoint saw, through this exit's own SOCKS port. */
  answeredAs: string | null;
  answered: boolean;
  /** Round trip of the proving request, milliseconds. */
  ms: number | null;
  /** The proving request's first error line, when it failed. */
  error: string | null;
  /** `true` when the failure read as a reset rather than a clean refusal. */
  reset: boolean;
}

export interface StructureResult {
  structure: Structure;
  login: "ok" | "failed";
  /** Location changes this structure spent. */
  changesSpent: number;
  /** Exits the structure held, answering or not. */
  exits: { ip: string; city: string | null; asn: string; port: number }[];
  /** Proofs taken right after the structure was built. */
  atBuild: ExitProof[];
  /** Proofs taken again after the hold window: an exit can die in a minute. */
  atHold: ExitProof[];
  answeringAtBuild: number;
  answeringAtHold: number;
  /** Why the structure could not be built, when it could not. */
  failure: string | null;
}

/** One number this probe exists to produce: exits that answer at both checks. */
export function answeringAtBoth(result: StructureResult): number {
  const built = new Set(result.atBuild.filter((p) => p.answered).map((p) => p.exitId));
  // With no hold window there is no second check; the build check is the evidence.
  if (result.atHold.length === 0) return built.size;
  return result.atHold.filter((p) => p.answered && built.has(p.exitId)).length;
}

function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  return line ?? "no output";
}

/** A real request through the exit's own port. Nothing proves an exit but this. */
async function prove(exit: TuxlerExit): Promise<ExitProof> {
  const started = Date.now();
  let answeredAs: string | null = null;
  let error: string | null = null;
  try {
    const { stdout } = await run("curl", [
      "--socks5-hostname",
      `127.0.0.1:${exit.localPort}`,
      "-sS",
      "--max-time",
      "25",
      PROOF_URL,
    ]);
    answeredAs = firstLine(stdout);
  } catch (caught) {
    const failure = caught as { stderr?: string; message?: string };
    error = firstLine(failure.stderr ?? failure.message ?? String(caught));
  }
  return {
    exitId: exit.id,
    ip: exit.ip,
    city: exit.city,
    state: (exit.location.region ?? null) as string | null,
    asn: String(exit.asn.asn),
    localPort: exit.localPort,
    answeredAs,
    answered: answeredAs === exit.ip,
    ms: answeredAs === null ? null : Date.now() - started,
    error: answeredAs === exit.ip && error === null ? error : (error ?? (answeredAs === null ? null : `answered as ${answeredAs}`)),
    reset: /reset|ECONNRESET|connection reset/i.test(error ?? ""),
  };
}

function newSession(transport?: ReturnType<typeof tunneledTransport>): Promise<TuxlerSession> {
  return startSession({
    host: HOST,
    port: CONTROL_PORT,
    email: EMAIL,
    password: PASSWORD,
    ...(transport === undefined ? {} : { transport }),
  });
}

async function describe(exit: TuxlerExit) {
  return { ip: exit.ip, city: exit.city, asn: String(exit.asn.asn), port: exit.port };
}

/**
 * One root login, one exit, and the remaining exits reached by logging in
 * through that exit — the pool's own child-bucket shape.
 */
async function probeSiblings(exits: number, holdMs: number): Promise<StructureResult> {
  const result: StructureResult = {
    structure: "siblings",
    login: "failed",
    changesSpent: 0,
    exits: [],
    atBuild: [],
    atHold: [],
    answeringAtBuild: 0,
    answeringAtHold: 0,
    failure: null,
  };
  const sessions: TuxlerSession[] = [];
  const held: TuxlerExit[] = [];
  try {
    const root = await newSession();
    sessions.push(root);
    result.login = "ok";
    const relayHost = root.snapshot().host || HOST;

    const rootExit = await openUsExit({ session: root, relayHost, entryHost: HOST });
    result.changesSpent += 1;
    held.push(rootExit);
    result.exits.push(await describe(rootExit));

    // The same dialer the pool builds for a parent entry: a child's control
    // socket and its exit port both travel through the parent's relay port.
    const parentDial = exitTunnelDialer({
      relayHosts: [relayHost, HOST],
      exitPort: rootExit.port,
      label: rootExit.id,
    });

    for (let index = 1; index < exits; index += 1) {
      let session: TuxlerSession;
      try {
        session = await newSession(tunneledTransport(parentDial));
      } catch (error) {
        result.failure = `child #${index} could not log in through the parent exit: ${firstLine(
          error instanceof Error ? error.message : String(error),
        )}`;
        break;
      }
      sessions.push(session);
      try {
        const childExit = await openUsExit({
          session,
          relayHost: session.snapshot().host || relayHost,
          entryHost: HOST,
          dial: parentDial,
        });
        result.changesSpent += 1;
        held.push(childExit);
        result.exits.push(await describe(childExit));
      } catch (error) {
        result.failure = `child #${index} logged in but its change was refused: ${firstLine(
          error instanceof Error ? error.message : String(error),
        )}`;
        break;
      }
    }

    result.atBuild = await Promise.all(held.map(prove));
    result.answeringAtBuild = result.atBuild.filter((p) => p.answered).length;
    if (holdMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      result.atHold = await Promise.all(held.map(prove));
      result.answeringAtHold = result.atHold.filter((p) => p.answered).length;
    }
  } catch (error) {
    result.failure = result.failure ?? firstLine(error instanceof Error ? error.message : String(error));
  } finally {
    for (const exit of held) await exit.close().catch(() => {});
    for (const session of sessions) session.stop();
  }
  return result;
}

/** N separate logins from this machine, one exit each. Duplicate logins are unproven. */
async function probeIndependent(exits: number, holdMs: number): Promise<StructureResult> {
  const result: StructureResult = {
    structure: "independent",
    login: "failed",
    changesSpent: 0,
    exits: [],
    atBuild: [],
    atHold: [],
    answeringAtBuild: 0,
    answeringAtHold: 0,
    failure: null,
  };
  const sessions: TuxlerSession[] = [];
  const held: TuxlerExit[] = [];
  try {
    for (let index = 0; index < exits; index += 1) {
      let session: TuxlerSession;
      try {
        session = await newSession();
      } catch (error) {
        result.failure = `login #${index + 1} was refused (duplicate-login rule?): ${firstLine(
          error instanceof Error ? error.message : String(error),
        )}`;
        break;
      }
      result.login = index === 0 ? "ok" : result.login;
      sessions.push(session);
      try {
        const exit = await openUsExit({
          session,
          relayHost: session.snapshot().host || HOST,
          entryHost: HOST,
        });
        result.changesSpent += 1;
        held.push(exit);
        result.exits.push(await describe(exit));
      } catch (error) {
        result.failure = `login #${index + 1} could not acquire an exit: ${firstLine(
          error instanceof Error ? error.message : String(error),
        )}`;
        break;
      }
    }

    result.atBuild = await Promise.all(held.map(prove));
    result.answeringAtBuild = result.atBuild.filter((p) => p.answered).length;
    if (holdMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, holdMs));
      result.atHold = await Promise.all(held.map(prove));
      result.answeringAtHold = result.atHold.filter((p) => p.answered).length;
    }
  } catch (error) {
    result.failure = result.failure ?? firstLine(error instanceof Error ? error.message : String(error));
  } finally {
    for (const exit of held) await exit.close().catch(() => {});
    for (const session of sessions) session.stop();
  }
  return result;
}

export async function runProbe(options: {
  exits: number;
  holdMs: number;
  structures: Structure[];
}): Promise<StructureResult[]> {
  const results: StructureResult[] = [];
  for (const structure of options.structures) {
    const result =
      structure === "siblings"
        ? await probeSiblings(options.exits, options.holdMs)
        : await probeIndependent(options.exits, options.holdMs);
    results.push(result);
  }
  return results;
}

function render(results: StructureResult[], meta: Record<string, unknown>): string {
  const lines: string[] = [];
  lines.push(`# Tuxler parallel-exit probe — ${new Date().toISOString()}`);
  lines.push("");
  lines.push(`entry=${HOST}:${CONTROL_PORT} proof=${PROOF_URL} ${JSON.stringify(meta)}`);
  lines.push("");
  for (const result of results) {
    lines.push(`## ${result.structure}`);
    lines.push("");
    lines.push(`login=${result.login} changesSpent=${result.changesSpent} exitsHeld=${result.exits.length}`);
    lines.push(
      `answering at build=${result.answeringAtBuild} at hold=${result.answeringAtHold} at both=${answeringAtBoth(result)}`,
    );
    if (result.failure) lines.push(`failure=${result.failure}`);
    lines.push("");
    lines.push("| exit | city | asn | port | at build | at hold | reset |");
    lines.push("|---|---|---|---|---|---|---|");
    const hold = new Map(result.atHold.map((p) => [p.exitId, p]));
    for (const proof of result.atBuild) {
      const later = hold.get(proof.exitId);
      lines.push(
        `| ${proof.ip} | ${proof.city ?? "—"} | ${proof.asn} | ${proof.localPort} | ${
          proof.answered ? `answered in ${proof.ms}ms` : `FAILED: ${proof.error ?? "no answer"}`
        } | ${
          later === undefined ? "not checked" : later.answered ? `answered in ${later.ms}ms` : `FAILED: ${later.error ?? "no answer"}`
        } | ${proof.reset || (later?.reset ?? false) ? "reset" : ""} |`,
      );
    }
    lines.push("");
  }
  const best = results
    .map((result) => ({ structure: result.structure, exits: answeringAtBoth(result) }))
    .sort((a, b) => b.exits - a.exits)[0];
  lines.push("");
  lines.push(
    best === undefined
      ? "verdict: no structure was tried"
      : `verdict: ${best.exits >= 5 ? `GO — ${best.structure} yielded ${best.exits} answering exits` : `NO-GO — best structure ${best.structure} yielded ${best.exits} answering exits`}`,
  );
  lines.push("");
  return lines.join("\n");
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string): string => {
    const at = args.indexOf(`--${name}`);
    return at === -1 ? fallback : (args[at + 1] ?? fallback);
  };
  const exits = Number(flag("exits", "5"));
  const holdMs = Number(flag("hold", "60")) * 1000;
  const only = flag("only", "both");
  const structures: Structure[] = only === "both" ? ["siblings", "independent"] : [only as Structure];
  const out = flag("out", "");

  if (EMAIL === "" || PASSWORD === "") {
    console.error("tuxler-parallel-probe: set TUXLER_USERNAME/TUXLER_PASSWD (or EMAIL/PASSWORD)");
    process.exit(2);
  }

  const results = await runProbe({ exits, holdMs, structures });
  const text = render(results, { exits, holdSeconds: holdMs / 1000, structures });
  process.stdout.write(`${text}\n`);

  if (out !== "") {
    const file = path.resolve(out);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
    console.error(`probe output written to ${file}`);
  }

  const go = results.some((result) => answeringAtBoth(result) >= exits);
  process.exit(go ? 0 : 1);
}
