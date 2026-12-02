"use client";

import { useActionState } from "react";
import {
  Link2,
  Pause,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { LoadingButton } from "@/components/loading-button";
import { Badge } from "@/components/ui/badge";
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
import { useCardDisclosure } from "@/components/card-disclosure";
import { CollapsibleCardTitle } from "@/components/collapsible-card-title";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { PauseAllState, PauseOutcome } from "@/app/email/actions";
import {
  useActionToast,
  useIntentActionState,
} from "@/components/action-feedback";
import type { ConsoleVolume } from "@/lib/email/console-state";
import { ONE_OFF_CLICK_FORM_ID } from "@/lib/email/one-off-form";
import type { TargetState, TargetView } from "@/lib/email/target-state";
import { targetHost } from "@/lib/email/target-url";

/**
 * The `/email` targets card: the one shared list every source on the console
 * draws from, rendered above the source cards so the order on the page matches
 * the dependency — a target is not owned by the Grafana check or by Burst.
 *
 * It is also the one place a one-off click's targets are chosen: each enabled
 * row carries the checkbox, associated by id with the form in the Grafana card
 * (`ONE_OFF_CLICK_FORM_ID`). The list used to be rendered twice — here and as a
 * second checkbox fieldset inside the Grafana controls — so the operator picked
 * targets twice and two lists could disagree.
 *
 * The actions arrive as props instead of imports so the page stays the one
 * place that knows which server functions exist — the same split as
 * `BurstCard`'s `action` prop. Form fields are the actions' contract:
 * `url` to add, `id` + `enabled` to pause or resume, `id` to remove, and
 * `target` (the row id) for the one-off click.
 *
 * Locked is presentation only. Every action re-checks the control cookie in
 * its own body, so a request that skips this card is still refused.
 */

export type TargetsCardProps = {
  targets: TargetView[];
  /** The one active count the console derived; the header never recounts it. */
  activeCount: number;
  /** The one derived volume figure and the sentence that names it. */
  volume: ConsoleVolume;
  addTarget: (previous: TargetState, formData: FormData) => Promise<TargetState>;
  toggleTarget: (
    previous: TargetState,
    formData: FormData,
  ) => Promise<TargetState>;
  removeTarget: (
    previous: TargetState,
    formData: FormData,
  ) => Promise<TargetState>;
  pauseAll: (
    previous: PauseAllState,
    formData: FormData,
  ) => Promise<PauseAllState>;
};

const TARGET_ERROR_TITLE = "Could not update targets";

const INITIAL: TargetState = { ok: false };
const INITIAL_PAUSE: PauseAllState = { ok: false };

/** Pause all's per-source sentences, so a failure is words, not a spinner. */
function grafanaLine(outcome: PauseOutcome): string {
  if (!outcome.ok) return `Grafana: could not be paused. ${outcome.error}`;
  return outcome.changed
    ? "Grafana: check paused."
    : "Grafana: check was already paused.";
}

function githubLine(outcome: PauseOutcome): string {
  if (!outcome.ok) return `GitHub: could not be disabled. ${outcome.error}`;
  return outcome.changed
    ? "GitHub: source disabled."
    : "GitHub: source was already disabled.";
}

/** The list's own outcome, so pausing sources cannot hide a target refusal. */
function targetsLine(outcome: PauseOutcome): string {
  if (!outcome.ok) return `Targets: could not be paused. ${outcome.error}`;
  return outcome.changed
    ? "Targets: all targets paused."
    : "Targets: all targets were already paused.";
}

function AddTargetForm({
  addTarget,
}: {
  addTarget: TargetsCardProps["addTarget"];
}) {
  const [state, action, pending] = useActionState(addTarget, INITIAL);
  useActionToast(state, TARGET_ERROR_TITLE, { successTitle: "Target added" });

  return (
    <form action={action} className="grid gap-3">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="email-target-url">Add a target</FieldLabel>
          <Input
            id="email-target-url"
            name="url"
            type="url"
            inputMode="url"
            placeholder="https://www.glizzitrium.com/BCMPW39K/XXXX/?creative_id=123"
            autoComplete="off"
            spellCheck={false}
            disabled={pending}
            required
          />
          <FieldDescription>
            The full click URL, path and query included. An active check picks
            it up on its next run.
          </FieldDescription>
        </Field>
      </FieldGroup>

      <div>
        <LoadingButton
          type="submit"
          pending={pending}
          pendingText="Adding…"
          icon={<Plus />}
          data-testid="email-target-add"
        >
          Add target
        </LoadingButton>
      </div>
    </form>
  );
}

/**
 * One row, and the reason the two hooks live here rather than in the card:
 * each form's pending state then belongs to that row and that action, so
 * pausing one target cannot blank every other row's buttons.
 *
 * The row's one-off checkbox is the only place a click's targets are ticked.
 * It posts to the form in the Grafana card by id, because the button that runs
 * the click lives beside the check it proves. A paused row has no tick at all:
 * the action refuses a paused id, and an unticked box would look like a bug.
 */
function TargetRow({
  target,
  toggleTarget,
  removeTarget,
}: {
  target: TargetView;
  toggleTarget: TargetsCardProps["toggleTarget"];
  removeTarget: TargetsCardProps["removeTarget"];
}) {
  const [toggleState, toggleAction, toggling, pauseIntent] =
    useIntentActionState(
      toggleTarget,
      INITIAL,
      (formData) => formData.get("enabled") === "false",
    );
  const [removeState, removeAction, removing] = useActionState(
    removeTarget,
    INITIAL,
  );

  // The submitted value, not the revalidated prop: after the write the row
  // says the new state, which would title a pause "Target resumed".
  useActionToast(toggleState, TARGET_ERROR_TITLE, {
    successTitle: pauseIntent ? "Target paused" : "Target resumed",
  });
  useActionToast(removeState, TARGET_ERROR_TITLE, {
    successTitle: "Target removed",
  });

  const oneOffId = `email-target-one-off-${target.id}`;

  return (
    <li
      className="grid gap-3 rounded-lg border px-3 py-3"
      data-testid={`email-target-${target.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-1">
          <span
            className="block max-w-md truncate font-mono text-xs"
            title={target.url}
          >
            {target.url}
          </span>
          <span className="text-muted-foreground font-mono text-xs">
            {targetHost(target.url)}
          </span>
        </div>
        <Badge variant={target.enabled ? "secondary" : "outline"}>
          {target.enabled ? "Active" : "Paused"}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {target.enabled ? (
          <Field orientation="horizontal">
            <Checkbox
              id={oneOffId}
              form={ONE_OFF_CLICK_FORM_ID}
              name="target"
              value={target.id}
              defaultChecked
              data-testid={oneOffId}
            />
            <FieldLabel htmlFor={oneOffId} className="text-muted-foreground text-xs">
              One click
            </FieldLabel>
          </Field>
        ) : null}

        <form action={toggleAction}>
          <input type="hidden" name="id" value={target.id} />
          <input
            type="hidden"
            name="enabled"
            value={target.enabled ? "false" : "true"}
          />
          <LoadingButton
            type="submit"
            size="sm"
            variant="outline"
            pending={toggling}
            pendingText={target.enabled ? "Pausing…" : "Resuming…"}
            icon={target.enabled ? <Pause /> : <Play />}
            data-testid={`email-target-toggle-${target.id}`}
          >
            {target.enabled ? "Pause" : "Resume"}
          </LoadingButton>
        </form>

        {/* No confirm: one operator, and re-adding the URL undoes it. */}
        <form action={removeAction}>
          <input type="hidden" name="id" value={target.id} />
          <LoadingButton
            type="submit"
            size="sm"
            variant="ghost"
            className="text-destructive"
            pending={removing}
            pendingText="Removing…"
            icon={<Trash2 />}
            data-testid={`email-target-remove-${target.id}`}
          >
            Remove
          </LoadingButton>
        </form>
      </div>
    </li>
  );
}

/**
 * The aggregate line and Pause all: the header fact the console exists to show,
 * and the one act that stops everything sending clicks.
 *
 * Pending state is per part by copy, not by number: one request still names
 * each part it is acting on ("Pausing Grafana…", "Disabling GitHub…", "Pausing
 * every target…"), so a slow Grafana never looks like a button that did
 * nothing.
 */
function PauseAllControl({
  volume,
  pauseAll,
}: {
  volume: ConsoleVolume;
  pauseAll: TargetsCardProps["pauseAll"];
}) {
  const [state, pauseAction, pausingAll] = useActionState(
    pauseAll,
    INITIAL_PAUSE,
  );

  // Every part answers in the one toast, each on its own sentence: the act is
  // a single request, but a Grafana failure must not hide GitHub's outcome or
  // the target list's.
  const details = [
    state.grafana ? grafanaLine(state.grafana) : null,
    state.github ? githubLine(state.github) : null,
    state.targets ? targetsLine(state.targets) : null,
  ].filter((line): line is string => line !== null);

  useActionToast(state, "Could not pause everything", {
    successTitle: "Paused all targets and sources",
    description:
      details.length > 0 ? (
        <>
          {state.message}{" "}
          <span className="mt-1 block">{details.join(" ")}</span>
        </>
      ) : (
        state.message
      ),
  });

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        {/* One sentence from the one derivation: it names the figure and every
            source that made it, and says so when a source could not be read.
            Assembling this line here is how a disabled source became a zero and
            an unreadable check became "0 from Grafana". */}
        <p className="text-sm" data-testid="email-targets-volume">
          {volume.basis}
        </p>

        <div className="grid justify-items-end gap-1">
          <form action={pauseAction}>
            <LoadingButton
              type="submit"
              size="sm"
              variant="outline"
              pending={pausingAll}
              pendingText="Pausing all…"
              icon={<Pause />}
              data-testid="email-targets-pause-all"
            >
              Pause all
            </LoadingButton>
          </form>
        </div>
      </div>

      <p className="text-muted-foreground text-xs">
        Pause all pauses the enabled targets and every continuous source in one
        act: the Grafana check, the GitHub source and every target in the list
        below. A queued GitHub segment keeps running to the end of its window.
      </p>

      {pausingAll ? (
        <ul
          className="text-muted-foreground grid gap-1 text-sm"
          aria-live="polite"
          data-testid="email-targets-pause-pending"
        >
          <li>Pausing Grafana…</li>
          <li>Disabling GitHub…</li>
          <li>Pausing every target…</li>
        </ul>
      ) : null}

    </div>
  );
}

export function TargetsCard({
  targets,
  activeCount,
  volume,
  addTarget,
  toggleTarget,
  removeTarget,
  pauseAll,
}: TargetsCardProps) {
  const { open, onOpenChange } = useCardDisclosure("email-targets-card");

  return (
    <Card data-testid="email-targets-card">
      <Collapsible
        open={open}
        onOpenChange={onOpenChange}
        className="group/card grid gap-(--card-spacing)"
      >
        <CardHeader>
          <CollapsibleCardTitle
            icon={<Link2 className="size-4" />}
            testId="email-targets-trigger"
            level={3}
          >
            Targets
          </CollapsibleCardTitle>
          <CardDescription>
            The click URLs every source on this page draws from. Paused targets
            stay in the list but receive no clicks.
          </CardDescription>
          <CardAction>
            <Badge variant="outline">
              {activeCount} of {targets.length} active
            </Badge>
          </CardAction>
          {/* The aggregate sits in the header, not the body: a source's number
              and the sum are the two facts a collapsed card may never hide. */}
          <div className="col-span-full w-full">
            <PauseAllControl volume={volume} pauseAll={pauseAll} />
          </div>
        </CardHeader>

        {/* Kept mounted while folded: these rows are the one-off form's fields,
            and that form's button lives in the Grafana card. Unmounting the
            list would silently empty the selection the button submits, so the
            primary flow (open Grafana, run one click) would refuse for a
            reason nothing on screen shows. Hidden controls still submit. */}
        <CollapsibleContent keepMounted>
          <CardContent className="grid gap-5">
            {targets.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                No targets in the list. Add the first one below. With no active
                target the check has nothing to click, so it is paused.
              </p>
            ) : (
              <div className="grid gap-3">
                <p className="text-muted-foreground text-sm">
                  Tick <span className="text-foreground">One click</span> on a
                  row to include it in <span className="text-foreground">Run one
                  click now</span>, in the Grafana card below. Every active
                  target starts ticked.
                </p>
                <ul className="grid gap-3">
                  {targets.map((target) => (
                    <TargetRow
                      key={target.id}
                      target={target}
                      toggleTarget={toggleTarget}
                      removeTarget={removeTarget}
                    />
                  ))}
                </ul>
              </div>
            )}

            <AddTargetForm addTarget={addTarget} />
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
