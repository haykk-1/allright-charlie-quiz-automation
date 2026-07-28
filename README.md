# Allright — Charlie registration quiz automation

Resilient test coverage for the Charlie sign-up quiz on staging: an agent that
completes the quiz by **any available path**, and a verification of the
**business outcome** (account created + trial lesson) that doesn't depend on
which A/B variant it drew or which steps that variant contains.

**The written approach is [`docs/PART-A-APPROACH.md`](docs/PART-A-APPROACH.md)** —
that's Part A, and it's the main document.

This covers both Part B options: the driver is the AI-capable agent (option 2),
and the assertions are the variant-independent outcome check (option 1). They
belong together — an outcome check needs something to drive the funnel, and an
agent needs a real oracle.

---

## Running it

```bash
npm install
npm run setup          # downloads Chromium + WebKit

npm run test:contract  # ~20s, NO side effects — safe anywhere
npm run test:outcome   # ~2 min, CREATES A REAL USER on staging
npm test               # everything, both browser profiles
npm run report         # HTML report with traces
```

No API key is required. The agent solves the funnel with deterministic
heuristics; setting `ANTHROPIC_API_KEY` adds an LLM fallback for screens the
rules can't crack (see [Part A §2.2](docs/PART-A-APPROACH.md)).

| Env var | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | unset | Enables the LLM fallback strategy |
| `SEED` | random | Replays an exact path; the seed used is logged and attached to every run |
| `REQUIRE_BOOKING` | unset | `1` demands a *confirmed* booking rather than accepting the callback fallback |
| `BASE_URL` | `https://stage.allright.com` | Target environment |
| `QA_PHONE` / `QA_EMAIL` | generated | Pin the test identity |

### ⚠️ Side effects

`test:outcome` completes the real funnel: it **creates a real user account and a
real lead** on staging each run. `test:contract` loads one screen and creates
nothing — that's the one to wire into every PR.

My development runs created roughly a dozen accounts, IDs **852631–852648**, named
`QA Parent` with `qa.automation.*@allright-qa.test` addresses and Ukrainian
`+380` numbers. They can be deleted.

Test runs never reach the ad networks: Google/Meta/TikTok beacons are blocked and
the app's own funnel telemetry is captured and answered locally, so no synthetic
conversions enter marketing data. `test:contract` asserts that this blocking
still works.

---

## How it works

```
src/quiz/
  screen.ts       Reads the page into a semantic model — roles, geometry and
                  data-step-name. Never CSS classes (they're build-hashed) and
                  never copy (it's A/B tested).
  driver.ts       The loop: read → decide → act → did anything change?
                  No page objects, no step list, no expected ordering.
  persona.ts      Per-run identity. Registration is phone-unique (422 on reuse).
  strategies/
    heuristic.ts  Solves the four interaction shapes the funnel is built from.
                  Deterministic, free, handles all 21 steps unaided.
    llm.ts        Goal-aware fallback for screens the rules stall on. Optional.
src/outcome/
  observer.ts     Records the funnel telemetry + API mutations; blocks ad pixels.
  verify.ts       Turns a run into a business verdict, re-reading the account
                  from the API rather than trusting the UI or the network trace.
tests/
  funnel-contract.spec.ts   Side-effect-free guardrails. Every PR.
  quiz-outcome.spec.ts      The money path. Post-deploy + scheduled.
```

The design rests on one observation from driving the real funnel: **content
changes constantly, interaction shapes don't.** Every one of the 21 steps is a
single-select, a multi-select, an interstitial, or a form. Solve the four shapes
and new or reordered screens need no test change.

Two stable hooks make it possible — `data-step-name` for screen identity, and
the app's own `FRONTEND_REGISTER_FUNNEL` analytics event, which reports the
current step and variant and is maintained because ad attribution depends on it.
Full findings in [Part A §0](docs/PART-A-APPROACH.md).

**Verified:** the same unchanged assertions pass on desktop Chromium and mobile
WebKit, on random seeds, taking different answer paths each run.

---

## Assumptions

- **Staging side effects are acceptable** — the brief says so explicitly. I still
  kept the PR-gating specs side-effect free, because a suite people disable is
  worth nothing.
- **Both terminal states are healthy.** With a free slot the funnel books a time;
  with none it lands on `/uk/app/request-gotten` ("an admin will contact you") and
  captures the lead. On staging the second is common, so demanding a confirmed
  booking would be red most mornings for a non-defect. The test accepts both,
  **reports which happened**, and never conflates them. `REQUIRE_BOOKING=1`
  enforces the strict version.
- **`FRONTEND_REGISTER_FUNNEL` is dependable.** Step-level observability is built
  on it. Question 6 below.
- **The account API is readable with the session the quiz establishes.** Used to
  verify the account server-side after registration.
- **Random `+380` numbers are safe to mint.** Registration is phone-keyed;
  collisions surface as a clear `AUTH_PHONE_NOT_UNIQUE` report, not a confusing
  UI failure.
- **Geo affects results.** From this runner the phone widget defaulted to +374
  and the account landed on Armenian pricing — worth pinning deliberately in CI.

---

## What I'd do with more time

Roughly in the order I'd pick them up:

1. **A guaranteed-availability test tutor.** The single highest-value change: it
   upgrades the central assertion from "a lead was captured" to "a lesson was
   booked." Everything else is secondary to this.
2. **LLM-based failure triage** — classify each failure as *the product broke*
   vs *the variant changed shape*. The real cost of owning this suite is
   investigating alerts, not writing tests, and that's the piece that attacks it.
3. **Backtracking on dead ends.** The parent/child branch shows some paths
   register an account but never offer a booking. Today a bad branch is handled
   by re-running with a different seed; the driver should instead detect the
   dead end, back up, and take the other branch within one run.
4. **Test-data lifecycle** — a tag or dedicated `reg-from` for automation
   accounts, exclusion from funnel dashboards, and a cleanup job.
5. **Unit tests for the strategy layer.** The screen model and heuristics are
   pure functions over fixtures; they deserve fast tests independent of the
   network. Right now they're only covered end-to-end.
6. **A funnel-shape report** — persist the observed step graph per run and diff
   it over time, turning variant changes into visible information instead of
   surprises.
7. **The slow-burn alert** described in Part A §4: 100% `requested-callback` for
   24h probably means booking is quietly broken, not merely unavailable. A
   pass/fail check can't see that.
8. Accessibility and performance checks on the funnel, which this doesn't touch.

---

## Questions

Full list in [Part A §6](docs/PART-A-APPROACH.md); the ones that would change
the design:

1. **Is there a test tutor with guaranteed staging availability?** Blocks the
   strongest assertion.
2. **How should automation accounts be marked and cleaned up** — and do they
   currently pollute funnel dashboards?
3. **Can the experimentation platform emit a webhook on variant change?** That's
   the highest-signal CI trigger, because the funnel changes *without a deploy* —
   which is exactly why PR-triggered testing can't be the primary safety net.
4. **Should this run against production?** That's where the paid traffic is, and
   also where the data-pollution risk becomes real. A deliberate decision, not
   mine to make unilaterally.
5. **Is `FRONTEND_REGISTER_FUNNEL` a contract I can depend on,** or internal and
   free to change?
