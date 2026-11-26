/**
 * NSE fetch relay.
 *
 * Vercel's function IPs are refused by `www.nseindia.com` (Akamai returns
 * "Access Denied"), while Cloudflare's egress is accepted. This Worker is the
 * one hop between the two: it forwards a whitelisted NSE URL and returns the
 * raw body, so the existing server code keeps its shape.
 *
 * Locked down deliberately:
 *   - only NSE hosts, only https
 *   - requires `x-proxy-key`, compared against the PROXY_KEY secret
 *   - no caching, so a stale challenge page can never be replayed
 *   - retries the transient "Just a moment" challenge NSE serves occasionally
 *
 * Deploy:
 *   CLOUDFLARE_API_TOKEN=... npx wrangler deploy
 *   CLOUDFLARE_API_TOKEN=... npx wrangler secret put PROXY_KEY
 */

const ALLOWED_HOSTS = new Set([
  'www.nseindia.com',
  'nseindia.com',
  'www.nseindia.in',
  'nseindia.in',
  'nsearchives.nseindia.com',
  'nsearchives.nseindia.in',
  'archives.nseindia.com',
  'archives.nseindia.in',
  'charting.nseindia.com',
  'charting.nseindia.in',
]);

const NSE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: 'https://www.nseindia.com/',
  Accept: 'application/json',
};

const CHALLENGE = /Just a moment|Attention Required|Access Denied/i;
const ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const reply = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, colo: request.cf?.colo ?? null }), {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    if (!env.PROXY_KEY || request.headers.get('x-proxy-key') !== env.PROXY_KEY) {
      return reply('forbidden', 403);
    }

    const raw = url.searchParams.get('url');
    if (!raw) return reply('missing url', 400);

    let target;
    try {
      target = new URL(raw);
    } catch {
      return reply('invalid url', 400);
    }
    if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
      return reply('host not allowed', 403);
    }

    let last = null;
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      try {
        const response = await fetch(target, {
          headers: NSE_HEADERS,
          redirect: 'follow',
        });
        const body = await response.arrayBuffer();
        const type = response.headers.get('content-type') ?? 'application/octet-stream';

        // A challenge arrives as 200/403 HTML, not as an NSE error, so inspect
        // the body before handing it back.
        const sample = type.includes('html')
          ? new TextDecoder().decode(body.slice(0, 1024))
          : '';
        if (!CHALLENGE.test(sample)) {
          return new Response(body, {
            status: response.status,
            headers: { 'content-type': type, 'cache-control': 'no-store' },
          });
        }
        last = { body, type, status: response.status };
      } catch (error) {
        last = {
          body: new TextEncoder().encode(`proxy fetch failed: ${String(error)}`).buffer,
          type: 'text/plain; charset=utf-8',
          status: 502,
        };
      }
      await sleep(250 * (attempt + 1));
    }

    return new Response(last.body, {
      status: last.status,
      headers: { 'content-type': last.type, 'cache-control': 'no-store' },
    });
  },
};
