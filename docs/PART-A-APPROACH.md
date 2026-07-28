# Part A — Test coverage for a funnel that changes every week

## 0. What I found before designing anything

I drove the real staging funnel before writing the solution, because the design
depends entirely on which hooks actually exist. The findings below are what the
approach is built on — every claim here came out of a real run.

**The quiz is one long client-rendered Ember SPA.** The URL barely moves, so
nothing can be asserted from it.

**There are no test IDs on quiz controls, and class names are build-hashed**
(`__448bd`, `w-full`). Any selector built on class or DOM position is guaranteed
to break on the next build — independently of A/B tests.

**But two genuinely stable contracts do exist:**

1. **`data-step-name`** — an attribute naming the current screen (`age-range`,
   `child-hobby`, `user-info-phone`). It is the app's own screen identity.
2. **`FRONTEND_REGISTER_FUNNEL` telemetry** — the app posts an analytics event
   on every step:

   ```json
   {"event":"FRONTEND_REGISTER_FUNNEL","properties":{
     "eventName":"user-info-phone","state":"WATCHED","target":"vcharlie",
     "funnelType":"long","fragment":19,"transitionFromAnswer":"QA Parent"}}
   ```

   This is the single most valuable thing in the system. It reports which step
   the user is on, which variant they're in, the step index, and the answer that
   got them there — and **it is maintained because marketing attribution depends
   on it**, not because QA does. It will outlive any amount of UI churn.

**The business outcome is two separate API facts, not a screen:**

- `POST /api/v1/users` → creates the account (`reg-from: 76`,
  `utm_funnel: sign-up.long.charlie`). Registration is keyed on **phone**, not
  email — a duplicate returns `422 AUTH_PHONE_NOT_UNIQUE`.
- The trial lesson shows up on the user as `scheduled-lessons-cnt` / `lesson-id`.

**The funnel has two legitimate happy endings.** With a free tutor slot you book
a specific time. With no availability the funnel lands on
`/uk/app/request-gotten` — "an administrator will contact you" — which captures
the lead. Both are healthy; only "neither" is a bug. On staging the second is
common. A test that demands a booked slot would be red most mornings for a
reason that isn't a defect.

**Branch choice changes the business outcome.** On `user-info-name` the funnel
asks whether you are the parent or the child. The child branch creates an
account and then ends — it never offers a booking. A purely structural agent
cannot know that; this is exactly where semantic judgement is required.

**Every screen is one of four interaction shapes** — single-select that
auto-advances, multi-select that needs a confirm, informational interstitial,
and typed form. All 21 steps are instances of these four. That is the insight
the whole implementation rests on: *the content changes constantly, the shapes
don't.*

Three traps worth naming, all found by hitting them:

- `user-info-name` hides a secondary "enter a friend's code" button that a naive
  "click the first button" agent takes instead of the real CTA.
- `lesson-time-select` mixes time-of-day *filter chips* with actual bookable
  slots, most of which are disabled.
- The phone widget masks and validates on real keystrokes and pre-seeds a
  country code — from the CI runner's IP it defaulted to **+374 (Armenia)**, and
  the account was created with `price-country: "Armenia"`. **Geo-IP changes both
  the variant and the pricing a test sees.**

---

## 1. The governing principle

> **Assert the contract, never the screens.**

The quiz's *content* is the deliberately unstable part — that's the point of
running A/B tests. Its *contracts* are stable because other systems are built on
them: the registration API (billing, CRM), the funnel telemetry (attribution),
and the interaction grammar (the design system).

Every assertion in my suite is on a contract. Not one references a step name, a
button label, a copy string, or an ordering. That is why an experiment can
rewrite the funnel without touching the tests.

The corollary is the acceptance test for the whole strategy:

> If marketing ships a new variant with different screens in a different order,
> how many files do I edit? **The answer has to be zero.**

---

## 2. Deterministic / AI-delegated / not automated

### 2.1 Deterministic — the part that gates releases

Everything that decides pass/fail is deterministic. This is non-negotiable: a
test suite is a measuring instrument, and an instrument whose readings vary on
identical input is worthless. Concretely:

| What | Why deterministic |
|---|---|
| Account created — `POST /api/v1/users` 2xx, and the user is **re-readable afterwards** | The core business fact. Verified by re-querying the API, not by trusting the network trace or a "thank you" screen |
| The submitted phone/email are what got persisted | Catches the silent-corruption class of bug. My phone-widget bug produced a *valid-looking but different* number — a UI-only check would have called that a pass |
| Trial lesson state — `scheduled` / `requested-callback` / `none` | The second half of the outcome, read from account state |
| The funnel reached its booking step | Distinguishes "registration works but booking was never offered" from a healthy run |
| Funnel telemetry shape (`funnelType`, `target`, `fragment`) | Protects the attribution data that ad spend is optimised against |
| No ad-network beacon escapes a test run | Prevents synthetic conversions corrupting real marketing data |
| The four interaction shapes and the screen model | Pure unit-testable logic, no network |

The first four are the money path. If they're green the funnel is earning; if
they're red it isn't.

### 2.2 Delegated to an AI agent — navigation, never judgement

The split I'd defend in review:

> **The agent decides how to get through the funnel. It never decides whether
> the funnel passed.**

The oracle stays deterministic and lives in `verify.ts`. If the agent chose the
pass/fail verdict, the suite would be non-reproducible, un-reviewable, and would
fail open exactly when the model was having a bad day. That's not a test.

What the agent is genuinely good for:

1. **Unknown screens.** A brand-new step nobody has ever seen still needs a
   sensible answer. Rules handle the shape; the model handles the meaning.
2. **Semantic branch choice.** The parent-vs-child branch is the real example:
   only a model that understands *the goal is a paying parent booking a lesson*
   picks correctly. No geometric rule can.
3. **Failure triage.** The highest-value use, and the one I'd build next: when a
   run fails, classify it as *the product broke* vs *the variant changed shape*.
   That's a judgement call on unstructured evidence, made once per failure —
   perfect for an LLM, and it attacks the real cost of owning this suite, which
   is not writing tests but investigating alerts.
4. **Change reporting.** Diff this week's observed funnel graph against last
   week's and describe what moved.

Deliberately **not** delegated: the assertions, the test data, and anything on
the release-gating path.

My implementation reflects this. Heuristics run first and solve all 21 steps
unaided; the LLM is consulted only when the rules stall, and if it errors or no
API key is present the run degrades to heuristics rather than failing. The AI is
a resilience layer, not a dependency.

### 2.3 Not automated at all

Saying no here is most of the value, because in a system that changes weekly the
maintenance bill — not the writing cost — is what kills a suite.

| Not automated | Why |
|---|---|
| **Per-step assertions** ("step 4 shows these 3 options") | This is the trap the assignment is really about. It *looks* like thorough coverage and it is actually a weekly rewrite bill, and it fails on intended changes — the worst kind of red, because it trains people to ignore the suite |
| **Copy, translation, tone** | Changes constantly by design, and correctness is editorial. Content review, not test code |
| **Per-variant visual design** | Screenshot-diffing an actively A/B-tested funnel is a false-positive generator. Visual regression belongs on the stable design system, not here |
| **Whether an experiment is statistically valid** | A real risk, but it's a data-quality question answered in the warehouse, not by a browser |
| **Real SMS / email delivery, real payment capture** | Third-party, rate-limited, costly, and not the funnel's own logic. Verify our call to the provider; mock the provider |
| **Exploratory and UX judgement** | "Is this quiz confusing?" is a human question. Automation frees people up for it — it doesn't answer it |

---

## 3. How this survives A/B changes without rewrites

Four layers, each absorbing a different kind of change.

**1. Address by role, not by selector.** The screen model reads only
`data-step-name`, element roles/types, geometry, and enabled state. Copy and
classes are never matched. A reworded button is invisible to the tests.

**2. Solve shapes, not screens.** The heuristics encode the four interaction
shapes. A new screen that is a multi-select is already handled the day it ships,
because it isn't a new *kind* of thing.

**3. Progress is measured, never assumed.** After each action the driver
re-reads the screen and asks one question: *did anything change?* If not, that
control is marked tried and it picks something else. This is what lets it work
through filter chips to find a real slot without knowing what a chip is. There
is no expected step list to fall out of sync — insertions, deletions and
reorderings are all just different paths through the same loop.

**4. Assert outcomes, not journeys.** Two runs can take completely different
routes and both be correct, because the assertion is "an account exists and a
trial was produced."

Concrete evidence this works: my final runs took the **21-step path on both
desktop Chromium and mobile WebKit, on a random seed**, choosing different
hobbies and different answers each time, and both passed against the same
unchanged assertions.

Two smaller pieces of the same idea: the seed that breaks ties between
equally-plausible options is logged and overridable, so a failure is replayable
exactly while repeated runs still explore different branches; and the test data
is generated per run, because registration is phone-unique.

**What still requires a human.** If the funnel gains a genuinely new *shape* —
a drag-to-rank, a canvas, a calendar widget — the heuristics won't have a rule.
The system is designed to fail loudly and diagnosably there: the driver reports
`no-strategy-opinion` with the exact screen it couldn't solve. That's a
half-hour of adding one rule, not a rewrite, and the LLM layer often covers the
gap in the meantime. I'd rather have an honest stop than a clever guess.

---

## 4. CI/CD integration

**The load-bearing observation: the funnel changes without a code deploy.**
Variants are flipped in an experimentation tool, and tutor availability shifts
hourly. A PR-triggered pipeline is therefore *structurally incapable* of
catching most of what breaks this funnel — by the time a PR runs, the thing that
broke it already shipped. So I treat this as **production monitoring with a CI
gate attached**, not as a test suite that happens to run in CI.

| Trigger | What runs | Why |
|---|---|---|
| **Every PR** | Contract specs + unit tests. ~20s, **zero side effects** | Fast gate. Catches the "someone deleted `data-step-name`" class of break before merge. Cheap enough that nobody argues about it |
| **Post-deploy to staging** | Full outcome run, Chromium + mobile | The real gate. ~2 min. Blocks promotion |
| **Scheduled, every 30 min on staging** | Full outcome run | The primary detector. Catches variant flips and environment drift that no deploy triggered |
| **On experiment config change** (webhook from the A/B tool) | Full outcome run | Directly targets the highest-risk event. If the tool can't emit a webhook, the scheduled run covers it with more delay |
| **Production canary, hourly** | Full run, flagged test identity, alerting to the on-call channel | This is where the money actually is. Needs the guardrails in §5 and explicit sign-off — I would not turn it on unilaterally |
| **Nightly** | Multi-seed sweep (5–10 runs) | Explores several branches; surfaces a variant that's broken on one path only |

**Rationale for the split:** PR runs must be side-effect free or people will
disable them, which is exactly why I separated the contract specs — they load
one screen and assert the hooks the rest of the suite needs. The full run creates
real records, so it is deliberately *not* on every PR: cost and data pollution
scale with commit volume, and it wouldn't catch the no-deploy failures anyway.

**Alerting.** Paid traffic makes silence expensive: the failure mode in the
brief is "the issue may go unnoticed for some time." So the scheduled job pages
on **two consecutive failures** (one absorbs a transient), and separately reports
a **slow-burn signal** — if `requested-callback` is 100% for 24h, booking may be
quietly broken rather than merely unavailable. That distinction is invisible to
a pass/fail check and is the kind of thing that goes unnoticed for weeks.

Retries are capped at 1 in CI, deliberately: each retry is another real account.

---

## 5. Risks and limitations

Honestly stated, including where my own solution is weak.

**Test data pollution.** Every full run creates a real user and a real lead —
which likely flows to CRM and an admin queue. My runs created ~10 accounts on
staging (IDs 852631–852646). This is the biggest operational cost and it
compounds. Mitigations: identities are prefixed `QA Parent` /
`qa.automation.*@allright-qa.test`; I'd want a dedicated `reg-from` or tag so
these are filterable and excludable from funnel metrics, plus a scheduled
cleanup job. **This needs a product decision, not just a test change.**

**Marketing data integrity.** Test traffic would otherwise fire real conversion
pixels. I block the ad networks and answer the app's own telemetry locally, and
I assert that the blocking works. But this must be re-verified whenever a new
tracker is added — a new pixel would silently start receiving synthetic
conversions. This risk is much sharper in production.

**Availability makes the outcome non-deterministic.** The strongest assertion —
a confirmed booking — can't be made reliably on staging, because slots often
don't exist. I handle it by treating both terminal states as valid and reporting
which occurred, with `REQUIRE_BOOKING=1` to demand the real thing where
availability is guaranteed. It's the honest treatment, but it does mean the
default assertion is weaker than I'd like. A seeded always-available test tutor
would fix this properly and is what I'd ask for.

**The agent optimises for completion, not realism.** It answers to finish, not
as a real parent would. So it validates *mechanical* reachability, not that the
funnel is persuasive or that a realistic user could complete it. Conversion
quality is a different question and this doesn't answer it.

**A green run does not mean the funnel is healthy.** It means one path works.
It says nothing about conversion rate, load, or the other variants — the nightly
seed sweep only partially mitigates this.

**Geo-dependence.** The CI runner's IP determined the phone country default and
put the account on Armenian pricing. A suite run from one region may not exercise
the variant real users see. Worth pinning deliberately.

**Phone-space collisions.** Random Ukrainian mobile numbers could collide with a
real staging user, and the space isn't infinite over years of runs. The 422 is
detected and reported clearly rather than surfacing as a confusing UI failure,
but a reserved test range would be better.

**LLM layer.** Costs money, adds latency, non-deterministic, and could pick a
weird path. Contained by making it strictly a fallback, capping it to stalled
screens, and having it degrade to heuristics on any error — but its decisions
are less reviewable than a rule.

**Not covered:** payments, SMS/email delivery, the tutor's side of the lesson,
accessibility, performance, and the correctness of A/B assignment itself.

---

## 6. Questions I'd want answered

1. **Is there a test-tutor with guaranteed availability on staging?** This is
   the highest-value one — it upgrades the central assertion from "a lead was
   captured" to "a lesson was booked."
2. **How should test accounts be marked and cleaned up?** Is there an existing
   convention, and do these already pollute funnel dashboards?
3. **Can the experimentation platform emit a webhook on variant change?** That
   enables the highest-signal CI trigger.
4. **Is there a reserved phone/email range for automation?**
5. **Should this run against production?** That's where the paid traffic is, and
   it's also where the data-pollution risk is real. It needs a deliberate
   decision.
6. **Is `FRONTEND_REGISTER_FUNNEL` a contract I can depend on?** I've built the
   step-level observability on it. If it's considered internal and free to
   change, I'd want that flagged.
7. **Which variants are live right now, and is there a list?** I've almost
   certainly only exercised a subset.
