# The pool is one Tuxler session per live exit; a good release costs no change

**Status: accepted. Decided 2026-12-01.**

The pool held exactly one live exit, and the console asked for five. The gap was
not a missing control: it was a measured limit. A second
`CHANGE_IP_COUNTRY_CITY` inside one Tuxler session tears down the previous
tunnel port, so a single session can carry one exit. The pool encoded that as
`POOL_LIVE_EXITS = 1` and capped its target, maximum and refill threshold with
it — the operator's five was answered as one, and the page had to admit the
difference.

This record supersedes the earlier one-session law, which read that ceiling as a
**cap on the pool**. It is not: it is a cap on a **session**, and the pool's size
comes from how many sessions it runs. The measurement behind the reversal is
committed in [`../agents/five-exit-probe.md`](../agents/five-exit-probe.md), with
its raw output in
[`../agents/five-exit-probe-raw.md`](../agents/five-exit-probe-raw.md).

This record fixes the shape the rewrite keeps: **one Tuxler session owns exactly
one live exit; five exits are five sessions. A released-good exit returns to
ready with no change spent, and only a session that must re-`CHANGE_IP` retires
an exit and spends a change.**

## The decisions this record fixes

- **One session, one live exit — unchanged.** The law the pool already
  implemented is kept whole. `POOL_LIVE_EXITS = 1` remains the per-session
  ceiling, and nothing in this record relaxes it. What changes is the reading:
  a pool that wants five exits runs five sessions, each holding one.
- **The pool's size is a session count.** The target, maximum and refill
  threshold the operator configures are bounded by the number of sessions the
  pool is allowed, not by the per-session ceiling. Asking for five exits opens
  five sessions; the effective limit reported to the console is the session
  count. This is why the pool can hold five without a single session ever
  promising a second exit.
- **A good release is free.** A lease spends nothing, and a release that gives
  back an exit that still answers returns it to the ready set with no change
  spent. The earlier shape retired every released exit, because with one exit per
  session there was nothing else to serve the next lease. With several sessions
  there is: retiring a healthy exit would spend a change to learn what the pool
  already knows. A change is spent only by a session that must re-`CHANGE_IP` —
  a dead exit, a silent session, or an operator rotation — and that session
  retires the exit it replaces.
- **A parent/link exit is never leased and never released.** A child session is
  dialled *through* a ready exit of its parent, and that exit is the child's
  control path. Leasing it to a click, or releasing it back into the ready set,
  tears down the tunnel the child is running over — the child dies while both
  reports still call it ready. Parent exits are structure, not supply: the
  picker may open a child over them, and trimming never drops the last link of a
  live bucket.
- **Five means five sessions, not five ports on one session.** The distinction is
  the whole record. Five ports on one session is the shape that produced dead
  ports behind a green gate; five sessions is the shape the probe measured.

## Evidence: the probe

The probe drove both plausible structures the way the production pool drives
them — the same `startSession`, the same `openUsExit`, the same
`exitTunnelDialer` a child bucket is given:

| structure | shape | changes spent |
|---|---|---|
| **siblings** | one root login and its exit; four further sessions log in through that exit and acquire their own exit over the same parent dialer | 5 |
| **independent** | five separate logins from one machine, one exit each | 5 |

Each structure held five exits and proved every one the only way an exit can be
proven: an HTTPS request through its **own loopback SOCKS port**, with the
address `api.ipify.org` saw compared to the exit's own address. The check ran
twice — at build, and again after a 60-second hold — because an exit that dies
inside a minute is not a live exit.

| structure | held | answered at build | answered at 60 s | answered at both |
|---|---|---|---|---|
| siblings | 5 | 5 | 5 | **5** |
| independent | 5 | 5 | 5 | **5** |

No `ECONNRESET`, no silent port, no refusal, and exactly one change per exit in
both structures. The verdict was **GO**, and it keeps the measured law rather
than arguing with it: one session still owns exactly one live exit, so five
exits are five sessions. The pool keeps the **siblings** shape because it is the
shape the pool already implements and the shape the depth budget was built for;
**independent** is proven as a fallback, not built, because it holds five
control sessions on one address for no extra benefit. Full detail, the
reproducing command and the per-exit table are in
[`../agents/five-exit-probe.md`](../agents/five-exit-probe.md) and its raw
output.

## Consequences

- **The configured caps follow the session count.** The pool's target, maximum
  and refill threshold are bounded by how many sessions it may run, so a
  requested five is held as five rather than silently collapsed to one. The
  effective limit is still reported, because a capped setting must be visible.
- **Both health reports carry the session count as the live-exit limit.** The
  runner report and the pool snapshot stop inferring the limit from
  `POOL_LIVE_EXITS` and publish the session count instead, so the console reads
  one number that matches what the pool actually holds.
- **The pre-click gate's required-ready count follows the requested target.** The
  fixed `min(3, limit)` rule gave way to the target: a five-exit pool must have
  five ready exits before a click proceeds, and the gate's wait grows to cover
  five handshakes so a healthy pool is not failed for being slow.
- **A warm pool makes clicks cheaper, not just faster.** Because a good release
  is free, exits acquired for one click serve the next one without spending
  another change. The change budget is spent on acquisition and on failures, not
  on routine rotation.
- **The click path is untouched until the flag is raised.** The lifecycle is
  gated on a flag that defaults to one session, so at its default the pool
  behaves exactly as measured before this record and the click path cannot
  regress while the structure is proven.
- **Concurrent clicking becomes possible later, not now.** Independent sessions
  are independent data channels, so throughput is no longer structurally
  impossible. Neither the click script nor its scheduling changes here.

## Considered options

- **Raise `POOL_LIVE_EXITS` to five.** Rejected: the measurement says the second
  change inside a session kills the first exit's port. Five ports on one session
  is five ready entries whose four older ports are `ECONNRESET` on arrival — a
  green gate over failing clicks.
- **Keep retiring every released exit.** Rejected: it spends a change to replace
  an exit that still answers, which is the cost this record exists to remove. It
  was only necessary while one session held the pool's whole supply.
- **Lease the parent exit like any other.** Rejected: the child session tunnels
  through it, so a lease or a release of that exit kills a child that both health
  reports still call ready.
- **Five independent logins as the pool's shape.** Rejected as the built shape,
  not as a structure: it is proven, but it holds five control sessions on one
  address for no benefit over siblings. It stays a documented fallback.
