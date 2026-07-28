import Anthropic from '@anthropic-ai/sdk';
import type { Action, DecisionContext, Strategy } from '../actions';
import { actionable } from '../screen';

/**
 * Goal-aware fallback for screens the deterministic rules cannot crack.
 *
 * The heuristic strategy is deliberately semantics-free — it reasons about the
 * *shape* of a screen, never its meaning. That is what makes it survive A/B
 * changes, and it is also its ceiling: on `user-info-name` the funnel asks
 * whether you are the parent or the child, and only the parent branch goes on
 * to offer a booking. No rule about button geometry can know that.
 *
 * This strategy is handed the same structured screen model plus the run's
 * actual goal, and picks the option a real paying parent would. It is
 * intentionally the *second* strategy: it costs money and adds latency, so it
 * only runs on the handful of screens that stall the rules. Without an API key
 * it disables itself and the run proceeds on heuristics alone.
 */

const MODEL = process.env.ANTHROPIC_MODEL ?? 'claude-opus-5';

const GOAL = `Complete a children's English-school sign-up quiz so that a real
parent account is created AND a free trial lesson gets booked. Prefer answers a
genuine paying parent of a young child would give. When a screen offers a
branch, choose the one that leads towards booking a lesson.`;

/** Structured output: exactly one action, no prose to parse out. */
const ACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reasoning: { type: 'string', description: 'One short sentence on why.' },
    action: { type: 'string', enum: ['click', 'fill'] },
    index: {
      type: 'integer',
      description: 'controlIndex when clicking, fieldIndex when filling.',
    },
    value: { type: 'string', description: 'Text to type; empty string when clicking.' },
  },
  required: ['reasoning', 'action', 'index', 'value'],
} as const;

interface LlmChoice {
  reasoning: string;
  action: 'click' | 'fill';
  index: number;
  value: string;
}

export class LlmStrategy implements Strategy {
  readonly name = 'llm';
  private readonly client: Anthropic | null;

  constructor(apiKey = process.env.ANTHROPIC_API_KEY) {
    this.client = apiKey ? new Anthropic({ apiKey }) : null;
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  async decide(ctx: DecisionContext): Promise<Action | null> {
    if (!this.client) return null;

    const { screen, persona, tried } = ctx;
    // Send the semantic model, not raw HTML: it is a fraction of the tokens and
    // it keeps the model reasoning about choices rather than about markup.
    const view = {
      step: screen.stepName,
      progress: screen.progress,
      heading: screen.heading,
      validationErrors: screen.errors,
      alreadyTriedWithoutProgress: [...tried],
      controls: actionable(screen).map((c) => ({
        controlIndex: c.index,
        label: c.text,
        disabled: c.disabled,
      })),
      fields: screen.fields
        .filter((f) => f.visible)
        .map((f) => ({
          fieldIndex: f.index,
          type: f.type,
          placeholder: f.placeholder,
          currentValue: f.value,
        })),
      identity: { parentName: persona.parentName, childName: persona.childName, phone: persona.phone, email: persona.email },
    };

    try {
      const response = await this.client.messages.create({
        model: MODEL,
        max_tokens: 1024,
        system: `You drive a browser through a sign-up funnel. Goal:\n${GOAL}\n\nReturn exactly one next action. Never pick a disabled control, and never repeat something listed in alreadyTriedWithoutProgress.`,
        output_config: {
          // The decision is small and latency-sensitive; depth is not the constraint.
          effort: 'low',
          format: { type: 'json_schema', schema: ACTION_SCHEMA },
        },
        messages: [{ role: 'user', content: JSON.stringify(view) }],
      });

      if (response.stop_reason === 'refusal') return null;

      const text = response.content.find((b) => b.type === 'text');
      if (!text || text.type !== 'text') return null;
      const choice = JSON.parse(text.text) as LlmChoice;

      if (choice.action === 'fill') {
        return {
          kind: 'fill',
          fieldIndex: choice.index,
          value: choice.value,
          why: `llm: ${choice.reasoning}`,
        };
      }
      const label = actionable(screen).find((c) => c.index === choice.index)?.text ?? `#${choice.index}`;
      return {
        kind: 'click',
        controlIndex: choice.index,
        label,
        why: `llm: ${choice.reasoning}`,
      };
    } catch (e) {
      // A failure here must never fail the test — the run degrades to
      // heuristics rather than reporting a false product regression.
      console.warn(`[llm] falling back to heuristics: ${String(e).split('\n')[0]}`);
      return null;
    }
  }
}
