/**
 * The boundary that broke the build once: a `"use client"` component that
 * *value*-imports a server module.
 *
 * `affiliate-control-panel.tsx` imported `clickTableColumns` from
 * `@/lib/email/clicks`, which imports Drizzle and `@/lib/email/click-report`,
 * and `click-report` imports `node:net`. Turbopack then had to write a browser
 * chunk containing `node:net` and panicked on `/email`. A copy of the helper
 * would have hidden the symptom; a module boundary is the fix, and this test
 * is the guard that keeps the boundary.
 *
 * Two assertions, deliberately different:
 *
 * 1. No client file value-imports a known server module by name. This is the
 *    exact list the leak travelled through.
 * 2. Any local module a client file value-imports must not reach server-only
 *    code, transitively. That covers the modules that are pure today (the
 *    schedule maths in `sources.ts`) without forcing their helpers to move, and
 *    it fails the moment one of them grows a `node:*` or database import.
 *
 * `import type` is fine in both: it is erased before a chunk is built.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, "..");

/** Import prefixes that pull server-only code into whatever imports them. */
const SERVER_ONLY_PREFIXES = [
  "lib/db",
  "lib/env",
  "lib/github",
  "lib/tuxler",
  "lib/email/clicks",
  "lib/email/targets",
  "lib/email/live",
  "lib/email/pool-report",
  "lib/email/source-config",
  "lib/email/click-report",
  "lib/email/pool-control",
];

type ParsedImport = {
  specifier: string;
  typeOnly: boolean;
};

/** Every import statement in a file, and whether it survives into a chunk. */
function parseImports(text: string): ParsedImport[] {
  const out: ParsedImport[] = [];
  const statement =
    /import\s+(?:type\s+)?(?:([\s\S]*?)\s+from\s+)?["']([^"']+)["']/g;

  for (const match of text.matchAll(statement)) {
    const clause = match[1] ?? "";
    const specifier = match[2] ?? "";
    const isType = /^import\s+type\s/.test(match[0]);
    if (isType) {
      out.push({ specifier, typeOnly: true });
      continue;
    }

    // `import { type A, type B } from` is erased; one plain name keeps it.
    const braces = /\{([\s\S]*?)\}/.exec(clause);
    if (braces) {
      const named = braces[1]
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const allTypes = named.every((entry) => /^type\s/.test(entry));
      out.push({ specifier, typeOnly: allTypes });
      continue;
    }

    // A default or namespace binding is a value import; a bare `import "x"`
    // is a side-effect import, which is also a value import.
    out.push({ specifier, typeOnly: false });
  }

  return out;
}

function isClientFile(text: string): boolean {
  return /^\s*(?:\/\/.*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(text);
}

/**
 * A `"use server"` module is a reference, not bundled code: importing it from a
 * client component is how a form reaches a server action. The walk stops there.
 */
function isServerActionModule(text: string): boolean {
  return /^\s*(?:\/\/.*\n|\/\*[\s\S]*?\*\/\s*)*["']use server["']/.test(text);
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules") continue;
      out.push(...listSourceFiles(full));
      continue;
    }
    if (/\.(tsx?|mts)$/.test(entry) && !/\.test\.(tsx?|mts)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

/** Resolve an `@/…` or relative specifier to a file under `src`, or null. */
function resolveLocal(specifier: string, fromFile: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = join(srcRoot, specifier.slice(2));
  } else if (specifier.startsWith(".")) {
    base = resolve(dirname(fromFile), specifier);
  } else {
    return null;
  }

  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next suffix.
    }
  }
  return null;
}

/** A module's value imports, resolved to local files where they are local. */
function valueImportsOf(file: string): { specifier: string; local: string | null }[] {
  return parseImports(readFileSync(file, "utf8"))
    .filter((entry) => !entry.typeOnly)
    .map((entry) => ({
      specifier: entry.specifier,
      local: resolveLocal(entry.specifier, file),
    }));
}

/** The chain from `file` to a server-only import, or null when it is safe. */
function serverReach(
  file: string,
  seen: Set<string> = new Set(),
): string[] | null {
  if (seen.has(file)) return null;
  seen.add(file);

  for (const { specifier, local } of valueImportsOf(file)) {
    if (specifier.startsWith("node:") || specifier === "server-only") {
      return [`${relative(srcRoot, file)} → ${specifier}`];
    }
    if (local === null) continue;

    const rel = relative(srcRoot, local).replace(/\\/g, "/");
    if (SERVER_ONLY_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
      return [`${relative(srcRoot, file)} → ${rel}`];
    }
    if (isServerActionModule(readFileSync(local, "utf8"))) continue;

    const deeper = serverReach(local, seen);
    if (deeper) {
      return [`${relative(srcRoot, file)} → ${rel}`, ...deeper];
    }
  }

  return null;
}

test("client components never value-import server-only modules", () => {
  const files = [
    ...listSourceFiles(join(srcRoot, "components")),
    ...listSourceFiles(join(srcRoot, "app")),
  ].filter((file) => isClientFile(readFileSync(file, "utf8")));

  assert.ok(files.length > 0, "the walk found the app's client components");

  const violations: string[] = [];
  for (const file of files) {
    const chain = serverReach(file);
    if (chain) violations.push(chain.join("\n    "));
  }

  assert.deepEqual(
    violations,
    [],
    `a client chunk would bundle server-only code:\n  ${violations.join("\n  ")}`,
  );
});

test("the one known leak's modules are on the deny list", () => {
  // A regression here means the list drifted, not that a component is bad:
  // `clicks` (Drizzle + `click-report`'s `node:net`) and `click-report` are the
  // modules the `/email` panic came through.
  for (const prefix of ["lib/email/clicks", "lib/email/click-report"]) {
    assert.ok(
      SERVER_ONLY_PREFIXES.includes(prefix),
      `${prefix} stays denied to client code`,
    );
  }
  assert.ok(
    !SERVER_ONLY_PREFIXES.includes("lib/email/sources"),
    "sources.ts is dependency-free schedule maths; the reachability check covers it",
  );
});
