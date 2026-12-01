/**
 * The live target list: what the check, the one-off click and the next burst
 * may visit.
 *
 * `src/lib/email/targets.json` is the seed, not the list. It used to be written
 * back whenever the table was empty, so removing the last target silently
 * resurrected the whole default bag on the next render. That reseed is gone:
 * the operator can empty the list and it stays empty, and the seed stays here
 * as data for an explicit restore, which is a later decision.
 *
 * Two reads exist on purpose:
 *   - `activeTargetUrls` — enabled rows, what a producer draws from.
 *   - `allTargetUrls` — every row, paused included. This is the *host* allow
 *     list for a redirect chain: pausing the tracker would otherwise stop every
 *     sibling target's chain at its first hop.
 *
 * Nothing here authorises. The panel's actions gate with the control cookie
 * before calling in, because every exported action is a public endpoint.
 */

import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { affiliateTargets } from "@/lib/db/schema";
import { EMAIL_TARGETS } from "./pool";
import type { TargetView } from "./target-state";
import {
  canonicalTargetUrl,
  invalidTargetMessage,
  targetUrlProblem,
} from "./target-url";

/**
 * The seed bag, validated once in `pool.ts`.
 *
 * Exported so a future explicit "Restore defaults" action has one list to
 * apply. Reading never touches it: a seed is a decision, not a side effect, and
 * the console must not undo a deletion the operator meant.
 */
export const SEED_TARGETS = EMAIL_TARGETS;

/** Every row, in the order the card lists them. Never writes. */
export async function listAffiliateTargets(): Promise<TargetView[]> {
  const rows = await db
    .select({
      id: affiliateTargets.id,
      url: affiliateTargets.url,
      enabled: affiliateTargets.enabled,
    })
    .from(affiliateTargets)
    .orderBy(asc(affiliateTargets.createdAt), asc(affiliateTargets.url));
  return rows;
}

/**
 * One URL drawn uniformly from an already-filtered active list.
 *
 * Each click is its own event, so "without replacement" has nothing to span:
 * the provider bag still rotates within a process, but a target draw is one
 * pick from today's list. Callers refuse an empty list before calling, which
 * is why the non-null assertion is safe.
 */
export function pickActiveTarget(urls: readonly string[]): string {
  return urls[Math.floor(Math.random() * urls.length)]!;
}

/** What a click producer may draw from: enabled targets only. */
export async function activeTargetUrls(): Promise<string[]> {
  const targets = await listAffiliateTargets();
  return targets.filter((target) => target.enabled).map((target) => target.url);
}

/** Every row, paused included — the redirect chain's host allow list. */
export async function allTargetUrls(): Promise<string[]> {
  const targets = await listAffiliateTargets();
  return targets.map((target) => target.url);
}

export type AddTargetResult =
  | { ok: true; url: string; added: boolean }
  | { ok: false; error: string };

/**
 * Add one URL. The validation here is the panel's own rule
 * (`targetUrlProblem`), applied again because a server action is a public
 * endpoint: the form's `type="url"` is a convenience, not a check.
 */
export async function addAffiliateTarget(raw: string): Promise<AddTargetResult> {
  const problem = targetUrlProblem(raw);
  if (problem !== null) {
    return { ok: false, error: invalidTargetMessage(problem) };
  }
  // Canonical, not the pasted text: `https://x.com` and `https://x.com/` are
  // one target, and the unique index must see one value.
  const url = canonicalTargetUrl(raw);

  const inserted = await db
    .insert(affiliateTargets)
    .values({ url })
    .onConflictDoNothing()
    .returning({ id: affiliateTargets.id });

  return { ok: true, url, added: inserted.length > 0 };
}

export type TargetMutationResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

export async function setAffiliateTargetEnabled(
  id: string,
  enabled: boolean,
): Promise<TargetMutationResult> {
  const rows = await db
    .update(affiliateTargets)
    .set({ enabled })
    .where(eq(affiliateTargets.id, id))
    .returning({ url: affiliateTargets.url });

  const row = rows[0];
  if (!row) return { ok: false, error: "That target is no longer in the list." };
  return { ok: true, url: row.url };
}

/**
 * Pause every target in one write. `Pause all` means all, and a list of twenty
 * rows should not be twenty round trips.
 *
 * Returns how many rows changed, so the caller can say "every target is already
 * paused" rather than claiming a write it did not make.
 */
export async function pauseEveryAffiliateTarget(): Promise<number> {
  const rows = await db
    .update(affiliateTargets)
    .set({ enabled: false })
    .where(eq(affiliateTargets.enabled, true))
    .returning({ id: affiliateTargets.id });
  return rows.length;
}

/**
 * Remove one target, including the last one.
 *
 * The last row used to be refused. That made an empty list unreachable while
 * claiming the opposite: the read reseeded an empty table, so "remove the last
 * target" was a deletion the console quietly undid. The list is now the
 * operator's, and recorded clicks are unaffected — `affiliate_clicks` keeps the
 * URL each visit actually used, so a delete never rewrites history.
 */
export async function removeAffiliateTarget(
  id: string,
): Promise<TargetMutationResult> {
  const rows = await db
    .delete(affiliateTargets)
    .where(eq(affiliateTargets.id, id))
    .returning({ url: affiliateTargets.url });

  const row = rows[0];
  if (!row) return { ok: false, error: "That target is no longer in the list." };
  return { ok: true, url: row.url };
}
