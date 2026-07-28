import type { BrowserContext } from '@playwright/test';
import type { Observations } from './observer';
import type { Persona } from '../quiz/persona';

/**
 * What actually happened, expressed in business terms.
 *
 * Deliberately says nothing about screens. Whichever A/B variant a run drew,
 * whatever the copy said and however many steps it took, the funnel either
 * created an account and produced a trial lesson or it did not — and that is
 * the only thing worth failing a build over.
 */

export type BookingState =
  /** A trial lesson exists on the account. */
  | 'scheduled'
  /** No slot was available; the funnel took the "an admin will call you" exit. */
  | 'requested-callback'
  | 'none';

export interface OutcomeReport {
  account: {
    created: boolean;
    userId: string | null;
    /** Confirmed by re-reading the user from the API, not by watching traffic. */
    verifiedServerSide: boolean;
    phoneMatches: boolean;
    emailMatches: boolean;
    /** Registration source id; ties the account back to this funnel. */
    regFrom: number | null;
  };
  booking: {
    state: BookingState;
    scheduledLessons: number;
    lessonId: unknown;
  };
  /** Did the funnel actually get as far as offering a booking? */
  reachedBookingStep: boolean;
  stepsSeen: string[];
  problems: string[];
}

const digits = (s: unknown): string => String(s ?? '').replace(/\D/g, '');

/** Registration is the only call that mints a user; anything 2xx from it is the account. */
function findRegistration(obs: Observations) {
  return obs.api.find(
    (c) => c.method === 'POST' && /\/api\/v\d+\/users$/.test(c.path) && c.status >= 200 && c.status < 300
  );
}

export async function verifyOutcome(
  context: BrowserContext,
  obs: Observations,
  persona: Persona
): Promise<OutcomeReport> {
  const problems: string[] = [];
  const registration = findRegistration(obs);

  const registrationBody = registration?.responseBody as
    | { data?: { id?: string; attributes?: Record<string, unknown> } }
    | undefined;
  const userId = registrationBody?.data?.id ?? null;

  // Report *why* registration failed rather than just that it did — a 422 with
  // AUTH_PHONE_NOT_UNIQUE is a test-data problem, a 500 is a real regression,
  // and whoever reads the CI log should not have to open a trace to tell them apart.
  if (!registration) {
    const failed = obs.api.filter((c) => /\/users$/.test(c.path) && c.method === 'POST');
    for (const f of failed) {
      const errors = (f.responseBody as { errors?: { detail?: string; code?: string }[] })?.errors ?? [];
      problems.push(
        `registration failed: ${f.status} ${errors.map((e) => `${e.code ?? ''} ${e.detail ?? ''}`).join('; ') || '(no body)'}`
      );
    }
    if (!failed.length) problems.push('no registration request was made at all');
  }

  // Independent server-side read. The network trace proves a request was sent;
  // this proves the account is actually persisted and queryable afterwards,
  // which is the thing the business cares about.
  let attributes: Record<string, unknown> | null = null;
  let verifiedServerSide = false;
  if (userId) {
    try {
      const res = await context.request.get(`/api/v1/users/${userId}`);
      if (res.ok()) {
        const body = (await res.json()) as { data?: { attributes?: Record<string, unknown> } };
        attributes = body.data?.attributes ?? null;
        verifiedServerSide = !!attributes;
      } else {
        problems.push(`could not re-read user ${userId}: HTTP ${res.status()}`);
      }
    } catch (e) {
      problems.push(`could not re-read user ${userId}: ${String(e).split('\n')[0]}`);
    }
  }
  // Merge rather than replace. The read endpoint returns a narrower projection
  // than registration does — it omits `phone`, for one — so treating it as the
  // only source turns "this field isn't exposed here" into a false mismatch.
  // Registration supplies the submitted values; the re-read overrides with
  // whatever the server currently holds, and wins wherever both are present.
  const registered = registrationBody?.data?.attributes ?? {};
  attributes = { ...registered, ...(attributes ?? {}) };

  const scheduledLessons = Number(attributes?.['scheduled-lessons-cnt'] ?? 0);
  const lessonId = attributes?.['lesson-id'] ?? null;
  const reachedBookingStep = obs.funnel.some((f) => /lesson-time|booking|schedule/i.test(f.eventName));

  let state: BookingState = 'none';
  if (scheduledLessons > 0 || (lessonId !== null && lessonId !== undefined)) {
    state = 'scheduled';
  } else if (reachedBookingStep) {
    // The funnel offered a booking and came out the other side without one:
    // staging frequently has no free tutor slots, and the product's designed
    // fallback is to take the lead and have an admin follow up.
    state = 'requested-callback';
  }

  return {
    account: {
      created: !!registration && !!userId,
      userId,
      verifiedServerSide,
      // Compare national digits only: the API stores `380…` where we submit `+380…`.
      phoneMatches: !!attributes?.phone && digits(attributes.phone).endsWith(digits(persona.phone).slice(-9)),
      emailMatches:
        !attributes?.email || String(attributes.email).toLowerCase() === persona.email.toLowerCase(),
      regFrom: attributes?.['reg-from'] === undefined ? null : Number(attributes['reg-from']),
    },
    booking: { state, scheduledLessons, lessonId },
    reachedBookingStep,
    stepsSeen: obs.funnel.map((f) => f.eventName),
    problems,
  };
}
