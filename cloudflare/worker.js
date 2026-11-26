const PUBLIC_EXACT = new Set([
  '/index.html',
  '/reset.html',
  '/sw.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-512-maskable.png',
]);

const PUBLIC_PREFIXES = ['/brand/', '/css/', '/js/', '/vendor/'];
const BLOCKED_EXACT = new Set(['/js/endpoints.example.js']);

function isAllowedPath(pathname) {
  if (BLOCKED_EXACT.has(pathname)) return false;
  if (PUBLIC_EXACT.has(pathname)) return true;
  if (pathname.includes('..') || pathname.includes('//') || pathname.includes('\\') || pathname.includes('/./') || pathname.endsWith('/.')) return false;
  return PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

function applySecurityHeaders(headers, pathname) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  if (
    pathname === '/index.html' ||
    pathname === '/reset.html' ||
    pathname === '/sw.js' ||
    pathname === '/manifest.webmanifest'
  ) {
    headers.set('Cache-Control', pathname === '/reset.html' ? 'no-store, no-cache' : 'no-cache');
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    const url = new URL(request.url);
    let rawPath;
    try {
      rawPath = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad Request', { status: 400, headers: { 'X-Content-Type-Options': 'nosniff' } });
    }
    const pathname = rawPath === '/' ? '/index.html' : rawPath;
    if (!isAllowedPath(pathname)) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
      });
    }
    const targetUrl = new URL(pathname, url.origin);
    const assetReq = new Request(targetUrl.toString(), {
      method: request.method,
      headers: request.headers,
    });
    const assetRes = await env.ASSETS.fetch(assetReq);
    if (!assetRes || assetRes.status === 404) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
      });
    }
    const headers = new Headers(assetRes.headers);
    applySecurityHeaders(headers, pathname);
    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  },
};
