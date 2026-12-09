/// <reference path="../.astro/types.d.ts" />

interface ImportMetaEnv {
  /** Cloudflare Turnstile site key. Public. Falls back in the quote form if unset. */
  readonly PUBLIC_TURNSTILE_SITE_KEY?: string;
}