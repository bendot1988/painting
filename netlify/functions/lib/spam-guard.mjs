/**
 * Spam checks for website forms.
 * Always return a reason when blocked so we can log it.
 */

const SPAM_KEYWORDS = [
  'viagra',
  'cialis',
  'crypto',
  'bitcoin',
  'forex',
  'seo services',
  'backlink',
  'guest post',
  'onlyfans',
  'casino',
  'porn',
  'xxx',
  'click here',
  'make money fast',
  'weight loss',
];

const MIN_FILL_MS = 3000;
const MAX_FILL_MS = 1000 * 60 * 60 * 24; // 24h — reject absurdly old timestamps
/** Messages with more than this many URLs are blocked. */
const MAX_MESSAGE_URLS = 2;

/**
 * @param {Record<string, string> | null | undefined} data
 */
export function isHoneypotFilled(data) {
  return Boolean(
    String(data?.['bot-field'] ?? '').trim() || String(data?.website ?? '').trim(),
  );
}

/**
 * Count http(s) and www. URLs. `https://www.example.com` is one URL.
 * @param {string} text
 */
function countUrls(text) {
  const matches = String(text).match(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi);
  return matches ? matches.length : 0;
}

/**
 * @param {Record<string, string>} data
 * @param {{ now?: number }} [opts]
 * @returns {{ spam: false } | { spam: true, reason: string, action: 'silent' | 'reject' | 'review' }}
 */
export function assessSpam(data, opts = {}) {
  const now = opts.now ?? Date.now();

  // Filled honeypot: pretend it worked and do not email.
  if (String(data['bot-field'] ?? '').trim()) {
    return { spam: true, reason: 'honeypot_bot_field', action: 'silent' };
  }

  if (String(data.website ?? '').trim()) {
    return { spam: true, reason: 'honeypot_website', action: 'silent' };
  }

  const loadedAt = Number(data.form_loaded_at);
  if (Number.isFinite(loadedAt) && loadedAt > 0) {
    const elapsed = now - loadedAt;
    if (elapsed < MIN_FILL_MS) {
      return { spam: true, reason: 'submitted_too_fast', action: 'reject' };
    }
    if (elapsed > MAX_FILL_MS) {
      return { spam: true, reason: 'stale_timing', action: 'review' };
    }
  }

  const name = String(data.name ?? '');
  const email = String(data.email ?? '').toLowerCase();
  const message = String(data.message ?? data.situation ?? '');
  const haystack = `${name} ${email} ${message}`.toLowerCase();

  for (const word of SPAM_KEYWORDS) {
    if (haystack.includes(word)) {
      return { spam: true, reason: `keyword:${word}`, action: 'review' };
    }
  }

  if (countUrls(message) > MAX_MESSAGE_URLS) {
    return { spam: true, reason: 'too_many_urls', action: 'review' };
  }

  // Random gibberish names: long strings with no spaces and few vowels
  const compactName = name.replace(/\s+/g, '');
  if (compactName.length >= 18 && !/[aeiou]/i.test(compactName.slice(0, 12))) {
    return { spam: true, reason: 'gibberish_name', action: 'review' };
  }

  return { spam: false };
}
