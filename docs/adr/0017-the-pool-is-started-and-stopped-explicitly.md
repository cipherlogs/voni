# The pool is started and stopped explicitly

**Status: accepted. Decided 2026-12-01.**

The `/email` page showed a pool of Tuxler exits and gave the operator no way to
operate it. Starting an exit meant dispatching a *click* run, so proving an exit
worked first sent affiliate clicks to a live target. Stopping had no control at
all: the only cancel path sat inside **Restart**, which cancelled a run and then
immediately dispatched a replacement. Even a bare cancel would not have held,
because the scheduler treats "no recent clicks plus a few minutes since the last
dispatch" as due, so a stop bought at most ten minutes before a fresh run
appeared. And the console had no notion of stopped: after a successful cancel it
went on saying **Live** until the click heartbeat aged out, then **Stale** —
indistinguishable from a runner that had crashed.

This record fixes how the pool is operated: **Start dispatches a pool-only run
per operating system; Stop cancels those runs and writes a per-system hold. A
held system is never dispatched until Start — or an explicit dispatch of that
system — clears it. A stopped pool stays stopped.**

## The decisions this record fixes

- **Start dispatches a pool-only run, one per operating system.** The run
  acquires exits, holds them for the chosen number of minutes and posts a health
  report every minute. It runs no Playwright step and clicks nothing, so an
  operator can prove an exit answers without spending a click on a live target.
  The run name encodes the operating system, because the cancellation path
  discovers runs by name. One dispatch per system, not one for the pool: the
  three runners are independent, and one dead runner must not hide the other
  two.
- **Stop cancels the runs and writes the hold, in that order, in one request.**
  The three cancellations are issued concurrently with a shorter poll ceiling
  than the sixty seconds the click path allows, so a Stop fits inside one Worker
  request. "Nothing was running" is a success, as it already is for the click
  path. A run that has not confirmed cancellation within the ceiling is reported
  as **cancelling** — a success with a named warning, not a failure. The hold is
  written regardless, which is what makes the warning honest: the runner may
  still be shutting down, but nothing will dispatch it again.
- **The hold is a property of the source row.** `email_sources.stopped_oses` is
  an additive text array column with a non-null default of the empty array. The
  empty default *is* the backfill: nothing is stopped today, so rows written
  before the column existed keep their meaning without an update statement. The
  hold belongs to the source because it must outlive the run it was written
  against: a run ends, and the operator's decision to stop does not.
- **`enabled` keeps its meaning, and it is not a hold.** `enabled` turns the
  whole source off: a disabled source is not scheduled at all. `stopped_oses`
  means "this operating system was explicitly stopped, and nothing may dispatch
  it until Start clears it". A held system is still an enabled source; it is
  simply not due. Collapsing the two would lose the ability to say which one the
  operator did.
- **The scheduler gains exactly one rule.** `decideDue` already decides from the
  clock, the config and the newest click per system. It gains one skip: a system
  in `stopped_oses` is never due. The hold is cleared by Start, by an explicit
  dispatch of that system, and by nothing else. No timer, no health check and no
  scheduler tick may clear it.

## Why the hold is not a separate table

A `pool_stops(producer, os, stopped_at)` table was the obvious alternative, and
it is rejected. The due decision runs on every ticker tick against every
operating system, so a stop table adds a join to the hot scheduling path to
answer a question the source row already answers. It buys history — when a
system was stopped and when it started again — and nothing in this spec needs
that history: the console asks "is this system held now", and Stop already
reports its own outcome within the request. A record that adds a join to the
path it constrains, for a behaviour nobody asked for, is the kind of cost that
outlives its reason. If stop history becomes a real requirement, a new record can
add it with the requirement attached.

## Consequences

- **A stopped pool stays stopped across scheduler ticks.** The ten-minute
  resurrection is gone: a cancel followed by a hold cannot be undone by the
  ticker, only by Start. Two consecutive ticks after a Stop dispatch nothing.
- **A stop is a visible state, not an absence of clicks.** The console renders a
  held system as **Stopped** from `stopped_oses`, which reads differently from
  **Stale** and from **Live**. A stop and a crash no longer look the same.
- **Start is one action and clears every hold.** It clears the hold for all
  three systems, dispatches a pool-only run per system and records the dispatch.
  It reports which systems it dispatched, so a partial start is visible rather
  than assumed complete.
- **Start and Stop are bounded HTTP calls, not durable jobs.** This follows
  ADR-0015's rejection of a durable dispatch row: the job system is session- and
  creator-scoped while `/email` authorises with a control cookie, and both
  actions are one bounded call each. The durable part is the runner, and its
  durability is GitHub's. Stop's shorter ceiling exists so the whole action
  still fits inside a single request.
- **The pool-only workflow is new; the pre-click gate is not reused.** The
  existing gate's readiness rule is `min(3, live-exit limit)`, which is a rule
  about whether a *click* may proceed. A pool-only run has no click to gate, so
  it reports health every minute and the console judges freshness from those
  reports. Reusing the gate would make a display decision depend on a click
  path's threshold.
- **The hold survives everything the Worker does not own.** It is a row, so it
  survives a Worker restart, a deploy and a cold start. It does not survive a
  person editing the row, which is the intended escape hatch.
- **A stop overwritten by a start leaves no history.** Stop writes the set of
  held systems; Start empties it. Nothing records that the pool was stopped at
  18:04 and started at 18:31. This is accepted for the same reason the separate
  table is rejected: nothing in this spec reads that history.

## Considered options

- **A `pool_stops` table keyed by producer and operating system.** Rejected: it
  adds a join to the hot scheduling path for a history this spec does not read.
- **A single `stopped` boolean on the source row.** Rejected: it cannot name
  which operating systems are held, and a pool of three independent runners
  needs a per-system answer. A boolean would also force either stopping the
  whole source — which is what `enabled` already means — or storing a truncated
  truth.
- **Keep cancellation in the Restart path and call it Stop.** Rejected: Restart
  cancels a run and dispatches a replacement, which is the opposite of stopping.
  The cancel logic is generalised instead, so the caller supplies the operation
  and the sentence a Stop returns does not claim no replacement was dispatched.
- **A durable job row per Start or Stop.** Rejected, per ADR-0015: the job
  system's scoping does not fit a page authorised by a control cookie, and each
  action is one bounded call.
- **Hold the pool with a runner-side flag or a repo variable.** Rejected: the
  console could not read it, so it could neither show a stopped pool nor explain
  why Start did nothing. The hold has to live where the scheduler reads.
- **Reuse the pre-click gate as the pool-only readiness check.** Rejected: the
  gate's rule belongs to the click path, and a pool-only start has no click to
  gate.
