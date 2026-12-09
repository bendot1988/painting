/** Named clicks recorded by the monitor.dotwall.co.uk tracker already on the page. */
export const TRACK_EVENTS = {
  call: 'call_click',
  whatsapp: 'whatsapp_click',
  email: 'email_click',
  quote: 'quote_submit',
} as const;

type LvAttribution = {
  channel?: string | null;
  source?: string | null;
  medium?: string | null;
  campaign?: string | null;
  referrer_host?: string | null;
  landing_url?: string | null;
  gclid?: string | null;
};

type LvTrack = {
  attribution: () => LvAttribution;
  visitorId: () => string;
  sessionId: () => string;
  abVariant: () => string | null;
};

/** Map a link href to a tracker event, or null when it is not a contact link. */
export function contactEventForHref(href: string): string | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^tel:/i.test(raw)) return TRACK_EVENTS.call;
  if (/^mailto:/i.test(raw)) return TRACK_EVENTS.email;

  let host = '';
  try {
    host = new URL(raw, 'https://as-painting.co.uk').hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
  if (
    host === 'wa.me' ||
    host === 'api.whatsapp.com' ||
    host === 'whatsapp.com' ||
    host.endsWith('.whatsapp.com')
  ) {
    return TRACK_EVENTS.whatsapp;
  }
  return null;
}

function tagAnchor(anchor: HTMLAnchorElement) {
  // The monitor script treats any data-track inside a form as that form's submit
  // event. Contact links in the fallback box must not be tagged, or a quote
  // submit is recorded as a call.
  if (anchor.closest('form')) return;
  const slug = contactEventForHref(anchor.getAttribute('href') ?? '');
  if (!slug) return;
  if (anchor.getAttribute('data-track') !== slug) anchor.setAttribute('data-track', slug);
}

/**
 * Mark tel, WhatsApp and mailto links with data-track.
 * The monitor script turns that attribute into a click event (tag_slug).
 */
export function tagContactLinks(root: ParentNode = document) {
  root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(tagAnchor);
}

/** Keep tags on links that are focused or pressed after the first pass. */
export function watchContactLinks() {
  tagContactLinks();
  const tagEventTarget = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a[href]');
    if (anchor) tagAnchor(anchor);
  };
  document.addEventListener('pointerdown', tagEventTarget, true);
  document.addEventListener('focusin', tagEventTarget, true);

  // Links inside a form are tracked here, without data-track, so the monitor
  // submit hook does not treat them as the form's event.
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!anchor?.closest('form')) return;
      const slug = contactEventForHref(anchor.getAttribute('href') ?? '');
      if (slug) trackMonitorClick(slug);
    },
    true,
  );
}

function trackerEndpoint(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/api/public/tracker/"]');
  const src = script?.getAttribute('src');
  if (!src) return null;
  try {
    const url = new URL(src, location.href);
    const id = url.pathname.split('/api/public/tracker/')[1]?.split('/')[0];
    if (!id) return null;
    return `${url.origin}/api/public/track/${id}`;
  } catch {
    return null;
  }
}

/**
 * Record a named click that is not a link press (successful quote submit).
 * Uses the tracker already loaded on the page. Does nothing if that script is blocked.
 */
export function trackMonitorClick(slug: string) {
  const tracker = (window as Window & { lvtrack?: LvTrack }).lvtrack;
  const endpoint = trackerEndpoint();
  if (!tracker || !endpoint) return;

  const attr = tracker.attribution() ?? {};
  const body = JSON.stringify({
    kind: 'click',
    tag_slug: slug,
    url: location.href,
    referrer: document.referrer || null,
    visitor_id: tracker.visitorId(),
    session_id: tracker.sessionId(),
    channel: attr.channel ?? null,
    source_attr: attr.source ?? null,
    medium: attr.medium ?? null,
    campaign: attr.campaign ?? null,
    referrer_host: attr.referrer_host ?? null,
    landing_url: attr.landing_url ?? null,
    page_title: (document.title || '').slice(0, 200),
    ab_variant: tracker.abVariant(),
    gclid: attr.gclid ?? null,
    viewport_w: window.innerWidth,
    viewport_h: window.innerHeight,
  });

  try {
    if (navigator.sendBeacon?.(endpoint, new Blob([body], { type: 'text/plain' }))) return;
  } catch {
    /* fetch below */
  }

  fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body,
    keepalive: true,
    credentials: 'omit',
    mode: 'cors',
  }).catch(() => {});
}
