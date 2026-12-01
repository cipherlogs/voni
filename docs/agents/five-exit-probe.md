# Five answering exits: the measurement gate

This is the evidence ADR-0016 cites. It answers one question before any pool
rewrite: **which structure yields five exits that each answer a real request?**

The raw output is committed beside this file as
[`five-exit-probe-raw.md`](./five-exit-probe-raw.md). The probe that produced it
is `voni/scripts/tuxler-parallel-probe.mts`.

## What was tried

Both structures were driven exactly as the production pool drives them — the
same `startSession`, the same `openUsExit`, the same `exitTunnelDialer` a child
bucket is given.

| structure | shape | changes spent |
|---|---|---|
| **siblings** | one root login and its exit; the other four sessions log in *through* that exit and acquire their own exit through the same parent dialer | 5 |
| **independent** | five separate logins from one machine, one exit each | 5 |

## What was measured

Every exit was proven the only way an exit can be proven: an HTTPS request
through its **own loopback SOCKS port** (`curl --socks5-hostname`), with the
address `api.ipify.org` saw compared to the exit's own address. The check ran
twice — immediately after the structure was built, and again after a 60-second
hold — because an exit that dies inside a minute is not a live exit.

| structure | held | answered at build | answered at 60 s | answered at both |
|---|---|---|---|---|
| siblings | 5 | 5 | 5 | **5** |
| independent | 5 | 5 | 5 | **5** |

No `ECONNRESET`, no silent port, no refusal. Both structures spent exactly one
change per exit.

## Verdict

**GO.** Both structures yield five answering exits at a cost of five changes.
The measured law survives: one session still owns exactly one live exit, so five
exits are five sessions. The probe does not relax `POOL_LIVE_EXITS = 1`; it
proves that five *sessions* reach five live exits.

The pool keeps the **siblings** shape, because it is the shape the pool already
implements: `pickBucket` opens a child bucket whenever the tree's budget allows
and a ready parent exists. `independent` is proven as a fallback, but it holds
five control sessions on one address for no extra benefit and is not built.

Two rows in the raw output share an address across two ports (for example
`172.56.16.27` twice). The pool's identity for an exit is the relay's `ip:port`
pair, and both ports answered independently, so they are two exits, not a
duplicate.

## Reproducing

```bash
cd voni
node --env-file=.env.local --import tsx scripts/tuxler-parallel-probe.mts \
  --exits 5 --hold 60 --out ../docs/agents/five-exit-probe-raw.md
```

The probe never runs clicks and never runs in CI scheduling. It spends one
location change per exit acquired; a full both-structures run spends ten.
