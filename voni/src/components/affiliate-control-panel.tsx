"use client";

import Link from "next/link";
import { useActionState, useMemo, useState } from "react";
import { useFormStatus } from "react-dom";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Clock,
  Globe,
  Pause,
  Play,
  RefreshCw,
  Unlock,
} from "lucide-react";
import {
  runOneOffClick,
  saveVolume,
  toggleCheck,
  type ControlState,
} from "@/app/email/actions";
import { formatCount, useActionToast } from "@/components/action-feedback";
import { LoadingButton } from "@/components/loading-button";
import { describeClickExit } from "@/lib/email/click-exit";
import type { ClickProducer } from "@/lib/email/click-report";
import {
  clickTableColumns,
  type ClickTableColumnId,
} from "@/lib/email/clicks";
import type {
  ClickRow,
  FailureView,
  WindowTotals,
} from "@/lib/email/console-state";
import { failureWords } from "@/lib/email/proxy-policy";
import {
  SourceCard,
  type SourceCardSummary,
} from "@/components/source-card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCardDisclosure } from "@/components/card-disclosure";
import { CollapsibleCardTitle } from "@/components/collapsible-card-title";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import {
  Field,
  FieldDescription,
  FieldGroup,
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
import {
  TARGET_SELECTION_DEFAULT,
  type TargetSelection,
} from "@/lib/email/target-selection";
import { targetHost } from "@/lib/email/target-url";
import {
  FREQUENCY_MINUTES,
  FREE_TIER_EXECUTIONS_PER_MONTH,
  HIGH_VOLUME_CLICKS_PER_DAY,
  MAX_CLICKS_PER_RUN,
  clicksPerDay,
  executionsPerMonth,
} from "@/lib/email/volume";

/**
 * The Grafana source on the `/email` console, and the shared click surface that
 * used to live inside it.
 *
 * The card is only rendered once the page password has been accepted, and that
 * same grant is what the server-side actions re-check inside their own bodies —
 * so a hand-crafted request that skips this component entirely still gets
 * refused. There is no second secret to unlock the forms with.
 *
 * Plain, serialisable view shapes: the page converts Grafana's epoch
 * milliseconds and the database's `Date` values to strings before they cross
 * the RSC boundary.
 */

export type CheckView = {
  id: number;
  job: string;
  target: string;
  enabled: boolean;
  frequencyMs: number;
  probeIds: number[];
  /** Clicks one run sends, read from the stored script by the page. */
  clicksPerRun: number;
  /**
   * The rotation mode every producer runs with, resolved by the page from the
   * shared setting (and, until that is written, from the script's own marker).
   * The card shows it; it no longer sets it — the page-level `RotationCard`
   * does, because Grafana, GitHub, the one-off click and the burst all read the
   * same value.
   */
  targetSelection: TargetSelection;
  modified: string | null;
};

/**
 * One tickable target for "Run one click now". Only enabled rows are passed;
 * `url` is here so the picker can name the host instead of a database id.
 */
export type OneOffTargetView = {
  id: string;
  url: string;
};

export type ProbeView = {
  id: number;
  name: string;
  region: string;
};

export type StatsView = {
  total: number;
  byStatus: { status: number | null; count: number }[];
  avgMs: number | null;
  /**
   * Optional because the page owns the query → view mapping. The card renders
   * the line only when it is present, so a page that has not been updated yet
   * shows no empty bucket row.
   */
  byDevice?: { device: string | null; count: number }[];
};

/** The view shape of one `?source=` chip, built by the page's data boundary. */
export type ClickSourceChipView = {
  /** The `?source=` value this chip links to. */
  value: string;
  label: string;
  /** The producer this chip narrows to; null for All. */
  producer: ClickProducer | null;
  /** The link itself, so the panel never has to reconstruct the contract. */
  href: string;
  /** Whether this chip is the view the server resolved. */
  active: boolean;
};

export type AffiliateControlPanelProps = {
  check: CheckView | null;
  probes: ProbeView[];
  /**
   * Enabled target rows, for the one-off click's picker. The server re-reads
   * the rows itself and refuses an unknown or empty subset, so this list is
   * only what the operator may choose from, not the authority.
   */
  oneOffTargets: OneOffTargetView[];
  /**
   * The Grafana producer's 24-hour buckets: its card header reads them for the
   * one number a collapsed card must keep visible (its worst health) and its
   * body prints the total, latency, status and device mix inline. The shared
   * table has its own, filtered read — `ClickSurface` takes its stats as props.
   */
  stats: StatsView;
  /**
   * The one clicks-per-day figure the console derived for this source. The
   * header renders it; the card never recomputes it from the check's fields.
   */
  clicksPerDay: number | null;
  /**
   * Why `check` is null. The spec's prop list stopped at `check`, but a
   * destructive Alert that cannot name the reason is the silent failure the
   * repo's feedback protocol forbids, so the page passes the sanitized message.
   */
  checkError?: string | null;
};

const INITIAL: ControlState = { ok: false };
const MINUTE_MS = 60_000;

function frequencyLabel(frequencyMs: number): string {
  const minutes = frequencyMs / MINUTE_MS;
  return Number.isInteger(minutes) ? `${minutes} min` : `${frequencyMs} ms`;
}

/**
 * The closed option set as the `items` map a Base UI Select needs, so the
 * closed trigger shows "Every 5 min" rather than the raw minute value. The
 * options render this same map, so the open list and the closed trigger cannot
 * disagree.
 */
const FREQUENCY_ITEMS: Record<string, string> = Object.fromEntries(
  FREQUENCY_MINUTES.map((minutes) => [String(minutes), `Every ${minutes} min`]),
);

/** One interval's rate, as both the chart and the preview read it. */
type VolumeBar = { minutes: number; clicks: number };

/**
 * Clicks/day for every interval the panel offers, at the probe and
 * clicks-per-run values currently in the form.
 *
 * Built once, because the chart below and the preview above it must describe
 * the same arithmetic; the console's own clicks-per-day figure is the derived
 * one in the card header, never this draft.
 */
function volumeBars(probes: number, clicks: number): VolumeBar[] {
  return FREQUENCY_MINUTES.map((minutes) => ({
    minutes,
    clicks: clicksPerDay(minutes * MINUTE_MS, probes, clicks),
  }));
}

/**
 * The interval table as a bar chart, laid out by the card rather than by a
 * fixed canvas: each row is a label, a bar that fills the space it is given and
 * the value written out, so seven rows of five-digit numbers fit a 320 px phone
 * and the same rows fill a desktop card. The selected row is in the foreground
 * colour, the rest recede, and the bar length is never the only way to read a
 * number. Colours come from the theme tokens, so it follows the palette in both
 * schemes.
 */
function VolumeChart({
  bars,
  frequency,
}: {
  bars: VolumeBar[];
  frequency: number;
}) {
  const peak = Math.max(1, ...bars.map((bar) => bar.clicks));

  return (
    <figure className="grid w-full gap-2">
      <div className="text-muted-foreground grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 font-mono text-2xs">
        <span aria-hidden>interval</span>
        <span aria-hidden />
        <span className="text-right" aria-hidden>
          clicks/day
        </span>
      </div>
      <ul
        className="grid gap-1"
        data-testid="email-control-volume-chart"
        aria-label={`Clicks per day by interval: ${bars
          .map((bar) => `every ${bar.minutes} min ${bar.clicks}`)
          .join(", ")}`}
      >
        {bars.map((bar) => {
          const selected = bar.minutes === frequency;
          const width = Math.max(2, Math.round((bar.clicks / peak) * 100));
          return (
            <li
              key={bar.minutes}
              className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3"
              aria-current={selected ? "true" : undefined}
            >
              <span
                className={
                  selected
                    ? "text-foreground font-mono text-2xs font-medium"
                    : "text-muted-foreground font-mono text-2xs"
                }
              >
                {bar.minutes}m
              </span>
              <span
                className="bg-border h-2 overflow-hidden rounded-sm"
                aria-hidden
              >
                <span
                  className={
                    selected
                      ? "bg-primary block h-full rounded-sm"
                      : "bg-muted-foreground/30 block h-full rounded-sm"
                  }
                  style={{ width: `${width}%` }}
                />
              </span>
              <span
                className={
                  selected
                    ? "text-right font-mono text-2xs font-medium"
                    : "text-muted-foreground text-right font-mono text-2xs"
                }
              >
                {formatCount(bar.clicks)}
              </span>
            </li>
          );
        })}
      </ul>
      <figcaption className="text-muted-foreground text-xs">
        Clicks/day by interval at this probe and click count; the selected
        interval is highlighted.
      </figcaption>
    </figure>
  );
}

/**
 * The live estimate and the two lines that say when it stops being a test.
 * Pure arithmetic from the same module the action validates with, so the
 * preview cannot promise a number the save would refuse to create — and it
 * reads the selected bar rather than summing the same arithmetic a second time.
 */
function VolumePreview({
  probes,
  clicks,
  frequency,
}: {
  probes: number;
  clicks: number;
  frequency: number;
}) {
  const bars = volumeBars(probes, clicks);
  const perDay = bars.find((bar) => bar.minutes === frequency)?.clicks ?? 0;
  const perMonth = executionsPerMonth(frequency * MINUTE_MS, probes);
  const probeWord = probes === 1 ? "probe" : "probes";
  const clickWord = clicks === 1 ? "click" : "clicks";

  return (
    <div className="grid gap-3 rounded-lg border px-3 py-3">
      <p
        className="font-mono text-sm leading-relaxed break-words"
        data-testid="email-control-preview"
      >
        {probes} {probeWord} × every {frequency} min × {clicks} {clickWord} ={" "}
        <span className="font-medium">{formatCount(perDay)}</span> clicks/day
      </p>

      <VolumeChart bars={bars} frequency={frequency} />

      {perDay > HIGH_VOLUME_CLICKS_PER_DAY ? (
        <p
          className="text-destructive text-sm"
          data-testid="email-control-high-volume"
        >
          {formatCount(perDay)} clicks/day is volume where affiliate networks
          stop treating this as testing.
        </p>
      ) : null}
      {perMonth > FREE_TIER_EXECUTIONS_PER_MONTH ? (
        <p
          className="text-destructive text-sm"
          data-testid="email-control-free-tier"
        >
          About {formatCount(perMonth)} check executions/month at this interval
          — over Grafana&apos;s {formatCount(FREE_TIER_EXECUTIONS_PER_MONTH)}{" "}
          free-tier ceiling.
        </p>
      ) : null}
    </div>
  );
}

/** Deterministic, timezone-free display: identical on the server and client. */
function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 19) + "Z";
}

function hostOf(url: string | null): string {
  if (!url) return "—";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function statusBadgeVariant(
  status: number | null,
): "secondary" | "destructive" | "outline" {
  if (status === null) return "outline";
  return status >= 200 && status < 400 ? "secondary" : "destructive";
}

/**
 * What the check is doing, as the Grafana source card's body. The enabled
 * state moved up into the card header, where it stays visible when the card is
 * collapsed; everything here is detail that may be folded away.
 */
function StatusSection({
  check,
  checkError,
}: {
  check: CheckView | null;
  checkError: string | null;
}) {
  return (
    <section data-testid="email-control-status" className="grid gap-4">
      <h4 className="text-muted-foreground flex items-center gap-2 font-mono text-xs">
        <Clock className="size-3.5" aria-hidden />
        Check state
      </h4>
      <div className="grid gap-5">
        {check === null ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>Grafana check unavailable</AlertTitle>
            <AlertDescription>
              {checkError ??
                "The check could not be read. Grafana may be unreachable or unconfigured on this deployment."}
            </AlertDescription>
          </Alert>
        ) : (
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <StatusField label="interval">
              {frequencyLabel(check.frequencyMs)}
            </StatusField>
            <StatusField label="probes">{check.probeIds.length}</StatusField>
            {/* The check's rate is the header's derived clicks/day, not a
                fourth sum computed here from the saved fields. */}
            <StatusField label="clicks per run">
              {check.clicksPerRun}
            </StatusField>
            <StatusField label="check id">{check.id}</StatusField>
            <StatusField label="last modified">
              {formatWhen(check.modified)}
            </StatusField>
            <div className="sm:col-span-2 lg:col-span-3">
              <StatusField label="target">
                <span className="break-all">{check.target}</span>
              </StatusField>
            </div>
          </dl>
        )}
      </div>
    </section>
  );
}

function StatusField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-muted-foreground font-mono text-xs">{label}</dt>
      <dd className="font-mono text-sm break-all">{children}</dd>
    </div>
  );
}

/**
 * The Grafana source's own controls, inline in its expanded body. The card no
 * longer prints a 24-hour total: a scope's total renders once, in the activity
 * surface, so the same number cannot be stated twice with two scopes.
 */
function SaveSubmitButton({ disabled = false }: { disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <LoadingButton
      type="submit"
      pending={pending}
      pendingText="Saving…"
      icon={<CheckCircle2 />}
      disabled={disabled}
    >
      Save
    </LoadingButton>
  );
}

function ControlsForm({
  check,
  probes,
  oneOffTargets,
}: {
  check: CheckView | null;
  probes: ProbeView[];
  oneOffTargets: OneOffTargetView[];
}) {
  const [frequency, setFrequency] = useState<number>(() => {
    const minutes = check ? check.frequencyMs / MINUTE_MS : NaN;
    return FREQUENCY_MINUTES.find((option) => option === minutes) ?? 5;
  });
  const [selected, setSelected] = useState<number[]>(() => [
    ...(check?.probeIds ?? []),
  ]);
  // Held as text so an empty or half-typed field stays editable; the derived
  // number is what the preview and the save gate use.
  const [clicksText, setClicksText] = useState<string>(() =>
    String(check?.clicksPerRun ?? 1),
  );
  // Every enabled target starts ticked: a one-off click usually means "do the
  // check's work once", and an unticked default would leave the button dead
  // with no hint why. Nothing persists — a reload ticks all of them again.
  const [oneOffSelected, setOneOffSelected] = useState<string[]>(() =>
    oneOffTargets.map((target) => target.id),
  );

  const [saveState, saveAction, saving] = useActionState(saveVolume, INITIAL);
  const [toggleState, toggleAction, toggling] = useActionState(
    toggleCheck,
    INITIAL,
  );
  const [clickState, clickAction, clicking] = useActionState(
    runOneOffClick,
    INITIAL,
  );

  useActionToast(saveState, "Could not save the volume", {
    successTitle: "Volume saved",
  });
  useActionToast(toggleState, "Could not update the check", {
    successTitle: "Check updated",
  });
  useActionToast(clickState, "Could not run the click", {
    successTitle: "Click ran",
  });

  // A selected id can be missing from the probe list when Grafana's probe read
  // failed; render it rather than silently dropping it from the next save.
  const options = useMemo(() => {
    const known = probes.map((probe) => ({
      id: probe.id,
      name: probe.name || `Probe ${probe.id}`,
    }));
    const missing = (check?.probeIds ?? [])
      .filter((id) => !probes.some((probe) => probe.id === id))
      .map((id) => ({ id, name: `Probe ${id}` }));
    return [...known, ...missing];
  }, [probes, check]);

  const clicks = Number(clicksText);
  const clicksValid =
    Number.isInteger(clicks) && clicks >= 1 && clicks <= MAX_CLICKS_PER_RUN;
  // The preview reads a refused value as zero rather than as `NaN`: the field
  // itself says what is wrong, and a preview must never print nonsense.
  const previewClicks = clicksValid ? clicks : 0;
  const previewProbes = selected.length;
  const disabled = !check || saving;
  // The mode is the page's rotation setting, not this card's: it moved out to
  // `RotationCard` because every producer reads it, and this form no longer
  // submits one. `check?.` is only the "check could not be read" case, where a
  // note about the mode has nothing to say, so it falls back to the default.
  const savedSelection: TargetSelection =
    check?.targetSelection ?? TARGET_SELECTION_DEFAULT;
  const hasOneOffTargets = oneOffTargets.length > 0;
  // The server refuses an empty subset; this only makes the refusal visible
  // immediately instead of after a round trip. Count the *rendered* ticks, not
  // the state array: a target removed or paused since mount stays in state but
  // has no checkbox to submit, so it must not keep the button alive.
  const tickedCount = oneOffTargets.filter((target) =>
    oneOffSelected.includes(target.id),
  ).length;
  const oneOffReady = !hasOneOffTargets || tickedCount > 0;

  return (
    <div className="grid gap-6">
      {!check ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Editing is unavailable</AlertTitle>
          <AlertDescription>
            The Grafana check could not be read, so interval, clicks and probe
            changes cannot be saved right now.
          </AlertDescription>
        </Alert>
      ) : null}

      <form action={saveAction} className="grid gap-5">
        <FieldGroup className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="email-control-frequency">Interval</FieldLabel>
            <input type="hidden" name="frequency" value={frequency} />
            <Select
              items={FREQUENCY_ITEMS}
              value={String(frequency)}
              onValueChange={(next) => {
                if (next) setFrequency(Number(next));
              }}
              disabled={disabled}
            >
              <SelectTrigger id="email-control-frequency" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {FREQUENCY_MINUTES.map((minutes) => (
                    <SelectItem key={minutes} value={String(minutes)}>
                      {FREQUENCY_ITEMS[String(minutes)]}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
            <FieldDescription>
              Grafana runs every selected probe once per interval.
            </FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="email-control-clicks">
              Clicks per run
            </FieldLabel>
            <Input
              id="email-control-clicks"
              name="clicks"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_CLICKS_PER_RUN}
              step={1}
              value={clicksText}
              onChange={(event) => setClicksText(event.target.value)}
              disabled={disabled}
              aria-invalid={!clicksValid}
              required
            />
            <FieldDescription>
              Whole number 1–{MAX_CLICKS_PER_RUN}. Each click draws a fresh
              profile, target and source.
            </FieldDescription>
            {clicksValid ? null : (
              <p className="text-destructive text-sm">
                Clicks per run must be a whole number from 1 to{" "}
                {MAX_CLICKS_PER_RUN}.
              </p>
            )}
          </Field>
        </FieldGroup>

        <VolumePreview
          probes={previewProbes}
          clicks={previewClicks}
          frequency={frequency}
        />

        <FieldGroup className="grid gap-2 sm:grid-cols-2">
          {options.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              No probes were returned by Grafana.
            </p>
          ) : (
            options.map((probe) => {
              const checked = selected.includes(probe.id);
              return (
                <Field key={probe.id} orientation="horizontal">
                  <Checkbox
                    id={`email-control-probe-${probe.id}`}
                    name="probe"
                    value={String(probe.id)}
                    checked={checked}
                    onCheckedChange={(next: boolean) => {
                      setSelected((previous) =>
                        next
                          ? [...previous.filter((id) => id !== probe.id), probe.id]
                          : previous.filter((id) => id !== probe.id),
                      );
                    }}
                    disabled={disabled}
                  />
                  <FieldLabel htmlFor={`email-control-probe-${probe.id}`}>
                    <span className="font-normal">{probe.name}</span>
                    <span className="text-muted-foreground font-mono text-xs">
                      #{probe.id}
                    </span>
                  </FieldLabel>
                </Field>
              );
            })
          )}
        </FieldGroup>

        <div>
          <SaveSubmitButton disabled={!check || !clicksValid} />
        </div>
      </form>

      <div className="grid gap-4 border-t pt-4">
        <form action={toggleAction} className="flex flex-wrap items-center gap-3">
          <LoadingButton
            type="submit"
            variant={check?.enabled ? "outline" : "default"}
            pending={toggling}
            pendingText={check?.enabled ? "Pausing…" : "Resuming…"}
            icon={check?.enabled ? <Pause /> : <Play />}
            disabled={!check}
          >
            {check?.enabled ? "Pause check" : "Resume check"}
          </LoadingButton>
          <span className="text-muted-foreground text-sm">
            A check that is paused stops running; its saved interval and probes
            stay as they are, and resuming uses them.
          </span>
        </form>

        <form action={clickAction} className="grid gap-3">
          {/* No picker when there is nothing enabled: the server already
              refuses with "Every target is paused…", and an empty fieldset
              would only restate that. */}
          {hasOneOffTargets ? (
            <FieldGroup className="grid gap-2 sm:grid-cols-2">
              <p className="text-muted-foreground text-sm sm:col-span-2">
                Targets for this click
              </p>
              {oneOffTargets.map((target) => {
                const id = `email-one-off-target-${target.id}`;
                const checked = oneOffSelected.includes(target.id);
                return (
                  <Field key={target.id} orientation="horizontal">
                    <Checkbox
                      id={id}
                      name="target"
                      value={target.id}
                      checked={checked}
                      onCheckedChange={(next: boolean) => {
                        setOneOffSelected((previous) =>
                          next
                            ? [
                                ...previous.filter(
                                  (value) => value !== target.id,
                                ),
                                target.id,
                              ]
                            : previous.filter((value) => value !== target.id),
                        );
                      }}
                      disabled={clicking}
                    />
                    <FieldLabel htmlFor={id}>
                      <span className="font-mono text-xs">
                        {targetHost(target.url)}
                      </span>
                    </FieldLabel>
                  </Field>
                );
              })}
              {/* Only when the check is readable: an unreadable check has no
                  mode to describe, and the card already says so. */}
              {check !== null && savedSelection === "rotate" ? (
                <p className="text-muted-foreground text-sm sm:col-span-2">
                  In Rotate mode the click goes to the least recently clicked of
                  the ticked targets.
                </p>
              ) : null}
            </FieldGroup>
          ) : null}

          {oneOffReady ? null : (
            <p className="text-destructive text-sm">
              Select at least one target for this click.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <LoadingButton
              type="submit"
              variant="outline"
              pending={clicking}
              pendingText="Running…"
              icon={<RefreshCw />}
              disabled={!oneOffReady}
              data-testid="email-one-off-click"
            >
              Run one click now
            </LoadingButton>
            <span className="text-muted-foreground text-sm">
              Runs from voni&apos;s server, not Grafana.
            </span>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * The 24-hour counts for the one scope the activity surface is narrowed to, in
 * one block: the scope's total, latency, status and device mix. The card body
 * no longer prints a second copy, so this is the only place a scope's total is
 * stated.
 */
function StatsBlock({ totals }: { totals: WindowTotals }) {
  return (
    <dl className="grid gap-4 sm:grid-cols-2">
      <StatusField label="24h total">{totals.total}</StatusField>
      <StatusField label="avg ms">
        {totals.avgMs === null ? "—" : totals.avgMs}
      </StatusField>
      <div className="sm:col-span-2">
        <dt className="text-muted-foreground font-mono text-xs">by status</dt>
        <dd className="mt-1 flex flex-wrap gap-2">
          {totals.byStatus.length === 0 ? (
            <span className="text-muted-foreground text-sm">
              No clicks in the window.
            </span>
          ) : (
            totals.byStatus.map((row) => (
              <Badge
                key={row.status === null ? "none" : row.status}
                variant={statusBadgeVariant(row.status)}
              >
                {row.status === null ? "no status" : `HTTP ${row.status}`} ·{" "}
                {row.count}
              </Badge>
            ))
          )}
        </dd>
      </div>
      {totals.byDevice.length === 0 ? null : (
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground font-mono text-xs">
            by device
          </dt>
          <dd className="mt-1 flex flex-wrap gap-2">
            {totals.byDevice.map((row) => (
              <Badge key={row.device ?? "unknown"} variant="outline">
                {row.device ?? "no device"} · {row.count}
              </Badge>
            ))}
          </dd>
        </div>
      )}
    </dl>
  );
}

/**
 * One cell of the activity table, chosen by the column the scope can fill.
 *
 * `status` never renders an empty pill: a row without a status says "not
 * recorded", and the column itself only exists where the scope recorded one.
 * `exit` is the shared attribution, so a Grafana row explains "No proxy" in the
 * repo's own words rather than showing a separator with nothing around it.
 */
function clickCell(
  id: ClickTableColumnId,
  click: ClickRow,
): React.ReactNode {
  switch (id) {
    case "time":
      return formatWhen(click.ranAt);
    case "target":
      return hostOf(click.target);
    case "source":
      return click.source ?? "—";
    case "exit":
      return describeClickExit(click);
    case "device":
      return click.device ?? "—";
    case "browser":
      return click.browser ?? "—";
    case "userAgent":
      return click.userAgent ?? "—";
    case "status":
      return click.status === null ? (
        <span className="text-muted-foreground">not recorded</span>
      ) : (
        <Badge variant={statusBadgeVariant(click.status)}>{click.status}</Badge>
      );
    case "ms":
      return click.ms ?? "—";
    case "finalHost":
      return hostOf(click.finalUrl);
  }
}

/** Columns whose content must not wrap: an address or a host is one token. */
const NO_WRAP_COLUMNS = new Set<ClickTableColumnId>([
  "time",
  "target",
  "exit",
  "status",
  "ms",
  "finalHost",
]);

/**
 * The shared click history, as its own surface rather than a footer inside the
 * Grafana card: every source on the page writes through the same intake, so the
 * table belongs to the console, not to one producer's card.
 *
 * The chips are links, not client state. The page resolves `?source=` inside its
 * request-time data boundary and hands the already-built links down, so a
 * copied URL opens the same narrowed table and a reload cannot reset it. The
 * same is true of `?page=`: the page reads one page of rows and hands the two
 * neighbouring links down, so older clicks are reachable and a copied URL opens
 * the page the reader was on.
 *
 * The table renders ONE scope at a time and asks `clickTableColumns` which
 * columns that scope can fill; a fixed ten-column table was structurally unable
 * to be full, because Grafana records no exit and some GitHub rows record no
 * status.
 *
 * The card folds like every other `/email` card and remembers the choice under
 * its own `data-testid`. Its header keeps the two facts an operator must not
 * have to open a card to see — how many clicks landed and the worst health among
 * them — so a collapsed card never hides volume or a failure.
 */
export function ClickSurface({
  totals,
  failures,
  clicks,
  sources,
  page,
  olderHref,
  newerHref,
}: {
  /** The selected scope's 24-hour numbers, from `ConsoleState`. */
  totals: WindowTotals;
  /** Failure reasons already grouped for this scope, from `ConsoleState`. */
  failures: FailureView[];
  /** One server-side page of rows for this scope, from `ConsoleState`. */
  clicks: ClickRow[];
  sources: ClickSourceChipView[];
  /** The 1-based page these rows are. */
  page: number;
  /** The next older page, or null when this is the last one. */
  olderHref: string | null;
  /** The newer page, or null on page one. */
  newerHref: string | null;
}) {
  const active = sources.find((chip) => chip.active) ?? null;
  // "All" is the absence of a producer, not a label worth repeating in prose.
  const narrowed = active !== null && active.producer !== null;
  const scopeLabel = narrowed ? active.label : "every source";
  const health = worstHealth(totals.byStatus);
  const columns = clickTableColumns(narrowed ? active.producer : null, {
    rows: clicks,
    byStatus: totals.byStatus,
  });
  const { open, onOpenChange } = useCardDisclosure("email-control-analytics");

  return (
    <Card data-testid="email-control-analytics">
      <Collapsible
        open={open}
        onOpenChange={onOpenChange}
        className="group/card grid gap-(--card-spacing)"
      >
        <CardHeader>
          <CollapsibleCardTitle
            icon={<Globe className="size-4" />}
            testId="email-clicks-trigger"
          >
            Clicks
          </CollapsibleCardTitle>
          <CardDescription>
            {narrowed
              ? `The last 24 hours of clicks from ${active.label}.`
              : "Every affiliate click recorded in the last 24 hours, from every source on this page."}
          </CardDescription>
          {/* Volume and worst health stay in the header: collapsing the card
              may hide the table and the chips, never how many clicks landed or
              whether they failed. */}
          <CardAction>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" data-testid="email-clicks-total">
                {totals.total} clicks
              </Badge>
              <Badge variant={health.variant} data-testid="email-clicks-health">
                {health.label}
              </Badge>
            </div>
          </CardAction>
        </CardHeader>

        <CollapsibleContent>
          <CardContent className="grid gap-5">
            <nav
              aria-label="Filter clicks by source"
              className="flex flex-wrap items-center gap-2"
              data-testid="email-clicks-sources"
            >
              {sources.map((chip) => (
                <Badge
                  key={chip.value}
                  variant={chip.active ? "default" : "outline"}
                  render={<Link href={chip.href} />}
                  aria-current={chip.active ? "page" : undefined}
                  data-testid={`email-clicks-source-${chip.value}`}
                >
                  {chip.label}
                </Badge>
              ))}
            </nav>

            <StatsBlock totals={totals} />

            {/* Failure reasons once, grouped, for the scope on screen: the
                derivation merged and capped them, so this is one list and not
                the same failure restated per card. */}
            {clicks.length === 0 && failures.length === 0 ? null : (
              <section
                aria-label="Failures in this scope"
                className="grid gap-2"
                data-testid="email-clicks-failures"
              >
                <h4 className="text-muted-foreground font-mono text-xs">
                  Failures · last {totals.hours} hours
                </h4>
                {failures.length === 0 ? (
                  <p className="text-muted-foreground text-sm">
                    No failure reason was recorded for {scopeLabel}.
                  </p>
                ) : (
                  <ul className="grid gap-1 text-sm">
                    {failures.map((failure) => (
                      <li
                        key={failure.reason}
                        className="flex items-baseline justify-between gap-3"
                      >
                        <span>{failureWords(failure.reason)}</span>
                        <span className="text-muted-foreground font-mono text-xs tabular-nums">
                          × {failure.count}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            {clicks.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                {page > 1
                  ? "No clicks on this page. Use Newer to go back."
                  : narrowed
                    ? `No clicks from ${active.label} in the last 24 hours.`
                    : "No clicks recorded yet. Run one click or wait for the Grafana check."}
              </p>
            ) : (
              <div className="grid gap-2">
                {/* At 390 px the table keeps its width and the scroller moves
                    it; the hint says so instead of leaving the reader with a
                    clipped-looking card. */}
                <p
                  className="text-muted-foreground text-xs sm:hidden"
                  data-testid="email-clicks-scroll-hint"
                >
                  Scroll the table sideways to see every column.
                </p>
                <div
                  role="group"
                  aria-label="Click history table, scrollable"
                  tabIndex={0}
                  className="overflow-x-auto rounded-lg border focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="email-clicks-scroll"
                >
                  <table className="w-full min-w-max text-sm">
                    <thead>
                      <tr className="text-muted-foreground border-b text-left">
                        {columns.map((column) => (
                          <th
                            key={column.id}
                            className="px-3 py-2 font-medium last:pr-3"
                          >
                            {column.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {clicks.map((click) => (
                        <tr key={click.id} className="border-b last:border-0">
                          {columns.map((column) => (
                            <td
                              key={column.id}
                              className={
                                NO_WRAP_COLUMNS.has(column.id)
                                  ? "px-3 py-2 font-mono text-xs whitespace-nowrap"
                                  : "px-3 py-2 font-mono text-xs"
                              }
                              title={
                                column.id === "userAgent"
                                  ? (click.userAgent ?? undefined)
                                  : undefined
                              }
                            >
                              {column.id === "userAgent" ? (
                                <span className="block max-w-56 truncate">
                                  {clickCell(column.id, click)}
                                </span>
                              ) : (
                                clickCell(column.id, click)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <nav
              aria-label="Click history pages"
              className="flex flex-wrap items-center justify-between gap-3 border-t pt-3"
              data-testid="email-clicks-pages"
            >
              <span className="text-muted-foreground font-mono text-xs">
                Page {page}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={newerHref === null}
                  render={
                    newerHref === null ? undefined : <Link href={newerHref} />
                  }
                  data-testid="email-clicks-newer"
                >
                  Newer
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={olderHref === null}
                  render={
                    olderHref === null ? undefined : <Link href={olderHref} />
                  }
                  data-testid="email-clicks-older"
                >
                  Older
                </Button>
              </div>
            </nav>
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}

/**
 * The controls. There is no locked state here: the page gate is the only
 * authorization, and this card is only rendered once it has been proven.
 */
function ControlsSection({
  check,
  probes,
  oneOffTargets,
}: {
  check: CheckView | null;
  probes: ProbeView[];
  oneOffTargets: OneOffTargetView[];
}) {
  return (
    <section className="grid gap-4 border-t pt-5">
      <div className="grid gap-1">
        <h4 className="flex items-center gap-2 font-medium">
          <Unlock className="size-4" aria-hidden />
          Controls
        </h4>
        <p className="text-muted-foreground text-sm">
          Changes apply to the Grafana check on the next run.
        </p>
      </div>
      <ControlsForm
        check={check}
        probes={probes}
        oneOffTargets={oneOffTargets}
      />
    </section>
  );
}

/**
 * The worst thing in the 24-hour status buckets, as one header fact. A source
 * whose clicks are all failing must say so while its body is folded away, so
 * this reads failures first: no response at all outranks any HTTP code.
 */
function worstHealth(byStatus: StatsView["byStatus"]): SourceCardSummary["health"] {
  if (byStatus.length === 0) {
    return { label: "No clicks yet", variant: "outline" };
  }
  const failing = byStatus.filter(
    (row) => row.status === null || row.status >= 400,
  );
  if (failing.length === 0) {
    return { label: "Healthy", variant: "secondary" };
  }
  const noResponse = failing.find((row) => row.status === null);
  if (noResponse) {
    return { label: `No response ×${noResponse.count}`, variant: "destructive" };
  }
  const worst = failing.reduce((max, row) =>
    (row.status ?? 0) > (max.status ?? 0) ? row : max,
  );
  return { label: `HTTP ${worst.status} ×${worst.count}`, variant: "destructive" };
}

export function AffiliateControlPanel({
  check,
  probes,
  oneOffTargets,
  stats,
  clicksPerDay: perDay,
  checkError = null,
}: AffiliateControlPanelProps) {
  return (
    <div data-testid="affiliate-control-panel">
      <SourceCard
        testId="email-control-source-grafana"
        name="Grafana"
        icon={<Activity className="size-4" />}
        description="Synthetic Monitoring runs the click script over HTTP from its US probes. Its interval, probes and enabled state live in Grafana."
        summary={{
          status:
            check === null
              ? { label: "Unavailable", variant: "destructive" }
              : check.enabled
                ? { label: "Live", variant: "default" }
                : { label: "Paused", variant: "outline" },
          volume: {
            value: perDay === null ? "—" : formatCount(perDay),
            label: "clicks/day",
          },
          health: worstHealth(stats.byStatus),
        }}
      >
        <StatusSection check={check} checkError={checkError} />
        <ControlsSection
          check={check}
          probes={probes}
          oneOffTargets={oneOffTargets}
        />
      </SourceCard>
    </div>
  );
}
