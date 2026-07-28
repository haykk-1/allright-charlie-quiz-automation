import type { Persona } from './persona';
import type { Screen } from './screen';

export type Action =
  | { kind: 'fill'; fieldIndex: number; value: string; why: string }
  | { kind: 'click'; controlIndex: number; label: string; why: string }
  | { kind: 'finished'; why: string };

export interface DecisionContext {
  screen: Screen;
  persona: Persona;
  /**
   * Control labels already tried on this screen without making progress.
   * Lets a strategy pick something different instead of re-clicking a toggle —
   * on `lesson-time-select` the first controls are time-of-day filter chips,
   * and clicking one only re-renders the slot grid.
   */
  tried: Set<string>;
  /**
   * Whether this step's CTA has been observed disabled at any point. A CTA that
   * was disabled and is now enabled is the app itself confirming the current
   * selection is valid — the cleanest available "you may proceed" signal.
   */
  ctaEverDisabled: boolean;
  /**
   * Field indices this run has already typed into on this step. Tracked
   * explicitly because "is it empty?" is not a reliable proxy for "does it need
   * input?" — the phone widget pre-seeds a country code, so the field is
   * non-empty while still holding no actual number.
   */
  filledFields: Set<number>;
  /** How many consecutive decisions have failed to change the screen. */
  stalls: number;
}

/**
 * A way of deciding what to do on an unknown screen.
 *
 * Returning `null` means "no opinion" and hands over to the next strategy, so
 * cheap deterministic rules can run first and an LLM only pays for the screens
 * the rules could not crack.
 */
export interface Strategy {
  readonly name: string;
  decide(ctx: DecisionContext): Promise<Action | null>;
}
