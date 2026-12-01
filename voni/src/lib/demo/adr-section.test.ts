/**
 * One writer for a decision record's owned section: replace it in place, or
 * append it once. A prose mention of the heading must never be mistaken for
 * the section, because the walk would then leave a stale body and a duplicate.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { replaceAdrSection } from "./adr-section";

test("a section is appended when the record does not have one", () => {
  const markdown = "# Title\n\n**Status: accepted.**\n";
  const next = replaceAdrSection(markdown, "## Gate", "## Gate\n\nnew\n");
  assert.equal(next, "# Title\n\n**Status: accepted.**\n\n## Gate\n\nnew\n");
});

test("an existing section is replaced, not stacked", () => {
  const markdown = "# Title\n\n## Gate\n\nold\n\n## Other\n\nkeep\n";
  const next = replaceAdrSection(markdown, "## Gate", "## Gate\n\nnew\n");
  assert.equal(next, "# Title\n\n## Other\n\nkeep\n\n## Gate\n\nnew\n");
  assert.equal(next.match(/## Gate/g)?.length, 1);
});

test("a prose mention of the heading is not the section", () => {
  const markdown = "# Title\n\nsee ## Gate below for the rule.\n\n## Gate\n\nold\n";
  const next = replaceAdrSection(markdown, "## Gate", "## Gate\n\nnew\n");
  assert.match(next, /see ## Gate below for the rule\./);
  assert.equal(next.match(/## Gate\n\nold/), null);
  assert.equal(next.match(/\n## Gate\n/g)?.length, 1);
});

test("an empty document accepts the section alone", () => {
  assert.equal(replaceAdrSection("", "## Gate", "## Gate\n\nnew\n"), "## Gate\n\nnew\n");
});

/**
 * The decision records are the standing record, so the index and the two
 * records it points at are pinned. A demo/cascade ADR missing from the index,
 * an ADR-0011 that stops naming its tenant-only scope, or an ADR-0012 that
 * drops the reason Italian is not offered would make the record say something
 * the product does not do.
 */
const ADR_DIR = new URL("../../../../docs/adr/", import.meta.url);

function readRecord(name: string): string {
  return readFileSync(new URL(name, ADR_DIR), "utf8");
}

test("the ADR index lists the demo-cascade record", () => {
  const index = readRecord("README.md");
  assert.match(
    index,
    /0012-demo-cascade-only\.md/,
    "the index points at the demo-cascade ADR",
  );
});

test("ADR-0011 keeps the tenant path as its only scope", () => {
  const record = readRecord("0011-owned-cascade-with-meta-muse.md");
  assert.match(record, /tenant path only/i, "ADR-0011 says which surface it still governs");
  assert.match(record, /0012-demo-cascade-only\.md/, "and points the demo at ADR-0012");
});

test("ADR-0012 withdraws Italian for its market reason, not a weak locale", () => {
  const record = readRecord("0012-demo-cascade-only.md");
  assert.match(record, /Italian/, "the withdrawn Locale is named");
  assert.match(
    record,
    /Italian[^.]*not a target market|not a target market[^.]*Italian/i,
    "the reason is that Italian is not a target market for the demo",
  );
  assert.match(
    record,
    /remain[^.]*in the code[^.]*unused|stay[^.]*in the code[^.]*unused/i,
    "the renderings stay in the code unused, so nothing shipped is hidden",
  );
});

test("ADR-0012 cites the trace and cost evidence by producer", () => {
  const record = readRecord("0012-demo-cascade-only.md");
  for (const producer of ["EventWriter", "CallEventLog", "cascade.cost.cost_call"]) {
    assert.match(record, new RegExp(producer.replace(".", "\\.")), `cites ${producer}`);
  }
  assert.match(record, /cost\.priced/, "names the priced row");
  assert.match(record, /check:real-legs/, "names the key-gated proof (ticket 22)");
});

/**
 * The pool's Start/Stop record is the standing answer to "why did the pool
 * come back after I stopped it?", so the index must list it and the two
 * properties a future implementer could quietly undo — the hold lives on the
 * source row, and a stopped pool stays stopped — must stay stated.
 */
test("the ADR index lists the explicit pool start/stop record", () => {
  const index = readRecord("README.md");
  assert.match(
    index,
    /0017-the-pool-is-started-and-stopped-explicitly\.md/,
    "the index points at the Start/Stop ADR",
  );

  const links = [...index.matchAll(/\]\((\d{4}-[^)\s]+\.md)\)/g)].map((match) => match[1]);
  assert.ok(links.length > 0, "the index has a table of records");
  for (const link of links) {
    assert.doesNotThrow(() => readRecord(link), `the index link ${link} resolves`);
  }
});

/**
 * The pool's one-session-per-exit record is the law the rewrite keeps, so the
 * index must list it above the Start/Stop record and the three properties a
 * future implementer could quietly undo — one live exit per session, five exits
 * as five sessions, and a good release that spends nothing — must stay stated
 * beside the probe that measured them.
 */
const ONE_SESSION_PER_EXIT = "0016-one-session-per-live-exit.md";

test("the ADR index lists the one-session-per-exit record above Start/Stop", () => {
  const index = readRecord("README.md");
  const created = index.indexOf(ONE_SESSION_PER_EXIT);
  assert.ok(created !== -1, "the index points at the one-session-per-exit ADR");

  const startStop = index.indexOf("0017-the-pool-is-started-and-stopped-explicitly.md");
  assert.ok(startStop !== -1, "the index still points at the Start/Stop ADR");
  assert.ok(created < startStop, "and lists 0016 above 0017");
  assert.doesNotMatch(
    index,
    /ADR-0016 is reserved/i,
    "the index no longer reserves the number for a future record",
  );
});

test("ADR-0016 states one session per live exit and five exits as five sessions", () => {
  const record = readRecord(ONE_SESSION_PER_EXIT);
  assert.match(
    record,
    /one Tuxler session owns exactly\s+one live exit/i,
    "the per-session law",
  );
  assert.match(record, /five exits are five sessions/i, "five means five sessions");
  assert.match(record, /POOL_LIVE_EXITS = 1/, "the per-session ceiling is named and kept");
});

test("ADR-0016 makes a good release free and cites the probe", () => {
  const record = readRecord(ONE_SESSION_PER_EXIT);
  assert.match(
    record,
    /released?[- ]good exit returns to\s+ready[^.]*no change/i,
    "a good release spends no change",
  );
  assert.match(record, /five-exit-probe\.md/, "links the probe measurement");
  assert.match(record, /five-exit-probe-raw\.md/, "links the raw output");
  assert.match(record, /ECONNRESET/, "names the failure the probe did not see");
  assert.match(record, /60[- ]s|60 seconds?/i, "holds the exits past sixty seconds");
});

test("ADR-0016 supersedes the one-session law, keeping only its per-session half", () => {
  const record = readRecord(ONE_SESSION_PER_EXIT);
  assert.match(record, /supersedes/i, "the earlier law is superseded, not edited away");
  assert.match(
    record,
    /cap on the pool/i,
    "and names what stopped being true: the cap on the pool",
  );
});

test("ADR-0017 holds a stopped pool stopped, on the source row", () => {
  const record = readRecord("0017-the-pool-is-started-and-stopped-explicitly.md");
  assert.match(record, /Start dispatches a pool-only run\s+per operating system/i, "Start is stated");
  assert.match(
    record,
    /Stop cancels those runs and writes a per-system\s+hold/i,
    "Stop and its hold are stated",
  );
  assert.match(record, /a stopped pool stays stopped/i, "the hold is durable");
  assert.match(record, /stopped_oses/, "the hold column is named");
  assert.match(record, /separate (?:stop )?table/i, "the separate table is named");
  assert.match(record, /rejected/i, "and rejected");
  assert.match(
    record,
    /join[^.]*hot (?:scheduling )?path/i,
    "for its reason: a join on the hot scheduling path",
  );
});
