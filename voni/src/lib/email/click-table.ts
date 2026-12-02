/**
 * The pure half of the affiliate click table: which page is open, and which
 * columns a scope can fill.
 *
 * This module has no database, no clock and no `node:*` import, because the
 * panel that renders the table is a `"use client"` component. It used to live
 * beside the queries in `./clicks`, which imports Drizzle and `./click-report`
 * (and through it `node:net`) — so importing the table helper dragged the whole
 * server graph into the browser chunk. The query module imports these helpers;
 * there is one implementation, not a copy.
 */

import type { ClickProducer } from "./click-report";

/**
 * The table's source filter lives in the query string, not in client state:
 * `?source=grafana` is the whole contract, so a copied URL opens the same
 * narrowed table and a reload cannot lose it.
 */
export const CLICK_SOURCE_PARAM = "source";

/**
 * Which page of history is open. `?page=` is the whole contract: a copied URL
 * opens the same page, and an absent, repeated, empty or nonsense value is the
 * newest page rather than an error the reader has to decode.
 */
export const CLICK_PAGE_PARAM = "page";

/**
 * A page number an operator may ask for. The bound is a guard against a
 * hand-edited URL turning into an absurd offset; it is not a product limit —
 * 20 rows a page reaches a million clicks well inside it.
 */
export const CLICK_PAGE_MAX = 100_000;

/**
 * The one clamp every page number goes through: a finite, whole, 1-based page
 * inside `[1, CLICK_PAGE_MAX]`. The URL parser, the page links and the query
 * offset all call this, so the bound is stated once and cannot disagree with
 * itself.
 */
export function clampClickPage(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(Math.max(1, Math.trunc(value)), CLICK_PAGE_MAX);
}

/** The 1-based page a `?page=` value asks for; anything unusable is page one. */
export function parseClickPage(raw: string | string[] | undefined): number {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== "string") return 1;
  return clampClickPage(Number.parseInt(first.trim(), 10));
}

/**
 * The link to one page of one scope. Page one omits the parameter, and the
 * scope is carried through, so "Older" never drops the filter the reader chose.
 */
export function clickPageHref(
  producer: ClickProducer | null,
  page: number,
): string {
  const params = new URLSearchParams();
  if (producer !== null) params.set(CLICK_SOURCE_PARAM, producer);
  const bounded = clampClickPage(page);
  if (bounded > 1) params.set(CLICK_PAGE_PARAM, String(bounded));
  const query = params.toString();
  return query === "" ? "/email" : `/email?${query}`;
}

/**
 * One table column, named by an id the panel renders and a label it shows.
 *
 * The set is not fixed: a scope shows the columns it can fill, so no reader has
 * to interpret a column that is empty in every row.
 */
export type ClickTableColumnId =
  | "time"
  | "target"
  | "source"
  | "exit"
  | "device"
  | "browser"
  | "userAgent"
  | "status"
  | "ms"
  | "finalHost";

export type ClickTableColumn = {
  id: ClickTableColumnId;
  label: string;
};

export const CLICK_TABLE_COLUMNS: readonly ClickTableColumn[] = [
  { id: "time", label: "Time" },
  { id: "target", label: "Target host" },
  { id: "source", label: "Source" },
  { id: "exit", label: "Exit" },
  { id: "device", label: "Device" },
  { id: "browser", label: "Browser" },
  { id: "userAgent", label: "User-Agent" },
  { id: "status", label: "Status" },
  { id: "ms", label: "ms" },
  { id: "finalHost", label: "Final host" },
];

/**
 * Whether the scope's clicks can carry an exit at all. Grafana reports a status
 * and never an exit; a one-off click runs from voni's own server, so it leaves
 * no proxy exit either. Only the browser runner does.
 */
function scopeRecordsExit(scope: ClickProducer | null): boolean {
  return scope === null || scope === "github";
}

/** The two observations that decide whether a scope recorded a status. */
export type ClickStatusEvidence = {
  /** The rows the table is about to render. */
  rows: readonly { status: number | null }[];
  /** The scope's grouped status buckets for the window. */
  byStatus: readonly { status: number | null; count?: number }[];
};

/**
 * The columns for one scope, chosen rather than fixed.
 *
 * An exit column only where the producer records exits (never for Grafana or a
 * one-off click), and a status column only where a status was actually
 * recorded — a column that would say "not recorded" in every row is a column of
 * noise, so it is dropped. Where the column is shown, a row without a status
 * says so in words (the panel renders it), never an empty pill.
 */
export function clickTableColumns(
  scope: ClickProducer | null,
  evidence: ClickStatusEvidence,
): ClickTableColumn[] {
  const statusRecorded =
    evidence.rows.some((row) => row.status !== null) ||
    evidence.byStatus.some((row) => row.status !== null);

  return CLICK_TABLE_COLUMNS.filter(
    (column) =>
      (column.id !== "exit" || scopeRecordsExit(scope)) &&
      (column.id !== "status" || statusRecorded),
  );
}
