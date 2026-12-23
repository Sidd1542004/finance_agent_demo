// The Vercel protection bypass, sent only to the site being rehearsed. A browser
// context's extraHTTPHeaders would go to every origin a page loads from (the fonts
// come from Google), so the token would leave the Preview. Instead:
// - page requests: a route adds the headers when the request is for this origin;
// - context.request (the API calls the rehearsal makes): relative URLs and this
//   origin get the headers; any other URL goes out without them.
// With no VERCEL_BYPASS_TOKEN nothing is installed and requests are untouched.

import { extraHeaders } from './env.js';

const sameOrigin = (url, origin) => {
  try {
    return new URL(url, origin).origin === origin;
  } catch {
    return false;
  }
};

/** Install the bypass on one browser context, for `origin` only. Returns true when a token is set. */
export async function bypassFor(context, origin) {
  const headers = extraHeaders();
  if (!Object.keys(headers).length) return false;

  await context.route('**/*', (route) => {
    const request = route.request();
    if (!sameOrigin(request.url(), origin)) return route.fallback();
    return route.fallback({ headers: { ...request.headers(), ...headers } });
  });

  const api = context.request;
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head', 'fetch']) {
    const original = api[method].bind(api);
    api[method] = (url, options = {}) => {
      const target = typeof url === 'string' ? url : url.url();
      if (!sameOrigin(target, origin)) return original(url, options);
      return original(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
    };
  }
  return true;
}
