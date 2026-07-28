import type { Page } from '@playwright/test';

/**
 * A variant-agnostic model of whatever screen the quiz is currently showing.
 *
 * The quiz is A/B tested continuously: copy, option sets, ordering and the
 * screens themselves all change. So nothing here is addressed by CSS class or
 * visible text. Classes are build-hashed (`__448bd`) and the copy is localised
 * and experiment-driven — both are guaranteed to churn.
 *
 * What we rely on instead:
 *   - `data-step-name`, the app's own identifier for the current screen
 *   - element role/type semantics (button, submit, input[type])
 *   - positional indices, captured atomically with the rest of the snapshot
 */

/** Queried identically in-page and via Playwright so `nth(i)` lines up with `controls[i]`. */
export const CONTROL_SELECTOR = 'button, [role="button"]';
export const FIELD_SELECTOR = 'input, textarea, select';

export interface Control {
  index: number;
  text: string;
  visible: boolean;
  disabled: boolean;
  isSubmit: boolean;
  width: number;
  height: number;
  top: number;
}

export interface Field {
  index: number;
  type: string;
  name: string;
  placeholder: string;
  required: boolean;
  value: string;
  visible: boolean;
}

export interface Screen {
  url: string;
  /** The app's own step id, e.g. `age-range`. Null if the attribute disappears. */
  stepName: string | null;
  progress: { current: number; total: number } | null;
  heading: string;
  controls: Control[];
  fields: Field[];
  /** Visible validation messages, so a stalled decision can see *why* it stalled. */
  errors: string[];
}

export async function readScreen(page: Page): Promise<Screen> {
  return page.evaluate(
    ([controlSel, fieldSel]) => {
      const isVisible = (el: Element) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

      const controls = [...document.querySelectorAll(controlSel)].map((el, index) => {
        const r = el.getBoundingClientRect();
        return {
          index,
          text: clean(el.textContent).slice(0, 80),
          visible: isVisible(el),
          disabled:
            el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
          isSubmit: el.getAttribute('type') === 'submit',
          width: Math.round(r.width),
          height: Math.round(r.height),
          top: Math.round(r.top),
        };
      });

      const fields = [...document.querySelectorAll(fieldSel)].map((el, index) => {
        const input = el as HTMLInputElement;
        return {
          index,
          type: clean(input.getAttribute('type')) || input.tagName.toLowerCase(),
          name: clean(input.getAttribute('name')),
          placeholder: clean(input.getAttribute('placeholder')),
          required: input.required,
          value: input.value ?? '',
          visible: isVisible(el),
        };
      });

      const progressMatch = document.body.innerText.match(/\b(\d+)\s*\/\s*(\d+)\b/);

      return {
        url: location.href,
        stepName: document.querySelector('[data-step-name]')?.getAttribute('data-step-name') ?? null,
        progress: progressMatch
          ? { current: Number(progressMatch[1]), total: Number(progressMatch[2]) }
          : null,
        heading: clean(
          document.querySelector('h1, h2, [class*="title"]')?.textContent
        ).slice(0, 120),
        controls,
        fields,
        errors: [...document.querySelectorAll('[role="alert"], [class*="error"], [class*="invalid"]')]
          .filter(isVisible)
          .map((el) => clean(el.textContent))
          .filter((t) => t.length > 0 && t.length < 200)
          .slice(0, 5),
      };
    },
    [CONTROL_SELECTOR, FIELD_SELECTOR] as const
  );
}

/**
 * Identity of what the user is currently looking at.
 *
 * `stepName` alone is not enough: some steps mutate in place (`user-info-name`
 * keeps its name but swaps in a "are you the parent or the child?" choice), and
 * a driver that only watched `stepName` would decide it was stuck and give up.
 * Folding the control set in makes in-place changes count as progress.
 */
export function signature(s: Screen): string {
  const controls = s.controls
    .filter((c) => c.visible && c.text)
    .map((c) => `${c.text}${c.disabled ? ':off' : ''}`)
    .join('|');
  const fields = s.fields.filter((f) => f.visible).map((f) => `${f.type}:${f.value ? 'set' : 'empty'}`).join('|');
  return `${s.stepName ?? s.url}::${controls}::${fields}`;
}

/** Controls a user could actually act on. Excludes the unlabelled back arrow and logo. */
export function actionable(s: Screen): Control[] {
  return s.controls.filter((c) => c.visible && c.text.length > 0);
}

/**
 * The screen's primary "go forward" control.
 *
 * Ranked by how reliable each signal proved during recon: an explicit submit
 * button first, then a wide full-bleed button, then simply the last labelled
 * control. Deliberately never matches on copy — "Далі"/"Продовжити"/"Забронювати
 * урок" are all the same role, and the words change per locale and per variant.
 */
export function primaryCta(s: Screen): Control | null {
  const candidates = actionable(s);
  if (!candidates.length) return null;
  return (
    candidates.find((c) => c.isSubmit) ??
    [...candidates].reverse().find((c) => c.width >= 250) ??
    candidates[candidates.length - 1]
  );
}

/** Selectable choices: everything actionable that is not the primary CTA. */
export function options(s: Screen): Control[] {
  const cta = primaryCta(s);
  return actionable(s).filter((c) => c.index !== cta?.index);
}
