import { withRetry } from '../concurrency.js';

/**
 * Shared NSE HTTP helper.
 *
 * Never send an Origin header: NSE answers `500 {"error":"Not allowd by CORS"}`
 * when one is present. Calls must run server-side.
 */

export const NSE_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: 'https://www.nseindia.com/',
  Accept: 'application/json',
};

export type NseRequestOptions = {
  timeoutMs?: number;
  retries?: number;
  label?: string;
};

/**
 * Optional relay for runtimes NSE refuses.
 *
 * `www.nseindia.com` answers Akamai "Access Denied" to Vercel's IPs, while
 * Cloudflare's egress is accepted. When `NSE_PROXY_URL` is set every NSE call
 * is rewritten through that Worker (see `workers/nse-proxy`), which only
 * forwards whitelisted NSE hosts and requires `x-proxy-key`.
 */
function route(
  target: URL,
  accept: string,
): { url: string; headers: Record<string, string> } {
  const base = process.env.NSE_PROXY_URL?.trim();
  if (!base) {
    return { url: target.toString(), headers: { ...NSE_HEADERS, Accept: accept } };
  }

  const proxy = new URL(base);
  proxy.searchParams.set('url', target.toString());
  const key = process.env.NSE_PROXY_KEY ?? '';
  return {
    url: proxy.toString(),
    headers: key ? { Accept: accept, 'x-proxy-key': key } : { Accept: accept },
  };
}

/** Compact, HTML-free error text: the body may be a gateway page, not NSE's. */
export function nseError(status: number, label: string, body: string): string {
  const text = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return `NSE ${status} for ${label}${text ? `: ${text.slice(0, 140)}` : ''}`;
}

/**
 * Fetch a non-JSON NSE document (XBRL, iXBRL). Same headers and retry policy as
 * `nseJson`, but returns the body as text.
 */
export async function nseText(
  url: URL | string,
  options: NseRequestOptions = {},
): Promise<string> {
  const target = typeof url === 'string' ? new URL(url) : url;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const label = options.label ?? target.pathname;

  return withRetry(
    async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const call = route(target, '*/*');
        const response = await fetch(call.url, {
          headers: call.headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(nseError(response.status, label, text));
        }
        return await response.text();
      } finally {
        clearTimeout(timer);
      }
    },
    {
      retries: options.retries ?? 2,
      onRetry: (attempt) => console.warn(`  retry ${attempt} ${label}`),
    },
  );
}

export async function nseJson<T>(
  url: URL | string,
  options: NseRequestOptions = {},
): Promise<T> {
  const target = typeof url === 'string' ? new URL(url) : url;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const label = options.label ?? target.pathname;

  return withRetry(
    async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const call = route(target, 'application/json');
        const response = await fetch(call.url, {
          headers: call.headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new Error(nseError(response.status, label, text));
        }
        return (await response.json()) as T;
      } finally {
        clearTimeout(timer);
      }
    },
    {
      retries: options.retries ?? 3,
      onRetry: (attempt) => console.warn(`  retry ${attempt} ${label}`),
    },
  );
}
