import { test, expect } from '@playwright/test';
import { driveQuiz } from '../src/quiz/driver';
import { makePersona } from '../src/quiz/persona';
import { HeuristicStrategy } from '../src/quiz/strategies/heuristic';
import { LlmStrategy } from '../src/quiz/strategies/llm';
import { observe } from '../src/outcome/observer';
import { verifyOutcome } from '../src/outcome/verify';

const START = process.env.QUIZ_PATH ?? '/uk/app/sign-up/long/charlie/age-range';

/**
 * The one test that matters: does the money path still work?
 *
 * It asserts a business outcome, never a screen. No step is named, no copy is
 * matched and no ordering is assumed — so an A/B variant that rewrites, adds,
 * removes or reorders screens changes the path this run takes and nothing else.
 * It fails only when the funnel genuinely stops producing accounts or lessons.
 *
 * Side effects: one real user and (given availability) one real trial booking on
 * staging per run.
 */
test('completing the Charlie quiz creates an account and a trial lesson', async ({ page, context }, testInfo) => {
  // The seed decides which branch is taken where the rules see a tie. It is
  // logged and overridable so any run can be replayed exactly.
  const seed = Number(process.env.SEED ?? Math.floor(Math.random() * 1000));
  const persona = makePersona();
  const llm = new LlmStrategy();

  testInfo.annotations.push(
    { type: 'seed', description: String(seed) },
    { type: 'phone', description: persona.phone },
    { type: 'email', description: persona.email },
    { type: 'strategies', description: llm.enabled ? 'heuristic + llm' : 'heuristic only (no ANTHROPIC_API_KEY)' }
  );

  const obs = await observe(context);

  await page.goto(START, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  const registered = () =>
    obs.api.some((c) => c.method === 'POST' && /\/users$/.test(c.path) && c.status < 300);
  const booked = () =>
    obs.api.some((c) => /lesson|booking|schedule/i.test(c.path) && c.method !== 'GET' && c.status < 300);

  const result = await driveQuiz(page, {
    persona,
    strategies: [new HeuristicStrategy(seed), llm],
    // Stop the moment the business outcome exists — there is no value in
    // clicking through upsell screens after the lesson is booked.
    isComplete: () => registered() && booked(),
    onEntry: (e) =>
      console.log(
        `[${String(e.iteration).padStart(2)}] ${(e.stepName ?? '?').padEnd(22)} ${e.progress.padEnd(6)} ` +
          `${e.advanced ? '->' : '..'} ${e.action}${e.errors ? `  ERRORS: ${e.errors.join(' | ')}` : ''}`
      ),
  });

  const outcome = await verifyOutcome(context, obs, persona);

  await testInfo.attach('journal.json', {
    body: JSON.stringify({ seed, persona, result, outcome, funnel: obs.funnel }, null, 2),
    contentType: 'application/json',
  });

  console.log(`\npath taken (${result.stepsVisited.length} steps): ${result.stepsVisited.join(' > ')}`);
  console.log(`stopped because: ${result.stoppedBecause}`);
  console.log(`outcome: ${JSON.stringify(outcome, null, 2)}`);

  // --- account ---------------------------------------------------------
  expect(outcome.problems, `funnel reported problems: ${outcome.problems.join('; ')}`).toEqual([]);
  expect(outcome.account.created, 'no account was created by the quiz').toBe(true);
  expect(outcome.account.userId).toBeTruthy();
  expect(
    outcome.account.verifiedServerSide,
    'the account could not be read back from the API after registration'
  ).toBe(true);
  expect(outcome.account.phoneMatches, 'the created account has a different phone than we submitted').toBe(true);
  expect(outcome.account.emailMatches, 'the created account has a different email than we submitted').toBe(true);

  // --- trial lesson ----------------------------------------------------
  expect(
    outcome.reachedBookingStep,
    'the funnel never offered a booking step — registration alone is not the product'
  ).toBe(true);

  // Staging frequently has no free tutor slots, and the product's designed
  // response is to capture the lead for an admin to follow up. That is a
  // healthy funnel, so it passes by default — but it is a different outcome
  // from a confirmed booking and is never silently conflated with one.
  // Set REQUIRE_BOOKING=1 where availability is guaranteed to demand the real thing.
  if (process.env.REQUIRE_BOOKING === '1') {
    expect(outcome.booking.state, 'no trial lesson was scheduled').toBe('scheduled');
  } else {
    expect(
      outcome.booking.state,
      'the funnel produced neither a booked lesson nor a callback request'
    ).not.toBe('none');
    if (outcome.booking.state === 'requested-callback') {
      console.warn('NOTE: no slot was available; funnel took the admin-callback path.');
    }
  }
});
