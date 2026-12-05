// Cloudflare Pages function: proxy /napi/* to the Nateiva Sale Analytic API
// back-end, matching the rewrite in this repo's vercel.json
// (/napi/:path* -> https://nateiva-sale-analytic-api.57.129.133.115.sslip.io/:path*).
const BACKEND = 'https://nateiva-sale-analytic-api.57.129.133.115.sslip.io';

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete('host');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }
  const path = url.pathname.replace(/^\/napi/, '') || '/';
  return fetch(BACKEND + path + url.search, init);
}
