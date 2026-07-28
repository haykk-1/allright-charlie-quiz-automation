import type { Action, DecisionContext, Strategy } from '../actions';
import { options, primaryCta } from '../screen';
import { valueForField } from '../persona';

/**
 * Deterministic, zero-cost solver for the interaction *shapes* the funnel uses,
 * rather than for its specific screens. Recon of the current Charlie variant
 * found four shapes, and every one of the 21 steps is an instance of one:
 *
 *   single-select  pick an option, the app auto-advances      (age-range)
 *   multi-select   pick option(s), then confirm with the CTA  (child-hobby)
 *   interstitial   informational, CTA only                    (control-schedule)
 *   form           type into field(s), then confirm           (child-name)
 *
 * A new A/B variant that adds, drops, reorders or rewords steps is still made
 * of these shapes, so it needs no change here. That is the point: the rules are
 * about *form*, and only the content varies between variants.
 */
export class HeuristicStrategy implements Strategy {
  readonly name = 'heuristic';

  /**
   * Seed for choosing between equally-plausible options.
   *
   * Branch choice can change the business outcome: on `user-info-name` the
   * funnel asks whether you are the parent or the child, and the child branch
   * ends at a "thank you" screen having created an account but never offering a
   * booking. A semantics-free rule cannot know that, so instead of always
   * taking the first option it varies by seed. A caller that fails to reach the
   * goal retries with a different seed and explores a different path — which
   * also means repeated runs naturally cover more of the variant space.
   *
   * The seed is logged so any run can be replayed exactly.
   */
  constructor(private readonly seed = 1) {}

  async decide(ctx: DecisionContext): Promise<Action | null> {
    const { screen, persona, tried, filledFields } = ctx;

    // 1. Anything typed comes first — a form's CTA usually stays disabled until
    //    its fields validate.
    for (const field of screen.fields) {
      if (!field.visible || filledFields.has(field.index)) continue;
      const value = valueForField(field, persona);
      if (!value) continue; // genuinely optional (e.g. referral code) — skip
      return {
        kind: 'fill',
        fieldIndex: field.index,
        value,
        why: `field type=${field.type} placeholder="${field.placeholder}"`,
      };
    }

    const cta = primaryCta(screen);
    const choices = options(screen).filter((c) => !c.disabled && !tried.has(c.text));

    // 2. A CTA that was disabled and is now enabled is the app confirming our
    //    selection satisfied it. Take the offer instead of clicking every
    //    remaining chip on a multi-select.
    if (cta && !cta.disabled && ctx.ctaEverDisabled && !tried.has(cta.text)) {
      return { kind: 'click', controlIndex: cta.index, label: cta.text, why: 'cta enabled after selection' };
    }

    // 3. On a form, the fields are filled, so the CTA is the way out. Options
    //    here are secondary actions — the parent-name step hides an "enter a
    //    friend's code" button that derails the run if treated as a choice.
    const hasVisibleFields = screen.fields.some((f) => f.visible);
    if (hasVisibleFields && cta && !cta.disabled && !tried.has(cta.text)) {
      return { kind: 'click', controlIndex: cta.index, label: cta.text, why: 'submit completed form' };
    }

    // 4. Otherwise this is a choice screen: take an untried option. Prominent
    //    full-width buttons are real choices; small ones are filter chips or
    //    secondary links, so they are tried last.
    if (choices.length) {
      const ranked = [...choices].sort((a, b) => prominence(b) - prominence(a));
      // Choose among the equally-prominent leaders, not blindly the first.
      const best = prominence(ranked[0]);
      const leaders = ranked.filter((c) => prominence(c) === best);
      const pick = leaders[pseudoRandom(`${this.seed}:${screen.stepName}:${tried.size}`) % leaders.length];
      return { kind: 'click', controlIndex: pick.index, label: pick.text, why: 'select option' };
    }

    // 5. Nothing left to choose — confirm and move on.
    if (cta && !cta.disabled && !tried.has(cta.text)) {
      return { kind: 'click', controlIndex: cta.index, label: cta.text, why: 'advance via cta' };
    }

    return null; // no opinion — escalate to the next strategy
  }
}

/**
 * How much this control looks like a primary choice. Derived from measured
 * geometry during recon: choices render ~292x66, filter chips ~92x32, and
 * secondary links ~193x27.
 */
/** Stable hash so a given seed always replays the same path. */
function pseudoRandom(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 100_000;
}

function prominence(c: { width: number; height: number }): number {
  if (c.width >= 250 && c.height >= 60) return 3;
  if (c.width >= 100) return 2;
  return 1;
}
