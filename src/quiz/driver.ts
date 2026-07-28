import type { Page } from '@playwright/test';
import type { Action, Strategy } from './actions';
import type { Persona } from './persona';
import { CONTROL_SELECTOR, FIELD_SELECTOR, primaryCta, readScreen, signature, type Screen } from './screen';

export interface JournalEntry {
  iteration: number;
  stepName: string | null;
  progress: string;
  strategy: string;
  action: string;
  advanced: boolean;
  /** Validation messages visible after a decision that failed to advance. */
  errors?: string[];
}

export interface DriveOptions {
  persona: Persona;
  strategies: Strategy[];
  /** Stop as soon as the business outcome is observed, regardless of screens left. */
  isComplete: () => boolean;
  maxIterations?: number;
  /** Consecutive no-progress decisions tolerated before giving up. */
  maxStalls?: number;
  onEntry?: (entry: JournalEntry) => void;
}

export interface DriveResult {
  completed: boolean;
  journal: JournalEntry[];
  stepsVisited: string[];
  finalScreen: Screen;
  stoppedBecause: 'complete' | 'no-strategy-opinion' | 'stalled' | 'max-iterations';
}

/** Per-step memory. Keyed by step name so it survives in-place screen mutations. */
interface StepMemory {
  tried: Set<string>;
  ctaEverDisabled: boolean;
  filledFields: Set<number>;
  /** Bounded "forget what I tried and start this screen over" attempts. */
  resets: number;
}

/**
 * Walks the quiz to completion without knowing what the quiz contains.
 *
 * There is no page object, no step list and no expected ordering here — those
 * are exactly the things A/B tests change. The loop only ever asks: what is on
 * screen, what can I do, did it move? A variant that inserts, removes or
 * reorders screens changes the path this takes and nothing else.
 */
export async function driveQuiz(page: Page, opts: DriveOptions): Promise<DriveResult> {
  const { persona, strategies, isComplete } = opts;
  const maxIterations = opts.maxIterations ?? 80;
  const maxStalls = opts.maxStalls ?? 12;

  const journal: JournalEntry[] = [];
  const stepsVisited: string[] = [];
  const memory = new Map<string, StepMemory>();

  let stalls = 0;
  let stoppedBecause: DriveResult['stoppedBecause'] = 'max-iterations';
  let screen = await readScreen(page);

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    if (isComplete()) {
      stoppedBecause = 'complete';
      break;
    }

    screen = await waitForContent(page);
    const stepKey = screen.stepName ?? screen.url;
    if (stepsVisited[stepsVisited.length - 1] !== stepKey) stepsVisited.push(stepKey);

    const mem =
      memory.get(stepKey) ??
      { tried: new Set<string>(), ctaEverDisabled: false, filledFields: new Set<number>(), resets: 0 };
    memory.set(stepKey, mem);
    const cta = primaryCta(screen);
    if (cta?.disabled) mem.ctaEverDisabled = true;

    const before = signature(screen);

    let action: Action | null = null;
    let decidedBy = '';
    for (const strategy of strategies) {
      action = await strategy.decide({
        screen,
        persona,
        tried: mem.tried,
        ctaEverDisabled: mem.ctaEverDisabled,
        filledFields: mem.filledFields,
        stalls,
      });
      if (action) {
        decidedBy = strategy.name;
        break;
      }
    }

    if (!action) {
      // Out of ideas on this screen. Before giving up, forget what we tried and
      // start it over: a step can be re-entered with its widgets remounted and
      // their validation state cleared (the phone step does this after
      // registering), which leaves stale "already tried" memory blocking the
      // only correct action. Bounded, so a genuinely dead screen still fails.
      if (mem.resets < 2) {
        mem.resets += 1;
        mem.tried.clear();
        mem.filledFields.clear();
        await page.waitForTimeout(1000);
        continue;
      }
      stoppedBecause = 'no-strategy-opinion';
      break;
    }
    if (action.kind === 'finished') {
      stoppedBecause = 'complete';
      break;
    }

    // A click that fails to move the screen is information, not an error: mark
    // the control tried so the next decision picks something else. This is what
    // lets the driver work through filter chips to reach a real time slot.
    if (action.kind === 'click') mem.tried.add(action.label);
    if (action.kind === 'fill') mem.filledFields.add(action.fieldIndex);

    await applyAction(page, action);
    const advanced = await waitForChange(page, before);
    const errors = advanced ? undefined : (await readScreen(page)).errors;

    journal.push({
      errors: errors?.length ? errors : undefined,
      iteration,
      stepName: screen.stepName,
      progress: screen.progress ? `${screen.progress.current}/${screen.progress.total}` : '',
      strategy: decidedBy,
      action:
        action.kind === 'fill'
          ? `fill[${action.fieldIndex}]="${action.value}" (${action.why})`
          : `click "${action.label}" (${action.why})`,
      advanced,
    });
    opts.onEntry?.(journal[journal.length - 1]);

    stalls = advanced ? 0 : stalls + 1;
    if (stalls >= maxStalls) {
      stoppedBecause = 'stalled';
      break;
    }
  }

  if (isComplete()) stoppedBecause = 'complete';

  return {
    completed: isComplete(),
    journal,
    stepsVisited,
    finalScreen: await readScreen(page),
    stoppedBecause,
  };
}

async function applyAction(page: Page, action: Action): Promise<void> {
  if (action.kind === 'fill') {
    const field = page.locator(FIELD_SELECTOR).nth(action.fieldIndex);
    const type = await field.getAttribute('type');
    if (type === 'tel') {
      await fillPhone(field, action.value, (await field.getAttribute('placeholder')) ?? '');
    } else {
      await field.fill(action.value);
    }
    return;
  }
  if (action.kind === 'click') {
    await page.locator(CONTROL_SELECTOR).nth(action.controlIndex).click({ timeout: 10_000 });
  }
}

/**
 * Read the screen, giving an in-flight render time to produce something to act
 * on. A screen with no controls and no fields is almost always mid-transition —
 * the funnel shows an interstitial ("Дяĸуємо!") while it loads the next step —
 * and treating that as "nothing to do" would abandon the run one screen from
 * the finish line.
 */
async function waitForContent(page: Page, timeoutMs = 20_000): Promise<Screen> {
  const deadline = Date.now() + timeoutMs;
  let screen = await readScreen(page);
  while (Date.now() < deadline) {
    const hasSomething =
      screen.controls.some((c) => c.visible && c.text) || screen.fields.some((f) => f.visible);
    if (hasSomething) break;
    await page.waitForTimeout(500);
    screen = await readScreen(page);
  }
  return screen;
}

/**
 * Type a phone number into an international phone widget.
 *
 * Two things make this harder than `fill()`:
 *  - the widget masks and validates on real key events, so assigning `value`
 *    leaves its internal state empty and the CTA disabled forever;
 *  - it pre-seeds a dial code, which varies with the environment's geo (recon
 *    saw both +374 and +380). Typing a full E.164 number on top of a matching
 *    dial code double-prefixes it and silently produces a different number.
 *
 * So: type only the national part when the widget's dial code already matches,
 * then read the value back and fall back to the full form if the digits did not
 * land. Verifying rather than assuming keeps this correct whichever geo the CI
 * runner happens to sit in.
 */
async function fillPhone(
  field: ReturnType<Page['locator']>,
  e164: string,
  placeholder: string
): Promise<void> {
  const onlyDigits = (s: string) => s.replace(/\D/g, '');
  const want = onlyDigits(e164);
  const dialCode = placeholder.match(/^\+(\d{1,4})/)?.[1];
  const national = dialCode && want.startsWith(dialCode) ? want.slice(dialCode.length) : null;

  for (const candidate of [national, e164].filter((v): v is string => !!v)) {
    await field.click();
    await field.press('ControlOrMeta+a');
    await field.press('Backspace');
    await field.pressSequentially(candidate, { delay: 50 });
    if (onlyDigits(await field.inputValue()) === want) return;
  }
}

/** Poll until the screen signature changes, i.e. the action had a visible effect. */
async function waitForChange(page: Page, before: string, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(250);
    try {
      if (signature(await readScreen(page)) !== before) {
        await page.waitForTimeout(400); // let the transition settle
        return true;
      }
    } catch {
      /* mid-navigation; try again */
    }
  }
  return false;
}
