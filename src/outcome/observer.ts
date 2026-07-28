import type { BrowserContext, Request } from '@playwright/test';

/**
 * Passive recorders attached to the browser context.
 *
 * The whole point is to judge a run by what the *system* did, not by what the
 * page said. Copy, layout and step order are all A/B tested and therefore
 * worthless as assertions; the registration call and the funnel telemetry are
 * contracts that other systems (billing, CRM, marketing attribution) depend on,
 * so they are both far more stable and far more meaningful.
 */

/** One `FRONTEND_REGISTER_FUNNEL` analytics event, as the app emits it. */
export interface FunnelEvent {
  eventName: string;
  state: string;
  target: string;
  funnelType: string;
  fragment: number;
  transitionFromAnswer: unknown;
}

export interface ApiCall {
  method: string;
  url: string;
  path: string;
  status: number;
  requestBody: unknown;
  responseBody: unknown;
}

export interface Observations {
  funnel: FunnelEvent[];
  api: ApiCall[];
  /** Ad-network beacons suppressed, for reporting. */
  blockedBeacons: number;
}

const TELEMETRY_HOST = /jitsu\.allright\.com/;

/**
 * Third-party marketing pixels. Test runs must not reach these: this funnel is
 * bought with real ad spend, and injecting synthetic conversions would corrupt
 * the attribution and audience data the spend is optimised against.
 */
const AD_BEACONS =
  /doubleclick\.net|google\.com\/(ccm|rmkt|measurement|pagead)|analytics\.google\.com|stats\.g\.doubleclick|tiktok(w)?\.(com|us)|facebook\.(com|net)|snapchat|bing\.com/;

const parseJson = (raw: string | null | undefined): unknown => {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

export async function observe(context: BrowserContext, apiHost = 'stage.allright.com'): Promise<Observations> {
  const obs: Observations = { funnel: [], api: [], blockedBeacons: 0 };

  // Intercept only what we act on. Routing '**/*' and falling through puts every
  // asset on the app's critical path through Node and stalls page load.

  // Capture the app's own funnel telemetry, then answer it locally. We get the
  // signal; the analytics warehouse stays free of synthetic users.
  await context.route(TELEMETRY_HOST, async (route) => {
    const request: Request = route.request();
    const body = parseJson(request.postData()) as { event?: string; properties?: FunnelEvent } | null;
    if (body?.event === 'FRONTEND_REGISTER_FUNNEL' && body.properties) {
      obs.funnel.push(body.properties);
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });

  await context.route(AD_BEACONS, async (route) => {
    obs.blockedBeacons += 1;
    await route.abort();
  });

  context.on('response', async (response) => {
    const request = response.request();
    let url: URL;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    // Only first-party mutations matter: these are the calls that create the
    // account and the booking.
    if (url.hostname !== apiHost || !url.pathname.startsWith('/api/')) return;
    if (request.method() === 'GET') return;

    let responseBody: unknown = null;
    try {
      responseBody = parseJson(await response.text());
    } catch {
      /* body already consumed or a redirect — the status alone is still useful */
    }

    obs.api.push({
      method: request.method(),
      url: response.url(),
      path: url.pathname,
      status: response.status(),
      requestBody: parseJson(request.postData()),
      responseBody,
    });
  });

  return obs;
}
