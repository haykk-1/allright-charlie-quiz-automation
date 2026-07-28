import { randomBytes } from 'node:crypto';

/**
 * The identity a run registers with.
 *
 * Registration is keyed on phone — the API rejects duplicates with
 * `AUTH_PHONE_NOT_UNIQUE` (422) — so every run must mint a fresh number.
 * Everything is prefixed so a human browsing staging data can tell at a glance
 * that these rows came from automation.
 */
export interface Persona {
  runId: string;
  parentName: string;
  childName: string;
  /** E.164, e.g. +380501234567 */
  phone: string;
  email: string;
}

const digits = (n: number): string => {
  const buf = randomBytes(n);
  return [...buf].map((b) => (b % 10).toString()).join('');
};

/** Ukrainian mobile operator prefixes — a plausible number passes client validation. */
const UA_OPERATORS = ['50', '63', '66', '67', '68', '73', '93', '95', '96', '97', '98'];

export function makePersona(overrides: Partial<Persona> = {}): Persona {
  const runId = `${Date.now().toString(36)}${digits(3)}`;
  const operator = UA_OPERATORS[randomBytes(1)[0] % UA_OPERATORS.length];

  return {
    runId,
    // Letters only: the name fields reject digits, and the CTA then silently
    // stays put rather than reporting why. Uniqueness lives in phone/email.
    parentName: 'QA Parent',
    childName: 'QA Child',
    // +380 <2-digit operator> <7 digits>
    phone: process.env.QA_PHONE ?? `+380${operator}${digits(7)}`,
    email: process.env.QA_EMAIL ?? `qa.automation.${runId}@allright-qa.test`,
    ...overrides,
  };
}

/**
 * Value to type into an arbitrary field, chosen from the field's own semantics
 * rather than from a per-step script — a new or reordered step still gets
 * sensible input without a test change.
 */
export function valueForField(
  field: { type: string; name: string; placeholder: string },
  persona: Persona
): string {
  const hint = `${field.type} ${field.name} ${field.placeholder}`.toLowerCase();

  if (field.type === 'email' || /mail|пошт|е-?mail/.test(hint)) return persona.email;
  if (field.type === 'tel' || /phone|тел|\+\d/.test(hint)) return persona.phone;
  // The child's name is asked before the parent's; both are plain text fields
  // distinguishable only by placeholder.
  if (/дитин|child|kid/.test(hint)) return persona.childName;
  if (/батьк|parent|ім'я|имя|name/.test(hint)) return persona.parentName;
  if (/code|код/.test(hint)) return ''; // optional referral code — leave blank
  return persona.parentName;
}
