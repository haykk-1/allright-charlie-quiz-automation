import { test, expect } from '@playwright/test';
import { observe } from '../src/outcome/observer';
import { readScreen, actionable, primaryCta } from '../src/quiz/screen';

const START = process.env.QUIZ_PATH ?? '/uk/app/sign-up/long/charlie/age-range';

/**
 * Side-effect-free guardrail — safe to run on every pull request.
 *
 * It loads the first screen only, so it creates no user and books no lesson,
 * and it finishes in seconds. What it protects is the small set of contracts
 * the resilient suite depends on. When one of these breaks, the full run stops
 * being able to drive the funnel at all, and this test says so in seconds
 * instead of leaving a scheduled job to fail confusingly hours later.
 */
test.describe('funnel contracts (no side effects)', () => {
  test('the quiz entry point is reachable and drivable', async ({ page, context }) => {
    const obs = await observe(context);

    const response = await page.goto(START, { waitUntil: 'domcontentloaded' });
    expect(response?.status(), 'quiz entry point did not return 2xx').toBeLessThan(400);
    await page.waitForTimeout(3000);

    const screen = await readScreen(page);

    // `data-step-name` is how every screen is identified. Without it the driver
    // cannot tell one screen from the next or detect that it has advanced.
    expect(screen.stepName, 'no [data-step-name] — the driver loses all screen identity').toBeTruthy();

    // A screen the user can actually act on.
    expect(actionable(screen).length, 'first screen exposes no usable controls').toBeGreaterThan(0);
    expect(primaryCta(screen), 'no primary control could be identified').not.toBeNull();

    // The progress counter is the cheapest signal of how long the current
    // variant is; losing it is not fatal, so warn rather than fail.
    if (!screen.progress) console.warn('NOTE: progress counter ("1 / 21") is gone from this variant.');
  });

  test('the funnel emits its own step telemetry', async ({ page, context }) => {
    const obs = await observe(context);

    await page.goto(START, { waitUntil: 'domcontentloaded' });
    await expect
      .poll(() => obs.funnel.length, { message: 'no FRONTEND_REGISTER_FUNNEL events', timeout: 20_000 })
      .toBeGreaterThan(0);

    const first = obs.funnel[0];
    // This event is the variant-independent record of which step a user saw,
    // and marketing attribution is built on it. Asserting its shape protects
    // both this suite and the analytics that decide where ad spend goes.
    expect(first.eventName, 'funnel event carries no step name').toBeTruthy();
    expect(first.state).toBe('WATCHED');
    expect(first.funnelType, 'funnel identity changed — check the A/B setup').toBe('long');
    expect(first.target).toBe('vcharlie');
    expect(typeof first.fragment).toBe('number');
  });

  test('no ad-network beacons escape from a test run', async ({ page, context }) => {
    // Synthetic conversions in the ad platforms would corrupt the attribution
    // and audience data that real acquisition spend is optimised against.
    const obs = await observe(context);
    await page.goto(START, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);
    expect(obs.blockedBeacons, 'expected the tracker blocklist to be doing work').toBeGreaterThan(0);
  });
});
