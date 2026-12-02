# `/email` and the affiliate click sources

`voni.cc/email` is a password-gated console of **sources** that send affiliate
clicks. It has one shared target list at the top and one collapsible card per
source below. Three sources exist today:

- **Grafana** Synthetic Monitoring check `voni-affiliate-click-us`: a scripted
  k6 check whose script is `voni/scripts/affiliate-click-check.k6.js`, running
  from its selected probes (the four US probes by default).
- **GitHub**: real Chrome on GitHub Actions, one runner on Ubuntu, Windows and
  macOS, clicking every shared target once per interval.
- **Burst**: one on-demand k6 Cloud run of the same generated script.

Targets are shared because every producer already reads the same list. Sources
are independent because each answers a different question: Grafana proves a
target accepts the click over HTTP, and GitHub proves the click survives a real
browser. Neither proves a human clicked.

The page reads the rows those sources produced from `affiliate_clicks`. It can
change the Grafana check's interval, probe set and enabled state through
Grafana's API, the GitHub source's schedule and enabled state in
`email_sources`, and the rotation mode every producer shares in
`email_settings`.

One control is not a source card: `runOneOffClick` in
`src/app/email/actions.ts` performs a single click from voni's own server with
the same identity pool and header shape, using the targets ticked inside the
Grafana card (all active targets by default). Its rows are stored with producer
`oneoff`, so a target and its attribution can be verified without waiting for
another source. The page never sends a click on load.

## The console

The page renders, in order:

1. The shared **Targets** card: every target row once, with add, pause, resume
   and remove. Its aggregate line states total clicks per day across every
   enabled source, with **Pause all** beside it.
2. The page-level **Target rotation** card: one mode shared by every source.
3. The **Tuxler exits** card: provider `tuxler`, the live pool and its cities,
   changes spent per bucket, and the last failure. Country is US and has no
   picker; a request naming another country is refused server-side and stored
   nowhere. The pool target is 3–8 and is saved on the console's settings row.
4. A **Sources** heading, then one card each for Grafana, GitHub and Burst.
5. The shared click history table, with source chips and an **Exit** column:
   a pooled click names its address, country and ASN, a manual override says
   so, and a row with no exit reads **No proxy** — with the failure reason
   appended when the click never opened a page.

A source card is a `SourceCard` (`src/components/source-card.tsx`) whose header
sits outside the collapsible body. Collapsing a card hides its controls, never
its enabled state, its clicks per day or its worst health. Cards are additive,
not exclusive: enabling a second source adds to the same targets, which is why
the aggregate exists.

Every console card starts collapsed, and an operator who opens one keeps it
open across reloads. The choice is per card in `localStorage` under
`voni:email-card-open:<cardId>`, keyed by the card's `data-testid`
(`email-targets-card`, `email-rotation-card`, `email-proxy-card`,
`email-control-source-grafana`, `email-github-source`, `email-burst-card`), so
one card's state never opens another. A card that was never opened has no stored
value and reads as collapsed. `useCardDisclosure`
(`src/components/card-disclosure.ts`) starts collapsed on every render and reads
storage only after mount, so the server HTML and the first client render agree
and there is no hydration mismatch; the volume, status and health facts stay in
each header, outside `CollapsibleContent`.

**Total volume** adds Grafana's live volume and GitHub's saved schedule. A
disabled source contributes zero. A Grafana check that could not be read makes
the total `Unavailable`, never zero, because "we could not see the check" and
"the check is off" are different facts. Burst is on demand, so it adds no daily
volume.

**Pause all** pauses the Grafana check and disables the GitHub source in two
independent writes. One failure does not stop the other, and neither is reported
as success if it failed. It leaves the target list alone and does not cancel a
GitHub segment that is already queued or running. Burst has nothing to pause.

**Source chips** on the click table are links: `?source=all`, `?source=grafana`,
`?source=github`, `?source=oneoff`. The value resolves inside the request-time
boundary, so a copied URL opens the table the sender saw. `?source=` selects a
**producer**, not the click row's `source` column; that column is the claimed
`utm_source` (the email provider), and its meaning is unchanged.

## Sources and producers

The three words are different on purpose:

- A **source** is a mechanism that produces clicks and gets a card.
- A **producer** is the closed enum stored on each click row that says which
  mechanism produced it.
- A **target** is one row in the shared list. It is neither a source nor a
  producer.

| Source | Card | Stored producer | What it proves | Cadence |
| --- | --- | --- | --- | --- |
| Grafana | Grafana | `grafana` | The target accepts a click over HTTP from Grafana's probes. | Its interval, probes and clicks-per-run live in Grafana. |
| GitHub | GitHub | `github` + `runner_os` | The click survives real Chrome: page JavaScript, cookies, third-party scripts and the affiliate's bot checks. | Interval from 15 s to 60 min inside an 8, 12 or 24 h window. |
| Burst | Burst | `grafana` | The same HTTP claim as Grafana, at burst scale, from k6 Cloud's US zones. | On demand only. |
| One-off button | Inside the Grafana card | `oneoff` | One click from voni's own server, now. | Manual. |

Burst writes `grafana` rows because it runs the same generated script, and the
intake treats an absent producer as Grafana's. The one-off button is the only
writer that names `oneoff`; it is a control inside the Grafana card, not a fourth
card.

The `affiliate_clicks` row carries:

```ts
producer:  enum("grafana" | "github" | "oneoff")  default "grafana"
runnerOs:  "ubuntu" | "windows" | "macos" | null // null for grafana/oneoff
```

The `grafana` default **is** the backfill: every row written before the column
existed was Grafana's, so history keeps its meaning without a data rewrite. The
intake accepts both fields, treats an absent producer as `grafana`, refuses an
unknown producer (`bad_producer`), and refuses an OS outside the allowlist
(`bad_runner_os`). `runner_os` is nullable text because the allowlist lives in
the intake parser, which is the only way a value can be written. An index on
`(producer, ran_at desc)` serves both the card stats and the liveness query.

`utm_source` is untouched. It still names the claimed email provider, not the
source that produced the click. `utm_campaign` is derived from it, so the two
never disagree.

## The live click path

```
Grafana check voni-affiliate-click-us (scripted k6)
  → GET <target with utm>            http.get, redirects: 10
  → POST /api/email/clicks/report    x-voni-click-secret: REPORT_SECRET
      { target, source, finalUrl, status, ms, userAgent, device, browser, ranAt }
  → affiliate_clicks                 producer "grafana"

Burst (k6 Cloud, same generated script)
  → the same two steps               producer "grafana"

GitHub browser check (real Chrome, one runner per OS)
  → page.goto(<target with utm>)     fresh browser context per click
  → POST /api/email/clicks/report    { ..., producer: "github", runnerOs }
  → affiliate_clicks                 producer "github", runner_os set

/email → "Run one click now"
  → simulateOneClick()               bounded, host-allowlisted redirect chain
  → affiliate_clicks                 producer "oneoff"
```

Every producer writes one row per click and nothing updates a row afterwards.
`affiliate_clicks` is the record of what was sent and where it landed; it is not
a cache of the target's current state.

Report intake rules, all in `parseClickReport`
(`src/lib/email/click-report.ts`):

| Field | Accepted |
| --- | --- |
| `target` | absolute `http(s)` URL with a host, ≤ 2048 chars |
| `source` | ≤ 80 chars, or absent/empty for "not observed" |
| `finalUrl` | absolute `http(s)` URL, or null |
| `status` | integer 100–599, or null |
| `ms` | integer 0–120 000, or null |
| `device` | `desktop`, `mobile`, `tablet`, or null (case-folded) |
| `userAgent` / `browser` | ≤ 400 / ≤ 40 chars, or null |
| `producer` | `grafana`, `github` or `oneoff`; absent means `grafana` |
| `runnerOs` | `ubuntu`, `windows` or `macos`, or null |
| `ranAt` | ISO timestamp no older than 24 h and no more than 5 min ahead; absent means now |

The body is capped at 4 KiB, unknown keys are ignored so a newer producer still
works against an older route, and a rejection answers `400` with a machine
reason rather than echoing the body. A missing or wrong secret is one `401`
(`503` when `EMAIL_CLICK_REPORT_SECRET` is unset), and a failed insert is `502`.
No response quotes the payload: a body can contain an arbitrary URL.

`status: null` is the row's "the visit never produced a response" case, not an
error code. k6 reports `0` when the transport failed, and the generated script
converts that to null — `0` is below the accepted minimum, so sending it raw
would make a failed click impossible to record. For the same reason the Grafana
script sends `target` as the stamped URL it actually visited, not the bare bag
entry, which is what the one-off click stores. One column, one meaning.

## Target selection

One target and one claimed email provider per click. The provider always rotates
through a no-repeat bag; the target is chosen by the rotation mode, one setting
on the console shared by every source:

| Mode | What a click does |
| --- | --- |
| `random` (what a new script is built with) | uniform draw with replacement: any active target, equal odds, so one target can repeat and another may wait |
| `rotate` | every active target once per shuffled pass, then the bag refills — the behaviour every script built before the mode existed had |

The mode is stored once, in `email_settings.target_selection` (one row, no seed),
and chosen on the page-level **Target rotation** card — not inside the Grafana
card, because more than one producer reads it. Every reader goes through one
rule (`resolveTargetSelection` / `currentRotation` in
`voni/src/lib/email/rotation.ts`): the stored setting wins; only while it is
`NULL` — nobody has chosen yet — does a saved Grafana script's own
`const TARGET_SELECTION = "…";` marker answer instead. A script left behind by an
older build therefore keeps running, and being reported, its own mode until the
first save, and can never override the setting after it.

`saveRotation` writes the setting first and then rebuilds Grafana's script from
the value it just wrote, so a failed rebuild is reported as what it is (the
choice is stored, the script still runs the old mode, save again to retry) rather
than leaving the two silently disagreeing. Target adds and pauses, the volume
save, the one-off click and the burst all read the same setting. `rotate` is per
k6 VU: each VU owns its bag, so a burst (up to 500 VUs) runs up to 500
independent passes. `random` keeps no per-VU state at all.

The GitHub runner receives the same mode as the workflow's `selection` input
(`BROWSER_CHECK_SELECTION` in the job), dispatched from the same setting by
`dispatchGithubNow` and by the ticker. In the pool, `rotate` takes one exit and
holds it for the whole target list; `random` takes the next ready exit per
target. The mode reaches the runner as the wire, and the two sources still
cannot disagree about the value.

## Proxy exits

The **Tuxler exits** card is the console's view of the exit layer, and its
settings are the console's, not a producer's: the pool serves whichever click
path asks for an exit. The switch that actually starts it, every failure reason
and the emergency bypass are in the [operator runbook](tuxler-exit-pool.md); the
measured record is the [baseline](tuxler-exit-baseline.md). Two facts are stored
on the same `email_settings` row as the rotation mode — `proxy_country` and
`proxy_pool_target`:

- **Country is US and is not a choice.** The card posts US as a fixed field; the
  server refuses any other value before reading further, so a non-US request is
  stored nowhere and passed down nowhere. `readProxySettings` returns US even if
  the row was hand-edited. The client itself also refuses a non-US exit, which is
  the second lock.
- **Pool target is 3–8 and is carried to the client.** `parseProxyPoolTarget`
  accepts a whole number in that range and refuses anything else (2, 9, 3.5,
  empty) with the range in the message. A missing or out-of-range stored value
  reads as the default five. The wire is live end to end: `dispatchBrowserCheck`
  reads the saved target from the same row, sends it as the `poolTarget` input
  (the hand-run `gh workflow run` line names it too), and `browser-check.yml`
  maps it to **both** `TUXLER_POOL_TARGET` (the fill size) and
  `TUXLER_POOL_SESSIONS` (the session count), because one Tuxler session owns
  exactly one live exit. The CLI refuses a value outside 3–8 rather than
  clamping. The target is read when the client starts, so a save resizes the
  next Segment, not one already clicking.

Five exits are therefore **five sessions per OS**, each holding one live exit —
not five ports on one session, which the relay would kill. The pool report's
`liveExitLimit` is that session count, and the console's effective limit is
`min(saved target, liveExitLimit)`. At a saved five the two agree and the card
reads `of 5 exits ready` with no UI change; at a one-session client the same
card honestly reads one. A **good release costs no change**: the exit returns to
ready unchanged, and only a dead or silent session re-changes.

The **refill depth** is a client-side setting, not a dispatch input:
`TUXLER_POOL_DEPTH` (repository variable, 0–3, default 3) is read by the CLI and
passed to `createExitPool`. `0` means the root bucket only, so no child bucket is
ever dialled.

The **live pool** is read, never steered, by the card: a plain `GET /health` on
the control address in `TUXLER_CONTROL_URL`, with a two-second bound and no
credentials. `/acquire` and `/release` are never called from the page, so opening
it spends no change and moves no exit. The three states are distinct on purpose:
*client down* (no address configured, unreachable, or a failed relay session),
*short of exits* (a live client below its target) and *out of quota* (every
bucket's remaining changes are zero, or the client last failed with
`quota-spent`). The last failure is named in operator words (`no US exit`,
`quota spent`, `relay silent`), never as a reason code.

The pool is **started and stopped** from this card, not from the GitHub card:
**Start exits** dispatches a pool-only run per OS with the saved target and a
30-minute hold (no clicks, no browser), and **Stop exits** cancels those runs and
records a hold, so a stopped pool stays stopped across scheduler ticks until
Start clears it. Both keep a per-OS pending state and report every OS's outcome;
a run that has not confirmed its cancel reads **Cancelling**, never "Stopped".
The mechanics, the change budget and the failure reasons are in the
[operator runbook](tuxler-exit-pool.md).

Every click row carries an **Exit** column. `describeClickExit`
(`voni/src/lib/email/click-exit.ts`) names the address, country and ASN for a
pooled click, says **Manual proxy** for the override, and reads **No proxy** for
a row with no exit — appending the failure reason (`No proxy · no US exit`) when
the click never opened a page.

The providers are a constant in `voni/src/lib/email/pool.ts`; the targets are
rows in `affiliate_targets`, managed from the console's **Targets** card. The
list mixes voni-hosted pages with affiliate links that redirect off-site:

```
https://cipherlogs.github.io/print/
https://voni.cc/test
https://www.glizzitrium.com/BCMPW39K/J345SSD/?creative_id=691100
```

`cipherlogs.github.io/print` keeps its trailing slash because that is the URL a
visitor opens; GitHub Pages 301s the slashless form and the redirect is
followed. An entry's own query survives — the utm keys are `set`, never
appended, so `?creative_id=` is still there afterwards.

Three params are stamped on every target:

| Param | Value |
| --- | --- |
| `utm_source` | the provider bag (`EMAIL_PROVIDERS`) |
| `utm_medium` | `email` |
| `utm_campaign` | that provider's own campaign, from `EMAIL_CAMPAIGNS` |

`utm_campaign` is not a constant. Each provider names a plausible campaign of
its own, so `utm_source` and `utm_campaign` always agree — a click claiming
`gmail.com` arrives from `gmail-welcome-series`, not from a campaign name that
names the vendor:

| `utm_source` | `utm_campaign` |
| --- | --- |
| `xfinity.com` | `xfinity-internet` |
| `spectrum.com` | `spectrum-upgrade` |
| `att.com` | `att-fiber` |
| `verizon.com` | `verizon-fios` |
| `cox.com` | `cox-bundle` |
| `gmail.com` | `gmail-welcome-series` |
| `outlook.com` | `outlook-storage` |
| `yahoo.com` | `yahoo-mail-upgrade` |
| `icloud.com` | `icloud-storage` |
| `proton.me` | `proton-privacy` |

A source with no entry (only reachable by a caller that bypasses the bag)
claims the fixed fallback `email-program`. `campaignForProvider(source)` is the
one lookup; `resolveTarget()` uses it, and the generator emits the same map and
the same lookup into the k6 script, so a runtime source pick cannot disagree
with the app.

The app stamps them with `resolveTarget()`; the k6 script stamps the same three
with `withUtm()`. The k6 script is **generated** from the app's own modules —
profile matrix, targets, providers, referers, campaigns — by
`src/lib/email/check-script.ts`, which both `npm run affiliate:check` and the
panel's save call use. Never edit `scripts/affiliate-click-check.k6.js`; edit
its sources and regenerate. The builder is deterministic: the same sources
produce byte-identical output, so a diff after regenerating means a source file
changed (`check-script.test.ts` asserts the committed file is exactly a fresh
one-click build).

`voni/src/lib/email/targets.json` is only the **seed**. The first read of an
empty `affiliate_targets` writes those URLs once; from then on the panel owns
the list, and a deploy never overwrites an operator's pause or removal. The file
stays because a generator or test run with no database needs a list, and because
a seed reviewable in git makes the first page load predictable.

## Managing targets from the panel

The Targets card lists every row with Active/Paused, a pause/resume button and a
remove button, plus one add field. The rules that make it safe to use against
live traffic:

- **A Grafana target change rebuilds and re-uploads the script immediately.** The
  Grafana target list is inlined in the script Grafana runs, so writing
  `affiliate_targets` alone would leave the probes clicking the old set.
  `applyTargetChange()` in `src/app/email/actions.ts` uploads the rebuilt script
  *before* the row changes; a Grafana refusal leaves both unchanged and says so.
  If the row write fails after a successful upload, the previous list is pushed
  back, so the probes never keep clicking a URL the table no longer has.
  `saveVolume()` rebuilds through the same path and reads the live list too — a
  volume save must not resurrect a paused target by falling back to the seed. A
  target change preserves the mode as well: `pushTargetsToCheck()` reads
  `targetSelection` back from the stored script, so pausing one URL never
  resets the operator's Random/Rotate choice.
- **The GitHub source reads the list at dispatch time.** The ticker and
  `dispatchGithubNow` call `activeTargetUrls()` when they dispatch, so a pause or
  removal applies to the next segment with no upload and no rebuild. A segment
  already running keeps the list it was given.
- **Pause is not delete.** A paused row stays in the table and is not drawn by
  any source — the lever for investigating one creative while the rest keep
  clicking. The last active target cannot be paused, and the last row cannot be
  removed: a Grafana check with no targets would run green and click nothing, and
  a GitHub dispatch would refuse.
- **History keeps its URL.** `affiliate_clicks` stores the URL each visit used,
  so removing a target never rewrites what was sent.
- **The add rule is one function.** `targetUrlProblem()` in
  `voni/src/lib/email/target-url.ts` requires an absolute `https://` URL on port
  443 with a public domain name, no credentials, no IP literal (private or
  public), at most 2048 characters. `addTarget` re-runs it server-side (a server
  action is a public endpoint), the builder re-runs it before upload, and
  `pool.assertEmailTargets` applies it to the seed at module load — a hand edit
  cannot be looser than the panel. The stored value is the canonical URL
  (`canonicalTargetUrl`), so `https://x.com` and `https://x.com/` are one row,
  not two entries competing in the bag.

A burst dispatched from the card carries the active list as the workflow's
`targets` input and the shared rotation mode as its `selection` input (the job
reads it as `AFFILIATE_TARGET_SELECTION` and `burst.yml` proves the marker
reached the generated script). The **manual** fallback (`k6 cloud run
scripts/affiliate-click-check.k6.js`) runs the committed script, so it clicks
the seed list in the committed mode (`random`) rather than the panel's — the one
place the two can differ.

`allTargetUrls()` — every row, paused included — is the approved-host list for
redirect hops in the app's one-off click. Pausing the tracker must not stop a
sibling target's chain at its first hop; adding a target is what approves its
host as a redirect destination.

A consequence worth knowing: because the target list points at production URLs,
running any source fetches production, not your dev server. The Grafana check is
live traffic; one run fires once on every selected probe and sends
clicks-per-run clicks there, so clicks/day is `runs per day × probes × clicks per
run` (`src/lib/email/volume.ts` computes it for the panel). The Grafana panel's
interval floor is one minute and its clicks-per-run ceiling is ten; both are
enforced by `validateVolume` and by the builder.

## The GitHub source

The GitHub card runs real Chrome (`channel: "chrome"`, headless) on
`ubuntu-latest`, `windows-latest` and `macos-latest`. It is the only source that
claims a browser click: the Grafana check cannot exercise page JavaScript,
cookies, third-party scripts or bot detection.

### Schedule

| Setting | Values | Default |
| --- | --- | --- |
| Interval | 15, 30, 60, 120, 300, 600, 900, 1800 or 3600 seconds | 60 s |
| Active window | 8, 12 or 24 hours | 12 h |
| Start hour | 0–23, UTC | 07:00 UTC |

A window opens at `HH:00` UTC and is half-open: the start is inside and the end
is outside. A 12 h window opening at 20:00 therefore runs to 08:00 the next
morning.

The card offers only values the runner can honour. One parser per field
(`parseInterval`, `parseWindowSeconds`, `parseWindowStartHour` in
`voni/src/lib/email/sources.ts`) gates the save action, and the card offers
exactly those values. The ticker reads the saved row and trusts this as the only
write path, so an unsupported value can only arrive through a hand-written row.
An interval outside the set is refused with the sentence that names the legal
values, so what is saved is always something the loop can pace.
The preview beside the selects shows the clicks per day the draft would command
before it is saved: one pass every interval for the window, clicking every
shared target from every OS. The header changes only after the save lands.

At four targets, three OSes and 60 s over 12 h, the source commands **8,640
clicks per day**. At the 15 s floor it commands **34,560**. A 24 h window at 60 s
commands **17,280**. `clicksPerDay()` is the one formula the card, the aggregate
line and tests use.

The migration seeds the source **disabled**. A migration may create the row,
but nothing clicks from GitHub until an operator enables the card.

### What the card shows

All GitHub status is derived from click rows, never from a GitHub API call. A
dispatch answers `204` with no body, so there is no run id to read; the stable
link is the workflow page.

The header states the enabled state, clicks per day and the worst OS health
(`Not configured`, `Disabled`, `Outside active hours`, `Never run`, `Stale` or
`Live`). An enabled source outside its own window is a stated state, not a
destructive "Stale". The body adds:

- one row per OS with its last run, conclusion and coverage (`targets 4/4`) for
  the **most recent pass**, and a link to the workflow page;
- `Dispatch now` per OS;
- `Restart` per OS: cancel the running segment, wait for it to stop, then
  dispatch exactly one replacement;
- this source's own clicks for the basis window, split by OS and by target.

A failed run leaves screenshots on the workflow page as the
`browser-check-screenshots-<os>` artifact (7-day retention).

The click statistics use **since last dispatch**, or the last 24 hours when the
source has never dispatched. Coverage is not a rolling window: it is the OS's
newest `pass_id`, counted as distinct active shared targets with a row in that
pass whose status is not null — a no-response row is a miss. The conclusion is
`Complete` (hits equal the active target count), `Partial`, `Failed` or
`Never run` (no pass). The denominator is the active target list, so pausing a
target lowers both the volume and the denominator.

### The runner

`voni/scripts/browser-click.mjs` launches Chrome once per segment. Every click
draws a profile from the shared pool in `user-agents.ts` and gets a fresh browser
context, so cookies, storage and cache never leak from one target to the next.
Phone and tablet are ~60% of that mix (58% phone, 2% tablet), with Chrome
desktop still the largest single family. A phone or tablet click sets `isMobile`,
`hasTouch`, `deviceScaleFactor` (3 for phone, 2 for tablet) and the matching
viewport alongside the UA, locale and client hints, so the DOM agrees with the
string the click sends — a mobile UA on a non-touch 1x desktop window is a
contradiction page JavaScript can read. The Grafana k6 path runs no JavaScript:
it presents a mobile profile by User-Agent and client hints only. Per pass it:

1. shuffles the dispatched target list and clicks all of it;
2. records final URL, status and duration, and posts the report with
   `producer: "github"` and `runnerOs`;
3. waits out the rest of the interval, drift-corrected, so a slow pass does not
   push every later pass later.

Every report of one pass carries the same generated `passId`, including a
failed navigation (`status: null`). Each pass tracks its own misses; a later
pass that recovers a target does not erase the earlier miss. At the end the
runner names the **final pass's** misses and every report that was not stored,
and exits non-zero if any remains. Coverage is therefore a property of the
loop, not an assertion about intent.

The workflow (`.github/workflows/browser-check.yml`) is workflow-dispatch only,
with `contents: read`, a per-OS concurrency group that queues rather than
cancels, and a 350-minute timeout under GitHub's 6-hour ceiling.

One test reads the workflow as text on purpose:
`voni/scripts/browser-source-wiring.test.ts` compares the workflow's declared
input names with `BROWSER_CHECK_INPUTS` and its env mappings with the variables
the runner and the client read. It is a contract with a file no unit test can
run (a GitHub runner), so a rename on either side fails at review time instead of
at 3am as a 422 or a silently direct Click. That is the only place source text
stands in for behaviour here. The k6 script
generator is one builder for both producers: its byte-identical output is still
the Grafana contract, and it now emits the same per-provider campaign map the
app stamps with. That is a deliberate change to the earlier out-of-scope note in
`.scratch/email-sources/spec.md`, which said the generator would not be touched;
the campaign decision is recorded here, and the spec is left as history.

### The runner's address: the proxy, and why the k6 path has none

GitHub-hosted runners egress from a small shared pool of Azure addresses, and
every runner in a hosted OS pool can look the same to an affiliate. Rotating the
browser profile changes the User-Agent, client hints, viewport, touch and DPR — a
set of headers and DOM facts, not the IP address or the ASN. A per-provider
campaign makes the URL plausible; it does not make a datacenter visitor a
residential one.

The address belongs to the host, not the guest: a GitHub-hosted runner egresses
through the host's NAT, so one segment is one VM with one egress IP, and a
network reset inside the guest cannot change it. A proxy is the only per-click
egress control this source has; without one, every click of a segment leaves
from the same address whatever profile it claims.

The supported fix is a proxy. `voni/scripts/browser-click.mjs` reads:

| Variable | Meaning |
| --- | --- |
| `BROWSER_PROXY_SERVER` | absolute proxy URL with an `http:`, `https:` or `socks5:` scheme and a host, e.g. `http://proxy.example.com:8080`. Unset = no proxy. |
| `BROWSER_PROXY_USERNAME` | optional proxy credential; must be set with the password |
| `BROWSER_PROXY_PASSWORD` | optional proxy credential; must be set with the username |

The workflow maps all three from repository Actions secrets of the same names.
An empty secret becomes an empty variable and means "no proxy", which is the
pre-proxy behaviour. Three refusals fail the run before Chrome starts — a
malformed server, half a credential pair, and credentials without a server URL
(a username or password set while `BROWSER_PROXY_SERVER` is unset). None of
them prints the value, and neither does any other line: a proxy URL may carry
inline userinfo, so a launch failure is passed through `redactProxyText` before it
is printed, and proxy credentials are never printed anywhere. The values go to
Playwright's one `chromium.launch` call and nowhere else.

Runner-region spread is an org/plan setting rather than a panel control: GitHub
larger runners can be configured in more regions than the default hosted pool,
which changes the egress address span. It is documented here and not invented in
the UI.

### The pool: a click's own exit

When `TUXLER_ENABLED` is exactly `true` and `TUXLER_CONTROL_URL` is set
(`http://127.0.0.1:<port>`), the click path takes its egress from the Tuxler
client instead of from the launch. The workflow starts that client, then gates
the Segment on the exits it asked for — the saved target capped by the pool's
`liveExitLimit`, five at the default — waiting one handshake per exit (300 s at
five); a failed gate writes no click row and uploads `browser-pool-report-<os>`
saying why. Each click asks `GET /acquire?waitMs=45000`, opens its browser
context through the returned `socks5://127.0.0.1:<port>`, and sends `POST
/release` with `good` or `failed`. A `rotate` pass holds one exit for the whole
target list; `random` takes the next ready exit per target. The mode is
`BROWSER_CHECK_SELECTION`, the stored `/email` setting, never a runner-local
flag. A click that gets no exit within 45 seconds is recorded with
`status: null` and the pool's reason, and no browser context is opened. The
manual `BROWSER_PROXY_*` override is refused alongside the pool rather than
silently preferred. Every launch disables QUIC and forces the WebRTC policy to
non-proxied UDP, because either is a path around the proxy.

Runner rows carry `exit_ip`, `exit_country`, `exit_asn` and `proxy_kind`
(`pool`, `manual` or `none`); rows written before the columns existed read
`none`, the column's default. A click that never opened a page also stores
`failure_reason` (`no-us-exit`, `quota-spent`, `relay-silent`, `not-ready` or
`exit-unavailable`), so a failed exit is distinguishable from a target that
answered badly.

The switch is the repository variable `TUXLER_ENABLED`; an unset variable is
off, and only the exact string `true` starts a client. The account is the two
Actions secrets `TUXLER_USERNAME` and `TUXLER_PASSWD`. The enable checklist,
each failure's next action and the manual bypass are in the
[operator runbook](tuxler-exit-pool.md).

The Grafana k6 path cannot use a proxy: k6 runs on Grafana's synthetic-probe
network and the script is the check body, not configuration. So an IP-level
claim — traffic that looks residential rather than datacenter — is true of the
GitHub browser source only, and even there only when the pool or the manual
proxy is configured.

### Chained segments

A 12 h or 24 h window exceeds GitHub's hard 6-hour job ceiling, so a window is
realised as chained segments. The ticker asks for at most 20,000 seconds
(about 5.6 h) per dispatch; the workflow accepts up to 20000 seconds. When a
segment's clicks stop, the next tick sees the OS as dead and dispatches the rest
of the open window as a new segment. The card shows one window and one interval;
chaining is invisible to the operator.

### Dispatch now

`Dispatch now` on one OS row reads the live target list and the saved schedule,
never the form, and dispatches one segment. Outside the window it takes a full
segment rather than refusing, so an operator can prove the path before turning
continuous running on. A missing dispatch token is a manual outcome, not an
error: the card shows the exact `gh workflow run` command to run instead.

### Restart

`Restart` on one OS row is the one control allowed to stop a working segment.
It is a strict sequence, not a re-dispatch:

1. list the workflow's runs and keep the ones whose display title is that OS's
   `run-name` (`Browser check (<os>)`) and whose status is not terminal. Queued
   runs count: cancelling only the run that is clicking would let a queued
   sibling start the moment it finishes;
2. `POST /repos/{repo}/actions/runs/{id}/cancel` for each of them;
3. read each run until GitHub reports a terminal status. The wait is bounded at
   60 s with a 2 s re-read. If a run has not stopped by then, the card reports
   that the **cancel** step failed and dispatches nothing.

A cancel request is not a cancellation — GitHub answers `202` and the run sits
in `cancelling`, or ignores it until a runner checks in — so only an observed
stop releases the replacement. A re-dispatch without the cancel would queue
behind the running segment (`cancel-in-progress: false`); a dispatch before the
stop would put two browsers on the same target.

The cancel needs the same `GITHUB_BURST_TOKEN` as a dispatch, with Actions
write access on the repository. A missing token therefore refuses a Restart at
the cancel step; nothing is dispatched.

`Restart` deliberately bypasses the ticker's 600-second anti-thrash throttle.
That throttle exists to stop the **ticker** respawning a failing source every
minute; an operator pressing Restart is asking for a replacement, so a
throttle must not silently swallow the request. The replacement is still
recorded as `last_dispatched_at`, so the ticker's own throttle starts from the
restart and cannot immediately dispatch a second segment.

A failure names the step: `Restart failed at the cancel step: …` or
`Restart failed at the dispatch step: …`. Neither sentence contains the token;
the cancel client and the dispatcher redact every string they return.

## The ticker: clicks are the heartbeat

The Cloudflare cron runs every minute (`wrangler.jsonc`). The worker's
scheduled handler sweeps durable jobs first, then calls
`POST /api/internal/sources/tick` with `JOB_WORKER_SECRET`. The source ticker is
subordinate: a GitHub outage, a missing row or a failed dispatch logs and does
not fail the cron.

The ticker reads the GitHub source's `email_sources` row and does nothing when:

- the row is missing — the source is not configured;
- the source is disabled;
- the current instant is outside its active window;
- every OS has clicked recently;
- a recent dispatch is still inside its 600-second anti-thrash window.

An OS is dead once its newest click is at least `max(600 s, 2 × interval)` old,
or when it has never clicked. Clicks are the heartbeat: there is no health flag
that could disagree with the rows. For each dead OS the ticker dispatches one
segment and records `last_dispatched_at`. A repeat dispatch within 600 seconds
is suppressed, so a persistent failure cannot respawn dispatches every minute.
After a job finishes, the next segment is started by the same liveness rule.

Each OS dispatches inside its own try/catch, so one OS failure costs that OS its
segment, not the sweep. A dispatch that fell back to manual mode started no run,
so it is not recorded — recording it would throttle a retry for work that never
happened.

The route accepts `{ "dryRun": true }` in its body. A dry run returns the same
decision and per-OS summary, with each due OS reported as `skipped: dry_run`,
and performs no dispatch and no `last_dispatched_at` write. The worker always
sends `{}`, so a dry run is an operator pressing the route by hand.

There is no durable job kind for a dispatch. The job system is session- and
creator-scoped, `/email` authorises with the page cookie and no session, and a
dispatch is one bounded HTTP call. The durable part is the runner, and its
durability is GitHub's; the app's obligation is to notice when it stops.

## Dispatch token and secrets

Four credentials matter here. They must never share a value.

| Credential | Env var | Carried by | Protects |
| --- | --- | --- | --- |
| Dispatch token | `GITHUB_BURST_TOKEN` | `Authorization: Bearer` on the GitHub dispatch request; a Worker secret | Starts one workflow run on `cipherlogs/voni`. One token dispatches both Burst and the browser check. Never sent to a browser, never logged, redacted from every returned string. |
| Click-report secret | `EMAIL_CLICK_REPORT_SECRET` | `x-voni-click-secret` on `POST /api/email/clicks/report`; in the Grafana check script and in the repository's Actions secrets | One append to `affiliate_clicks`, and nothing else. |
| Worker secret | `JOB_WORKER_SECRET` | `x-voni-worker-secret` from the Cloudflare scheduled handler | The worker-only internal routes, including the source ticker. A missing or wrong value answers `403`. |

### The token is scoped to this repository

`GITHUB_BURST_TOKEN` must be a fine-grained PAT whose **only** repository is
`cipherlogs/voni`, with **Actions write** permission (the permission that allows
a workflow dispatch). Nothing broader is needed or acceptable.

A token scoped to "all public repositories" is a silent break. The day
`cipherlogs/voni` changes visibility, that token can no longer see it, and every
dispatch starts failing with a `401`/`403`/`404` that reads like a missing
workflow rather than a token-scope problem. A classic PAT with `repo` scope is
also too broad: it grants read and write access to every repository the account
can reach. Do not use either.

The token is optional on purpose. With no token the dispatch returns
`mode: "manual"` and the command a human would run; it is not an error and no
dispatch is recorded. A token that is present but wrong is an error, with the
`401`, `403` and `404` cases split into different sentences. The request is one
POST with a 10-second timeout, a required `User-Agent`, and token redaction on
every string the dispatcher returns.

## Locks

One credential gates the page itself and authorizes everything the page can
write. Two more are machine credentials: the report secret and the worker token
above. None of them may share a value.

| Lock | Env var | Carried by | Lifetime | Protects |
| --- | --- | --- | --- | --- |
| Page password | `EMAIL_PAGE_PASSWORD` | cookie `voni_email_view`, value `sha256("voni:email-page:" + password)` in hex | 12 h; `path=/email`, `httpOnly`, `SameSite=Lax`, `Secure` in production | Whether the page renders, and whether any console write is accepted: save the Grafana interval/probes/clicks, pause/resume the check, add/pause/remove a target, save the rotation mode, save the proxy country and pool target, run one click now, run a burst, enable/disable GitHub, save the GitHub schedule, dispatch one OS, and Pause all. Until it is satisfied the response carries the gate screen and nothing else — no check, no probes, no click history. |
| Click-report secret | `EMAIL_CLICK_REPORT_SECRET` | request header `x-voni-click-secret` on `POST /api/email/clicks/report` | per request; no cookie | One append to `affiliate_clicks`, and nothing else. |
| Unlock throttle | (none — no secret to send) | Postgres bucket per hashed IP plus one deployment-wide bucket, via `bumpRateBucket` | fixed 15-minute window | The password form: 10 attempts per IP per window and 300 per deployment per window, spent **before** the comparison. Per-IP is bumped first and alone decides whether the attempt may spend global budget, so one anonymous address can burn only its own ten and never the ceiling the operator needs. Fail-closed: if Postgres cannot answer the form refuses with `Could not check attempts right now. Try again in a moment.` instead of rejecting the action, so a database outage is visible and never reads as a wrong password. An unresolved client IP (`"unknown"`) spends the global bucket only. The policy lives in `voni/src/lib/email/unlock-throttle.ts`. |

There is one password, so there is one lock control: **Lock page** —
`lockPage` — drops the page cookie and returns to the gate screen. The same
cookie is the write grant, so a locked or expired page is refused by the same
predicate that hides the panel: the actions re-check it inside their own bodies
and answer `Controls are locked. Unlock the panel first.` A separate control
secret and its cookie are gone, and no operator sets one any more.

`EMAIL_CLICK_CHECK_ID` is *not* a lock: it names the Grafana check the panel
edits and defaults to `68584` through `resolveCheckId()`, so an unset value
edits the default check rather than refusing.

The page digest is domain-separated (`voni:email-page:` prefix) — not because a
second cookie exists any more, but because changing the format would invalidate
every live grant for no security gain. The cookie carries a digest rather than
the password, and the comparison is constant-time over fixed-length SHA-256
buffers, so a short or malformed cookie can neither throw nor leak its length.

Every lock is closed when its variable is unset. The page answers "This page is
not configured" without naming the variable and accepts no write, and the report
route answers `503 not_configured`. A wrong password and a missing one are
deliberately indistinguishable to the caller.

The report secret is **low privilege by design**. It is stored inside the
Grafana check script, where any operator who can read the check can read it, and
in the repository's Actions secrets for the browser runner. It may only append
one click row — no read, no update, no other table. The endpoint itself is
unauthenticated-but-secret-gated: anyone can POST to it, and the only thing
standing between the internet and an append is the shared secret. It never
updates or deletes a row.

Getting the secret into the Grafana script is a build step, not an edit:

1. `scripts/generate-affiliate-k6.mts` writes the committed script with
   `const REPORT_SECRET = "__REPORT_SECRET__";`, so the repository never holds
   the real value.
2. `npm run affiliate:upload` reads `.env.local`, replaces that placeholder with
   `EMAIL_CLICK_REPORT_SECRET` **in memory**, base64s the result, posts the
   whole check body back, then re-reads the check and compares the script hash
   and every other setting before reporting success. The panel's save does the
   same thing from the app: it rebuilds the script at the clicks-per-run in the
   form, uploads it through `uploadCheckScript` (which re-reads and confirms the
   script hash, the job and the frequency), and only then sets the interval and
   probes. With `EMAIL_CLICK_REPORT_SECRET` unset it refuses and names the
   variable — it never falls back to the placeholder, because that would upload
   a script that clicks silently and reports nothing.
   The upload command refuses a script that
   has no placeholder — that refusal is what keeps an already-injected script
   from being committed or re-uploaded blindly — and it refuses four other
   things before writing: a secret outside the URL-safe alphabet (a quote or a
   backslash would break the stored string literal or silently `401` every
   report), an `EMAIL_CLICK_CHECK_ID` that is set but not a positive integer, a
   fetched check whose `job`/`target` is not the affiliate click check, and a
   check whose `enabled` flag is missing or not boolean (Grafana reads an absent
   flag as on). A failed write or read-back gets one more read, and the abort
   text says whether the stored hash matches and that re-running is safe.
3. The stored script now carries the real secret; the file in git still does
   not.

The browser runner gets the same secret from the repository's Actions secret,
which the workflow maps to `EMAIL_CLICK_REPORT_SECRET` and
`browser-click.mjs` sends only as a header.

Rotation is therefore: set the new value in the deployment environment (the
Worker secret), deploy, change `.env.local` to match, update the repository
Actions secret, and run `npm run affiliate:upload` again. Re-running upload after
a rotation is the Grafana update path; the Actions secret is the runner's. Rotate
both sides together, or every report answers `401`. Never reuse the report
secret for anything else, and never put a Grafana token in the script —
`GRAFANA_SM_URL` / `GRAFANA_SM_TOKEN` can read and modify the check, which is a
much larger grant.

Reporting failures never fail a click: the POST is wrapped, `report_failed` and
`report_ok` are counters in the k6 run, and a click whose report fails still
happens and still logs its JSON line. The run's verdict is separate and
stricter: `export const options` carries
`thresholds: { report_failed: ["count==0"] }`, so one failed report fails the
run. That threshold is what makes a rotated secret visible — without it, a run
where every report answered `401` still finished green. A run with reporting
disabled never increments the counter, so it stays green. The same `options`
pins `dns: { policy: "onlyIPv4" }`: k6 would otherwise take whichever address
the agent's resolver returns first, so one target could be IPv4 in one run and
IPv6 in the next and the two numbers would describe different servers.

The report POST follows no redirects (`redirects: 0`) and times out at 2 s. A
3xx counts as a failed report instead of re-sending the body and
`x-voni-click-secret` to a host nobody reviewed, and a slow endpoint costs one
lost row instead of turning a healthy click red. `ranAt` is stamped when the
click completes, not after the report, so the row describes the visit. The
committed script carries the placeholder, which is why a local run reports
nothing at all — it logs one line saying so.

## Safety rules

- The Grafana check runs from Grafana's network, not voni's. k6 follows
  redirects to any host and reports the final URL it observed; that row is a
  measurement of the target, not a request voni made.
- The browser check runs from GitHub's runners, or from the configured egress
  proxy when one is set; either way it is never voni's address. It clicks only
  the target list the app dispatches and never a URL supplied by a browser. The
  click's final URL is whatever the page navigated to, which is the thing a
  browser proves.
- The app runtime has no platform-level SSRF defence, so `simulateOneClick`
  follows redirects itself: `redirect: "manual"`, at most 10 hops, each
  `Location` resolved against the URL that sent it, and a hop is accepted only
  when its host is one named by a target row (`allTargetUrls()`, paused
  included). Non-`http(s)` schemes, a non-default port and IP literals in
  private/loopback/link-local ranges are refused as well, as defence in depth.
- A refused hop ends the visit as a failure: `status` is the last response
  received, `finalUrl` is the last URL accepted, and the message says the chain
  left the approved hosts. The refused URL is never returned or stored — it is
  exactly the address that should not become a row.
- The browser never supplies a URL: every producer draws the target from the
  shared list server-side or in-script, which is what keeps this from being an
  open proxy. The one-off form may name a *subset* of target rows — ids, never
  URLs, with every active row ticked by default — so an operator can pin one
  creative. The server re-checks each id against the live enabled list and still
  chooses the URL itself. In `rotate` mode that press takes the ticked target
  with the oldest recorded visit (any producer's click counts, folded by
  `baseTargetUrl`), so repeated presses walk the subset; in `random` mode it is
  a uniform draw. A failed Grafana read only costs the mode and falls back to
  `random` — the click still runs.
- The app's whole redirect chain shares one 8 s budget, and every response body
  is cancelled unread, so no page is buffered in memory.

## Layout

- `voni/src/app/email/page.tsx` — page gate, console shell, shared targets,
  rotation and proxy settings, the live proxy health read, the three source
  cards, and the reads (check, probes, targets, 24 h stats, recent clicks,
  GitHub config, newest click per OS, GitHub click samples). Nothing on load
  sends a click.
- `voni/src/app/email/actions.ts` — page unlock, page lock (`lockPage`), and
  the console writes: `saveVolume`, `toggleCheck`, `saveRotation`, `saveProxy`,
  `addTarget`, `toggleTarget`, `removeTarget`, `runOneOffClick`, `runBurst`,
  `setGithubSourceEnabled`, `saveGithubSchedule`, `dispatchGithubNow`,
  `pauseAllSources`. Every exported action authorises inside its own body
  against the page grant; the client's rendering is never a gate. The unlock
  throttle's policy lives in `voni/src/lib/email/unlock-throttle.ts`.
- `voni/src/app/api/email/clicks/report/route.ts` — machine intake for every
  producer. One shared secret, append-only.
- `voni/src/app/api/internal/sources/tick/route.ts` — worker-only ticker that
  decides which GitHub OSes are due and dispatches one segment each.
- `voni/worker.ts` — the scheduled handler: job sweep first, then the source
  tick.
- `voni/src/components/targets-card.tsx` — the shared target list, aggregate
  volume and `Pause all`.
- `voni/src/components/source-card.tsx` — the collapsible shell every source
  card uses; its header carries state, volume and worst health outside the
  collapsed body.
- `voni/src/components/affiliate-control-panel.tsx` — the Grafana card and its
  one-off click controls. `voni/src/components/github-source-card.tsx` — the
  GitHub card. `voni/src/components/burst-card.tsx` — the Burst card.
  `voni/src/components/rotation-card.tsx` — the shared mode.
  `voni/src/components/proxy-card.tsx` — the exit layer's status and settings.
- `voni/src/lib/email/proxy-policy.ts` — US-only and 3–8 rules, the health
  verdict, and failure words. `proxy-health.ts` — the read-only `GET /health`
  on `TUXLER_CONTROL_URL`. `proxy-settings.ts` — the `email_settings` boundary.
- `voni/src/lib/email/click-exit.ts` — the one rule for how a click row names
  its exit, its manual override, or its lack of a proxy.
- `voni/src/lib/email/sources.ts` — the runner schedule domain: accepted
  intervals and windows, `clicksPerDay`, `deadAfterSeconds`, `insideWindow`,
  `windowRemainingSeconds`, `planSegments` and `decideDue`. Pure, no database.
- `voni/src/lib/email/runner-os.ts` — the closed runner-OS set, its `RunnerOs`
  type and `isRunnerOs` guard. Dependency-free, so a client card, the scheduler
  and the click intake all read one list.
- `voni/src/lib/email/source-config.ts` — the `email_sources` boundary: read
  config, newest click per OS, enable/disable, save schedule, record dispatch.
- `voni/src/lib/email/click-simulator.ts` — one click's request shape and its
  bounded, host-allowlisted redirect chain.
- `voni/src/lib/email/user-agents.ts` — the profile matrix, client hints, and
  the webmail Referer map. One source for every producer.
- `voni/src/lib/email/click-report.ts` — wire shape, producer allowlist, parse
  rules, constant-time secret check.
- `voni/src/lib/email/click-table.ts` — the table's pure half: the page parser
  and its one clamp, page links, and the columns a scope fills. Client-safe, so
  the panel imports it without the database graph.
- `voni/src/lib/email/clicks.ts` — `recordAffiliateClick`, the reads and stats
  the console renders, the source chips, and `summariseRunnerClicks`; schema in
  `src/lib/db/schema`.
- `voni/src/lib/email/page-gate.ts` — the one `/email` cookie (the render gate
  and the write grant), its digest and its comparison.
- `voni/src/lib/email/unlock-throttle.ts` — the attempt budget the password
  form spends: per-IP first, then the global ceiling, 15-minute fixed window,
  fail-closed with a message the form can render.
- `voni/src/lib/email/pool.ts` — the provider bag, the per-provider campaign
  map (`campaignForProvider`), `resolveTarget()` utm stamping, `baseTargetUrl()`
  (a stamped click folded back to its target), and the seed guard.
- `voni/src/lib/email/target-selection.ts` — the two modes, the script marker's
  read-back (`readTargetSelection`), the one resolution rule
  (`resolveTargetSelection`), and `pickTarget()` for the one-off click.
- `voni/src/lib/email/rotation.ts` — the rotation setting's row
  (`email_settings.target_selection`), its read/write, and `currentRotation()`,
  the rule every producer resolves its mode through.
- `voni/src/lib/email/targets.ts` — the live target list: seed-on-empty,
  `activeTargetUrls()`, `allTargetUrls()`, and the add/pause/remove writes.
- `voni/src/lib/email/target-url.ts` — the one rule for what a target may be,
  plus the private-address helpers the redirect guard shares.
- `voni/src/lib/email/targets.json` — the **seed** list, written once into an
  empty table. Data, not code; editing it after the first read changes nothing.
- `voni/src/lib/email/volume.ts` — Grafana's accepted intervals (1–60 min),
  probe ids, clicks/day and executions/month.
- `voni/src/lib/email/check-script.ts` — the one builder for
  `scripts/affiliate-click-check.k6.js`; imported by the generator and by
  `saveVolume`.
- `voni/src/lib/github/dispatch.ts` — the shared workflow dispatcher: the token
  read, manual fallback, 10 s timeout, required User-Agent, status sentences,
  redaction, and `dispatchBrowserCheck` with the workflow's input names.
- `.github/workflows/browser-check.yml` — the real-Chrome workflow.
  `voni/scripts/browser-click.mjs` — the runner loop.
  `voni/scripts/browser-source-wiring.test.ts` — reads the workflow as text and
  fails when its inputs, timeout, concurrency or permissions drift from the
  dispatcher.
- `voni/src/lib/grafana/synthetic.ts` — Synthetic Monitoring client: read a
  check, list probes, upload a check's script, change enabled/frequency/probes.
  Every write is read → merge → `POST /check/{id}` with the whole body back, so
  what it reads must round-trip: `labels` is `[{name, value}]` on the wire, and
  a map (the natural guess) is a `400` that rejects the entire request — which
  reads to the operator as "Could not update targets" / "Could not complete" on
  every panel action at once. The module header lists the rest of the quirks
  (`/probe` singular, `POST` only, base64 script).
- `voni/scripts/generate-affiliate-k6.mts` →
  `voni/scripts/affiliate-click-check.k6.js` — the generated Grafana check
  script (the writer; the template lives in `check-script.ts`).
- `voni/scripts/upload-affiliate-check.mts` — `npm run affiliate:upload`:
  injects `EMAIL_CLICK_REPORT_SECRET` into the script in memory, posts it to
  the check, reads it back and verifies the hash and every untouched field.
  Helpers in `voni/scripts/lib/affiliate-check.ts`; tested by
  `voni/scripts/upload-affiliate-check.test.ts`.

Related records: [ADR-0015](../adr/0015-browser-sources-over-one-target-list.md)
records why sources are independent and targets are shared, and why the
edge-worker pool was retired. [Load-testing `/email`](load-testing.md) says what
each source proves and what a load test cannot. The exit layer has its own
[operator runbook](tuxler-exit-pool.md) and [baseline record](tuxler-exit-baseline.md).
