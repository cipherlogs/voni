import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Ticket 16: the operator can empty the target list and it stays empty.
 *
 * The read used to write the seed back whenever the table was empty, so
 * removing the last target resurrected the whole default bag on the next
 * render: the operator's deletion was silently undone, and the only way to have
 * a list of one was to keep one they did not want. The seed is data for a later
 * explicit restore, never a side effect of reading.
 *
 * Source text, like the rest of the `/email` data tests: the runner has no
 * database, so what is asserted is the shape of the read and the write.
 */

const source = readFileSync(new URL("./targets.ts", import.meta.url), "utf8");

function bodyOf(name: string): string {
  const start = source.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = source.indexOf("\nexport ", start + 1);
  return next < 0 ? source.slice(start) : source.slice(start, next);
}

test("reading the list never reseeds an empty table", () => {
  const read = bodyOf("listAffiliateTargets");
  assert.doesNotMatch(
    read,
    /seedIfEmpty|insert\(affiliateTargets\)/,
    "a read cannot write the seed back over the operator's deletion",
  );
  assert.doesNotMatch(
    source,
    /async function seedIfEmpty/,
    "the automatic reseed is gone, not just bypassed",
  );
});

test("the seed data stays for a later explicit restore", () => {
  assert.match(
    source,
    /export const SEED_TARGETS = EMAIL_TARGETS;/,
    "the default bag is still here, exported so a restore action can use it",
  );
});

test("removing the last target is allowed", () => {
  const remove = bodyOf("removeAffiliateTarget");
  assert.doesNotMatch(
    remove,
    /length <= 1|This is the last target/,
    "the last row is removable; an empty list is the operator's choice",
  );
  assert.match(remove, /delete\(affiliateTargets\)/, "it is still a delete");
  assert.match(
    remove,
    /returning\(\{ url: affiliateTargets\.url \}\)/,
    "the removed URL is returned so the sentence can name it",
  );
});
