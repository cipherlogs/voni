"use client";

import { useActionState, useMemo, useState } from "react";
import { Network, Play, Square } from "lucide-react";
import { LoadingButton } from "@/components/loading-button";
import { useActionToast } from "@/components/action-feedback";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import { useCardDisclosure } from "@/components/card-disclosure";
import { CollapsibleCardTitle } from "@/components/collapsible-card-title";
import {
  Field,
  FieldDescription,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ControlState, PoolControlState } from "@/app/email/actions";
import type { ConsoleState } from "@/lib/email/console-state";
import type { PoolSystemOutcome } from "@/lib/email/pool-control";
import { RUNNER_OSES } from "@/lib/email/runner-os";
import {
  PROXY_COUNTRY,
  PROXY_HOLD_CHOICES,
  PROXY_HOLD_DEFAULT_MINUTES,
  PROXY_POOL_MAX,
  PROXY_POOL_MIN,
  PROXY_PROVIDER,
  PROXY_STATUS_LABELS,
  asnLabel,
  describeProxyHealth,
  exitKey,
  failureWords,
  parkedPoolSentence,
  type ProxyHealthRead,
  type ProxySettings,
  type ProxyStatus,
} from "@/lib/email/proxy-policy";
import { poolLimitGapText } from "@/lib/email/pool-limit";

/**
 * The Tuxler exit layer, before it is trusted with traffic.
 *
 * The card names the provider in its title, not only in a description an
 * operator has to read: "Proxy exits" asked "where is Tuxler?".
 *
 * The card answers three questions in the order an operator asks them: is the
 * client alive; if so, can it hold the pool; and if it can hold it, is there
 * quota to keep refilling it. Those are three different failures, so they get
 * three different headlines rather than one "unavailable" — a dead client, a
 * thin pool and a spent bucket send the operator to three different places.
 * The badge, the ready count and the one sentence that names the condition stay
 * in the header, so folding the card never hides how the pool is doing. Every
 * one of those is a field of the derived console state: the card takes no
 * minimum, no hold test and no staleness test of its own. The depth is counted
 * against the effective limit, not the saved target, so the header cannot
 * promise five exits while the pool holds one.
 *
 * The form is deliberately small. Country is not a control: the client refuses
 * any exit that is not US, so a dropdown would offer answers the system would
 * then have to refuse. The field travels as a fixed value so the server-side
 * refusal is still exercised, and the only choice is the pool target.
 *
 * `health` is read on the page, reset by reset. Nothing on this card spends a
 * change; the save writes two settings and the read is a plain `GET /health`.
 */

export type ProxyCardProps = {
  settings: ProxySettings;
  /**
   * The one derived pool state: hold, liveness, effective limit, ready count,
   * exits and per-OS status. The card renders these and never recomputes one, so
   * this is the only place the console states pool health.
   */
  pool: ConsoleState["pool"];
  /**
   * The health read behind the pool, for the two facts the derived state does
   * not carry: the change budget and the last failure.
   */
  health: ProxyHealthRead;
  action: (previous: ControlState, formData: FormData) => Promise<ControlState>;
  /** Queue one pool-only run per system and clear every hold. */
  startPool: (
    previous: PoolControlState,
    formData: FormData,
  ) => Promise<PoolControlState>;
  /** Cancel every system's pool run and hold them. */
  stopPool: (
    previous: PoolControlState,
    formData: FormData,
  ) => Promise<PoolControlState>;
};

const INITIAL: ControlState = { ok: false };

const STATUS_VARIANT: Record<ProxyStatus, "default" | "secondary" | "destructive"> = {
  ok: "default",
  parked: "secondary",
  "short-of-exits": "secondary",
  "client-down": "destructive",
  "out-of-quota": "destructive",
};

/** The hold choices as the select's own label map, built from the one list. */
const HOLD_ITEMS: Record<string, string> = Object.fromEntries(
  PROXY_HOLD_CHOICES.map((minutes) => [String(minutes), `${minutes} minutes`]),
);

function bucketName(depth: number | undefined): string {
  if (depth === undefined || depth === 0) return "Root bucket";
  return `Child bucket, depth ${depth}`;
}

const INITIAL_POOL: PoolControlState = { ok: false };

/**
 * A refusal no retry inside the request can fix — the switch is off, a
 * credential is unset, the page grant is gone. Those are the only results that
 * get an inline Alert beside the control; everything else is the toast, which
 * is `/email`'s one action-result surface.
 *
 * The result carries the answer (`refused`), rather than the card inferring it
 * from three empty outcome arrays: a result that reached the systems and failed
 * is still a result with something to read, and must not be mistaken for a
 * refusal just because one of its arrays is empty.
 */
function isBlockingRefusal(state: PoolControlState): boolean {
  return state.refused === true;
}

/**
 * The toast, minus a sentence the Alert is already showing.
 *
 * The state object passed to `useActionToast` decides when the toast fires, so
 * the suppression is memoised: a fresh `{ ok: false }` on every render would
 * fire the effect again on every render.
 */
function usePoolToast(
  state: PoolControlState,
  titles: { error: string; success: string; warning: string },
) {
  const blocking = isBlockingRefusal(state);
  const feedback = useMemo<PoolControlState>(
    () => (blocking ? { ok: false } : state),
    [blocking, state],
  );
  useActionToast(feedback, titles.error, {
    successTitle: titles.success,
    warningTitle: titles.warning,
  });
  return blocking;
}

/**
 * One system's line in a control's result, or its pending word while the
 * request is in flight.
 *
 * Pending state is keyed per system rather than held in one shared boolean:
 * every row says what is happening to *that* system, and the action's own
 * outcome replaces the word when it arrives.
 */
function PoolSystemRows({
  testId,
  pending,
  pendingText,
  systems,
}: {
  testId: string;
  pending: boolean;
  pendingText: string;
  systems?: PoolSystemOutcome[];
}) {
  if (!pending && (systems?.length ?? 0) === 0) return null;
  return (
    <ul className="grid gap-1 text-sm" data-testid={`${testId}-systems`}>
      {RUNNER_OSES.map((os) => {
        const system = systems?.find((entry) => entry.os === os);
        return (
          <li
            key={os}
            className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
            data-testid={`${testId}-${os}`}
          >
            <span className="font-mono text-xs">{os}</span>
            <span className="font-medium">
              {pending ? pendingText : (system?.label ?? "Not reached")}
            </span>
            {pending || !system ? null : (
              <span className="text-muted-foreground">{system.detail}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Start: one pool-only run per runner, no click, and every hold cleared.
 *
 * Its `useActionState` lives here rather than on the card so Start and Stop
 * keep separate pending flags — pressing one must not make the other look busy —
 * and so each returns into its own result rows.
 */
function StartExitsControl({ startPool }: { startPool: ProxyCardProps["startPool"] }) {
  const [state, formAction, starting] = useActionState(startPool, INITIAL_POOL);
  // The operator's choice, posted verbatim; the action validates it against the
  // workflow's 5–120 and refuses rather than clamping.
  const [holdMinutes, setHoldMinutes] = useState(PROXY_HOLD_DEFAULT_MINUTES);
  const blocking = usePoolToast(state, {
    error: "Could not start the exits",
    success: "Exits started",
    warning: "Partly started",
  });

  return (
    <div className="grid gap-2" data-testid="email-proxy-start">
      <form action={formAction}>
        <input type="hidden" name="holdMinutes" value={holdMinutes} />
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1">
            <FieldLabel htmlFor="email-proxy-hold">Hold for</FieldLabel>
            <Select
              items={HOLD_ITEMS}
              value={String(holdMinutes)}
              onValueChange={(next) => {
                if (next) setHoldMinutes(Number(next));
              }}
              disabled={starting}
            >
              <SelectTrigger
                id="email-proxy-hold"
                size="sm"
                className="w-36"
                data-testid="email-proxy-hold"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {PROXY_HOLD_CHOICES.map((minutes) => (
                    <SelectItem key={minutes} value={String(minutes)}>
                      {HOLD_ITEMS[String(minutes)]}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <LoadingButton
            type="submit"
            variant="outline"
            size="sm"
            pending={starting}
            pendingText="Starting…"
            icon={<Play />}
            data-testid="email-proxy-start-button"
          >
            Start exits
          </LoadingButton>
          <p className="text-muted-foreground text-xs">
            Holds exits on all three runners for the chosen time, sends no clicks,
            and clears a previous stop.
          </p>
        </div>
      </form>
      {blocking ? (
        <Alert variant="destructive" data-testid="email-proxy-start-error">
          <AlertTitle>Start was refused</AlertTitle>
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      ) : null}
      <PoolSystemRows
        testId="email-proxy-start"
        pending={starting}
        pendingText="Starting…"
        systems={state.systems}
      />
    </div>
  );
}

/**
 * Stop: cancel every system's pool run, then hold all three.
 *
 * A run that has not confirmed is shown as **cancelling** — never as stopped —
 * because the word comes from the action's own per-system outcome.
 */
function StopExitsControl({ stopPool }: { stopPool: ProxyCardProps["stopPool"] }) {
  const [state, formAction, stopping] = useActionState(stopPool, INITIAL_POOL);
  const blocking = usePoolToast(state, {
    error: "Could not stop the exits",
    success: "Exits stopped",
    warning: "Stop requested, still cancelling",
  });

  return (
    <div className="grid gap-2" data-testid="email-proxy-stop">
      <form action={formAction}>
        <div className="flex flex-wrap items-center gap-3">
          <LoadingButton
            type="submit"
            variant="outline"
            size="sm"
            pending={stopping}
            pendingText="Stopping…"
            icon={<Square />}
            data-testid="email-proxy-stop-button"
          >
            Stop exits
          </LoadingButton>
          <p className="text-muted-foreground text-xs">
            Cancels the pool on all three runners and holds them, so nothing
            dispatches the exits again until Start.
          </p>
        </div>
      </form>
      {blocking ? (
        <Alert variant="destructive" data-testid="email-proxy-stop-error">
          <AlertTitle>Stop was refused</AlertTitle>
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      ) : null}
      <PoolSystemRows
        testId="email-proxy-stop"
        pending={stopping}
        pendingText="Stopping…"
        systems={state.systems}
      />
    </div>
  );
}

/** One system's pool condition in the card's words. */
function osCondition(row: ConsoleState["pool"]["perOs"][number]): string {
  if (row.hold === "stopped") return "Stopped";
  if (row.hold === "disabled") return "Source off";
  if (row.live === "stale") return "Stale report";
  if (row.live === "live") return "Live";
  return row.ready === null ? "No report yet" : "Not running";
}

export function ProxyCard({
  settings,
  pool,
  health,
  action,
  startPool,
  stopPool,
}: ProxyCardProps) {
  const [state, formAction, saving] = useActionState(action, INITIAL);

  useActionToast(state, "Could not save the proxy settings", {
    successTitle: "Proxy saved",
  });

  // Everything pool-shaped is a field of the derived state. The card adds no
  // minimum, no hold test, no staleness test and no age arithmetic of its own.
  const stopped = pool.hold === "stopped";
  const disabled = pool.hold === "disabled";
  const stale = pool.live === "stale";
  const gap = poolLimitGapText(pool.effectiveLimit, settings.poolTarget);
  const verdict = describeProxyHealth(health, settings.poolTarget, pool.effectiveLimit);
  const reported = health.state === "reported" ? health.health : null;
  const stored =
    health.state === "reported" && health.source === "report" ? health : null;
  const reportAge =
    stored === null
      ? null
      : (pool.perOs.find((row) => row.os === stored.runnerOs)?.age ?? "unknown");
  const provenance =
    health.state === "reported"
      ? health.source === "live"
        ? "Live client"
        : `Last Segment report · ${health.runnerOs} · ${reportAge}${stale ? " · stale" : ""}`
      : null;
  const exits = pool.exits;
  const buckets = reported?.buckets ?? [];
  const failure = reported?.lastError ?? null;
  // One sentence for a parked pool: it is not thin supply and it will not
  // refill on its own, so "0 ready" must never be the whole story.
  const parkedSentence = parkedPoolSentence(pool.parked, failure);
  const reconnects = reported?.reconnects ?? 0;
  const refills = reported?.refills ?? 0;
  const { open, onOpenChange } = useCardDisclosure("email-proxy-card");
  const showLastReport = pool.ready > 0 && pool.live === "none";

  return (
    <Card data-testid="email-proxy-card">
      <Collapsible
        open={open}
        onOpenChange={onOpenChange}
        className="group/card grid gap-(--card-spacing)"
      >
        <CardHeader className="gap-2">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <CollapsibleCardTitle
              icon={<Network className="size-4" />}
              testId="email-proxy-trigger"
              level={3}
            >
              Tuxler exits
            </CollapsibleCardTitle>

            <div className="flex flex-wrap items-center gap-2">
              <span
                className="text-muted-foreground font-mono text-xs whitespace-nowrap"
                data-testid="email-proxy-exits"
              >
                {showLastReport ? "At last report: " : null}
                <span className="text-foreground font-medium">
                  {pool.ready}
                </span>{" "}
                of {pool.effectiveLimit} exits ready
                {gap === null ? null : (
                  <span data-testid="email-proxy-limit-gap"> · {gap}</span>
                )}
              </span>
              <Badge
                variant={
                  disabled
                    ? "outline"
                    : stopped || stale
                      ? "secondary"
                      : STATUS_VARIANT[verdict.status]
                }
                data-testid="email-proxy-status"
              >
                {stopped
                  ? "Stopped"
                  : disabled
                    ? "Off"
                    : stale
                      ? "Stale report"
                      : PROXY_STATUS_LABELS[verdict.status]}
              </Badge>
            </div>
          </div>
          <CardDescription>
            The residential US exits the GitHub Source clicks through. Provider:{" "}
            {PROXY_PROVIDER}.
          </CardDescription>
          {provenance === null ? null : (
            <p
              className="text-muted-foreground font-mono text-xs"
              data-testid="email-proxy-provenance"
            >
              {provenance}
            </p>
          )}
          {/* The pool's condition is stated once, here: a folded card must not
              hide a dead client, a spent bucket or a report that is no longer
              current, and the body must not repeat the same sentence in a
              second box. The badge stays a status word; this is the sentence
              that explains it. */}
          {disabled ? (
            <p
              className="text-sm font-medium"
              data-testid="email-proxy-condition"
            >
              The GitHub source is off, so no clicks are scheduled; Start exits
              still holds the pool on its own.
            </p>
          ) : stopped ? (
            <p
              className="text-sm font-medium"
              data-testid="email-proxy-condition"
            >
              Stopped: nothing dispatches the exits until Start.
            </p>
          ) : stale ? (
            <p
              className="text-sm font-medium"
              data-testid="email-proxy-condition"
            >
              The last report arrived {reportAge}; nothing here is live.
            </p>
          ) : parkedSentence !== null ? (
            <p
              className="text-sm font-medium"
              data-testid="email-proxy-condition"
            >
              {parkedSentence}
            </p>
          ) : verdict.status === "ok" ? null : (
            <p
              className="text-sm font-medium"
              data-testid="email-proxy-condition"
            >
              {verdict.headline}
            </p>
          )}
        </CardHeader>

        <CollapsibleContent>
          <CardContent className="grid gap-4">
            {/* The headline is above; the body adds only the reason, never a
                second copy of the condition. */}
            {disabled || stopped || stale || parkedSentence !== null || verdict.status === "ok" ? null : (
              <p
                className="text-muted-foreground text-sm"
                data-testid="email-proxy-detail"
              >
                {verdict.detail}
              </p>
            )}
            <section className="grid gap-3 border-t pt-4">
              <h4 className="text-sm font-medium">Start and stop the exits</h4>
              <StartExitsControl startPool={startPool} />
              <StopExitsControl stopPool={stopPool} />
            </section>

            <section className="grid gap-2">
              <h4 className="text-sm font-medium">Ready exits</h4>
              {exits.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  No US exit is ready right now.
                </p>
              ) : (
                <ul className="grid gap-1 text-sm">
                  {exits.map((exit, index) => (
                    <li
                      key={exitKey(exit, index)}
                      className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
                      data-testid="email-proxy-exit"
                    >
                      <span className="font-mono text-xs">{exit.ip}</span>
                      <span
                        className="text-muted-foreground font-mono text-xs"
                        data-testid="email-proxy-exit-port"
                      >
                        {exit.port === null ? "port not reported" : `port ${exit.port}`}
                      </span>
                      <span>{[exit.city, exit.state].filter(Boolean).join(", ") || "City not reported"}</span>
                      <span className="text-muted-foreground font-mono text-xs">
                        {exit.country} · {asnLabel(exit.asn) ?? "ASN not reported"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section
              className="grid gap-2"
              aria-label="Pool by operating system"
              data-testid="email-proxy-per-os"
            >
              <h4 className="text-sm font-medium">Per runner</h4>
              <ul className="grid gap-1 text-sm">
                {pool.perOs.map((row) => (
                  <li
                    key={row.os}
                    className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
                    data-testid={`email-proxy-os-${row.os}`}
                  >
                    <span className="font-mono text-xs">{row.os}</span>
                    <span>{osCondition(row)}</span>
                    <span className="text-muted-foreground">
                      {row.ready === null ? "No report yet" : `${row.ready} ready`}
                      {row.age === null ? null : ` · reported ${row.age}`}
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="grid gap-2">
              <h4 className="text-sm font-medium">Change budget</h4>
              {buckets.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {stored === null
                    ? "No bucket has reported a limit yet. Changes are spent on refills, never on clicks."
                    : "The Segment report carries no bucket snapshot, so per-bucket limits and changes are unknown. Its refill count is only an upper bound on changes spent."}
                </p>
              ) : (
                <ul className="grid gap-1 text-sm">
                  {buckets.map((bucket) => (
                    <li
                      key={bucket.clientIpHash ?? bucketName(bucket.depth)}
                      className="flex flex-wrap items-baseline gap-x-3 gap-y-1"
                    >
                      <span>{bucketName(bucket.depth)}</span>
                      <span className="text-muted-foreground">
                        {bucket.used ?? "?"} spent
                        {bucket.limit === null ? " (unmetered)" : ` of ${bucket.limit}`} ·{" "}
                        {bucket.remaining ?? "?"} left
                      </span>
                      {bucket.resetAt === null ? null : (
                        <span className="text-muted-foreground font-mono text-xs">
                          resets {bucket.resetAt}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <p className="text-muted-foreground text-sm">
              Last failure:{" "}
              <span className="text-foreground">
                {failure === null ? "none reported" : failureWords(failure.reason)}
              </span>
              {refills === 0 ? null : ` · ${refills} refills`}
              {reconnects === 0 ? null : ` · ${reconnects} reconnects since the client started`}
            </p>

            <form action={formAction} className="grid gap-4 border-t pt-4">
              <Field>
                {/* The country is a fact, not a choice: the field exists so the
                    server validates it, and the client refuses any other value. */}
                <input type="hidden" name="country" value={PROXY_COUNTRY} />
                <FieldLabel htmlFor="email-proxy-country">Country</FieldLabel>
                <div className="flex items-center gap-2">
                  <span id="email-proxy-country">United States (US)</span>
                  <Badge variant="outline">US only</Badge>
                </div>
                <FieldDescription>
                  US only — the client refuses an exit in any other country, and the
                  server refuses a request that names one. Nothing else can be
                  stored.
                </FieldDescription>
              </Field>

              <Field>
                <FieldLabel htmlFor="email-proxy-pool-target">Pool target</FieldLabel>
                <Input
                  id="email-proxy-pool-target"
                  name="poolTarget"
                  type="number"
                  min={PROXY_POOL_MIN}
                  max={PROXY_POOL_MAX}
                  step={1}
                  defaultValue={settings.poolTarget}
                  disabled={saving}
                  className="max-w-40"
                />
                <FieldDescription>
                  Three to eight exits; five by default. The pool fills to this size
                  and starts a refill below three.
                </FieldDescription>
              </Field>

              <div className="flex flex-wrap items-center gap-3">
                <LoadingButton
                  type="submit"
                  pending={saving}
                  pendingText="Saving…"
                  icon={<Network />}
                  disabled={saving}
                >
                  Save proxy
                </LoadingButton>
              </div>
            </form>
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
