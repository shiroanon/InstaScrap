'use strict';
/* ═══════════════════════════════════════════════════════════════════════════
   InstaScrap — Instagram API layer (runs in the service worker)

   Every Instagram request originates HERE, in the extension's service worker,
   never in the page. This mirrors the proven Bulk-Saver extension:

   1. Requests go to https://i.instagram.com — NOT www. Instagram gates
      www.instagram.com/graphql/query behind an HTML login wall, which is what
      produced the "HTML wall / schema error" symptom.
   2. Auth headers are the ones Instagram's own web app sends, captured
      verbatim per-tab via webRequest (see installCapture below). Nothing is
      guessed: a missing x-ig-app-id / x-asbd-id is a hard stop, and a missing
      x-ig-www-claim is omitted entirely rather than sent as "0" (Instagram
      rejects a zero claim with HTTP 400).
   3. redirect:'manual', so a login bounce is reported as "session expired"
      instead of masquerading as an HTML wall.
   4. profileMediaPage() reproduces Bulk-Saver's proven query construction and
      GraphQL -> REST feed fallback verbatim.
   ═══════════════════════════════════════════════════════════════════════════ */

const IG_WEB_ORIGIN      = 'https://www.instagram.com';
const IG_API_ORIGIN      = 'https://i.instagram.com';
const IG_GRAPHQL_URL     = 'https://i.instagram.com/graphql/query';
// Secondary GraphQL endpoint. The page's own GraphQL POSTs carry lsd /
// fb_dtsg / jazoest; replaying that full authenticated context against the web
// endpoint is one of the strategies the working extension relies on. It is
// tried first when tokens were captured, with the plain i.instagram.com
// request kept as a fallback.
const IG_WEB_GRAPHQL_URL = 'https://www.instagram.com/graphql/query';
const GQL_FIELD          = 'xdt_api__v1__feed__user_timeline_graphql_connection';
// Captured tokens are short-lived. Re-capture on the next profile scroll.
const GQL_TOKEN_TTL_MS = 30 * 60 * 1000;

// doc_ids rotate without notice. These are the current known-good pair; the
// per-tab capture below overrides them with whatever the web app really sends.
const GQL_SPEC = {
  first: { name: 'PolarisProfilePostsQuery',                      id: '38154989454116081' },
  next:  { name: 'PolarisProfilePostsTabContentQuery_connection', id: '39535953862670189' },
};
const GQL_NAMES = Object.values(GQL_SPEC).map(s => s.name);

const REQUEST_TIMEOUT_MS = 30000;

class IgError extends Error {
  constructor(code, message, status, retryAfter) {
    super(message);
    this.name = 'IgError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const log = (...args) => console.info('[InstaScrap]', ...args);

/* ═══════════════════════════════════════════════════════════════════════════
   1. PER-TAB AUTH CAPTURE  (webRequest)
   ═══════════════════════════════════════════════════════════════════════════ */

const authKey = tabId => `ig_auth_${tabId}`;

let authChain = Promise.resolve();

function writeAuth(tabId, patch) {
  authChain = authChain.then(async () => {
    const key = authKey(tabId);
    const cur = (await chrome.storage.session.get(key))[key] || {};
    await chrome.storage.session.set({
      [key]: {
        ...cur,
        ...patch,
        at: patch.at || cur.at || Date.now(),
        headers: { ...(cur.headers || {}), ...(patch.headers || {}) },
        queries: { ...(cur.queries || {}), ...(patch.queries || {}) },
        gqlTokens: { ...(cur.gqlTokens || {}), ...(patch.gqlTokens || {}) },
        gqlVariables: { ...(cur.gqlVariables || {}), ...(patch.gqlVariables || {}) },
      },
    });
  }).catch(() => {});
  return authChain;
}

function isIgUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' &&
      (u.hostname === 'instagram.com' || u.hostname.endsWith('.instagram.com'));
  } catch { return false; }
}

function readFormBody(body) {
  if (!body) return new URLSearchParams();
  if (body.formData) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body.formData)) {
      if (typeof v[0] === 'string') p.set(k, v[0]);
    }
    return p;
  }
  const dec = new TextDecoder();
  const raw = (body.raw || [])
    .map(p => (p.bytes ? dec.decode(p.bytes, { stream: true }) : ''))
    .join('') + dec.decode();
  return new URLSearchParams(raw);
}

function installCapture() {
  // Auth headers Instagram's web app puts on its own XHRs.
  chrome.webRequest.onBeforeSendHeaders.addListener(details => {
    if (details.tabId < 0 || !isIgUrl(details.initiator)) return;
    const h = {};
    for (const hdr of details.requestHeaders || []) {
      const n = hdr.name.toLowerCase();
      if ((n === 'x-ig-app-id' || n === 'x-ig-www-claim' || n === 'x-asbd-id') && hdr.value) {
        // Instagram sends `x-ig-www-claim: 0` on requests made before the
        // session claim exists (or on public pages). Replaying a literal "0"
        // makes authenticated endpoints answer 403, so never store it — keep
        // the last real hmac claim instead.
        if (n === 'x-ig-www-claim' && hdr.value === '0') continue;
        h[n] = hdr.value;
      }
    }
    if (Object.keys(h).length) writeAuth(details.tabId, { headers: h });
  }, { urls: ['*://*.instagram.com/*'] }, ['requestHeaders', 'extraHeaders']);

  // Live GraphQL context from the page's own POSTs: doc_ids per query name,
  // plus the lsd / fb_dtsg / jazoest tokens the web app attaches to its
  // requests. Tokens are account-wide (not query-specific), so capture them
  // from ANY Instagram GraphQL POST that carries them.
  chrome.webRequest.onBeforeRequest.addListener(details => {
    if (details.tabId < 0 || !isIgUrl(details.initiator)) return;
    const params   = readFormBody(details.requestBody);
    const friendly = (params.get('fb_api_req_friendly_name') || '').trim();
    const docId    = (params.get('doc_id') || '').trim();
    const lsd      = (params.get('lsd') || '').trim();
    const fbDtsg   = (params.get('fb_dtsg') || '').trim();
    const jazoest  = (params.get('jazoest') || '').trim();
    const varsRaw  = params.get('variables');

    const patch = {};
    if (friendly && /^\d{5,30}$/.test(docId)) {
      patch.queries = { [friendly]: docId };
      if (GQL_NAMES.includes(friendly)) log({ capturedDocId: friendly, docId });
    }
    // Keep the page's exact variables shape — if Instagram adds/renames a
    // required field, replaying it is safer than our hard-coded template.
    if (friendly && varsRaw) {
      try {
        const v = JSON.parse(varsRaw);
        if (v && typeof v === 'object' && !Array.isArray(v)) patch.gqlVariables = { [friendly]: varsRaw };
      } catch {}
    }
    if (lsd && fbDtsg && jazoest) {
      patch.gqlTokens = { lsd, fbDtsg, jazoest, at: Date.now() };
      log({ capturedGraphqlTokens: true, tabId: details.tabId });
    }
    if (Object.keys(patch).length) writeAuth(details.tabId, patch);
  }, {
    urls: ['*://*.instagram.com/graphql/query*', '*://*.instagram.com/api/graphql*'],
    types: ['xmlhttprequest'],
  }, ['requestBody']);

  // Instagram rotates the www-claim through this response header. Capture it
  // so service-worker requests keep the same fresh claim the page uses.
  const lastClaim = new Map();
  chrome.webRequest.onHeadersReceived.addListener(details => {
    if (details.tabId < 0 || !isIgUrl(details.initiator)) return;
    for (const hdr of details.responseHeaders || []) {
      if (hdr.name.toLowerCase() !== 'x-ig-set-www-claim') continue;
      const claim = hdr.value;
      if (!claim || claim === '0' || claim === lastClaim.get(details.tabId)) break;
      lastClaim.set(details.tabId, claim);
      writeAuth(details.tabId, { headers: { 'x-ig-www-claim': claim } });
      break;
    }
  }, { urls: ['*://*.instagram.com/*'], types: ['xmlhttprequest'] }, ['responseHeaders', 'extraHeaders']);

  chrome.tabs.onRemoved.addListener(tabId => {
    lastClaim.delete(tabId);
    authChain = authChain
      .then(() => chrome.storage.session.remove(authKey(tabId)))
      .catch(() => {});
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
   2. AUTH RESOLUTION  — hard gate, never guesses
   ═══════════════════════════════════════════════════════════════════════════ */

const NO_AUTH = 'Open your profile on instagram.com and scroll once, then press Fetch again — Instagram auth is captured from the page itself.';

async function resolveAuth(tabId) {
  if (tabId == null) {
    return { error: { code: 'REQUEST', message: 'No Instagram tab is attached to this panel.' } };
  }
  try {
    await authChain;
    const key    = authKey(tabId);
    const record = (await chrome.storage.session.get(key))[key];

    // Match the working extension: read csrftoken with the plain default-store
    // lookup first. Only fall back to the tab's explicit cookie store when that
    // yields nothing (e.g. the tab lives in a secondary/incognito store).
    // Reading the wrong store's csrftoken produces a valid-looking header that
    // Instagram rejects with 403.
    let csrf = (await chrome.cookies.get({ url: IG_WEB_ORIGIN, name: 'csrftoken' }))?.value;
    if (!csrf) {
      const store = (await chrome.cookies.getAllCookieStores()).find(s => s.tabIds.includes(tabId));
      if (store) {
        csrf = (await chrome.cookies.get({
          url: IG_WEB_ORIGIN, name: 'csrftoken', storeId: store.id,
        }))?.value;
      }
    }

    if (!csrf) {
      return { error: { code: 'AUTH', message: 'Not logged in to Instagram. Log in at instagram.com, reload the tab, then retry.' } };
    }

    const h = record?.headers || {};
    if (!h['x-ig-app-id'] || !h['x-asbd-id']) {
      return { error: { code: 'AUTH', message: NO_AUTH } };
    }

    const headers = {
      'x-ig-app-id':  h['x-ig-app-id'],
      'x-asbd-id':    h['x-asbd-id'],
      'x-csrftoken':  csrf,
    };
    // Omit rather than send "0" — Instagram rejects a zero claim with HTTP 400.
    if (h['x-ig-www-claim'] && h['x-ig-www-claim'] !== '0') headers['x-ig-www-claim'] = h['x-ig-www-claim'];

    // Reject stale tokens just like the working extension does — a scroll
    // refreshes them. A fresh capture is keyed to this tab only.
    let tokens = record?.gqlTokens || null;
    if (tokens && (!Number.isFinite(tokens.at) || Date.now() - tokens.at > GQL_TOKEN_TTL_MS)) {
      tokens = null;
    }

    return {
      headers,
      queries: record?.queries || {},
      gqlVariables: record?.gqlVariables || {},
      gqlTokens: tokens,
      capturedAt: record?.at || 0,
    };
  } catch (err) {
    return { error: { code: 'AUTH', message: 'Could not read Instagram auth: ' + (err?.message || err) } };
  }
}

/** Diagnostic snapshot for the launcher popup. */
async function authStatus(tabId) {
  if (tabId == null) {
    return { hasTab: false, ready: false, message: 'No Instagram tab found.' };
  }
  // A tab id that no longer resolves means the tab was closed between the
  // popup's query and this call.
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch { /* closed */ }
  if (!tab) {
    return { hasTab: false, ready: false, message: 'That Instagram tab was closed — reopen it and try again.' };
  }

  const auth = await resolveAuth(tabId);
  if (auth.error) {
    return { hasTab: true, ready: false, code: auth.error.code, message: auth.error.message };
  }
  return {
    hasTab: true,
    ready: true,
    url: tab.url || '',
    ageSeconds: auth.capturedAt ? Math.round((Date.now() - auth.capturedAt) / 1000) : null,
    appId: auth.headers['x-ig-app-id'],
    hasClaim: !!auth.headers['x-ig-www-claim'],
    capturedDocIds: auth.queries,
    hasGqlTokens: !!auth.gqlTokens,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   3. TRANSPORT
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Run the fetch INSIDE the Instagram tab (MAIN world) so the request carries
 * the page's real Origin / Referer / Sec-Fetch-* headers and cookies. Instagram
 * increasingly returns 403 for requests whose Origin is chrome-extension://…,
 * even with perfectly valid auth headers. This is how the original InstaScrap
 * worked, and it mirrors how the working extension's page-side helpers run.
 * Returns null when there is no usable tab (caller then falls back to SW fetch).
 */
function pageFetchProvider(tabId) {
  if (tabId == null) return null;
  return async (url, opts = {}) => {
    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (args) => {
        try {
          // extract.js already harvested these into sessionStorage on this
          // page. If webRequest capture missed them, use the page's own values.
          const headers = { ...(args.headers || {}) };
          try {
            // instagram.com keeps the live web claim under "www-claim-v2" and
            // refreshes it via x-ig-set-www-claim response headers. Prefer it
            // over an older webRequest capture.
            const stored = sessionStorage.getItem('www-claim-v2') ||
              sessionStorage.getItem('__ig_www_claim');
            if (stored && stored !== '0') {
              headers['x-ig-www-claim'] = stored;
            } else if (headers['x-ig-www-claim'] === '0') {
              delete headers['x-ig-www-claim'];
            }
            if (!headers['x-ig-app-id']) {
              const a = sessionStorage.getItem('__ig_app_id');
              if (a) headers['x-ig-app-id'] = a;
            }
          } catch {}
          // Headers instagram.com's own web client sends on /api/v1 calls.
          // The friendships list answers 403 without them (or on the
          // i.instagram.com host).
          try {
            const target = new URL(args.url);
            if (target.hostname === 'www.instagram.com' && target.pathname.startsWith('/api/')) {
              const has = n => Object.keys(headers).some(k => k.toLowerCase() === n);
              if (!has('accept')) headers['accept'] = '*/*';
              if (!has('x-requested-with')) headers['x-requested-with'] = 'XMLHttpRequest';
              if (!has('x-web-session-id')) {
                let sid = sessionStorage.getItem('__is_web_session_id');
                if (!sid) {
                  sid = [0, 0, 0].map(() => Math.random().toString(36).slice(2, 8).padEnd(6, '0')).join(':');
                  sessionStorage.setItem('__is_web_session_id', sid);
                }
                headers['x-web-session-id'] = sid;
              }
              if (!headers['x-ig-www-claim']) headers['x-ig-www-claim'] = '0';
            }
          } catch {}
          const res = await fetch(args.url, {
            method: args.method || 'GET',
            headers,
            credentials: 'include',
            redirect: 'manual',
            body: args.body || undefined,
          });
          try {
            const fresh = res.headers.get('x-ig-set-www-claim');
            if (fresh) sessionStorage.setItem('www-claim-v2', fresh);
          } catch {}
          const text = await res.text();
          return {
            ok: res.ok, status: res.status, redirected: res.redirected, type: res.type,
            ct: res.headers.get('content-type') || '',
            ra: res.headers.get('retry-after') || '',
            text,
          };
        } catch (e) {
          return { error: (e && e.message) ? e.message : String(e) };
        }
      },
      // args must be JSON-serializable — URLSearchParams would arrive empty.
      args: [{ url, method: opts.method, headers: opts.headers,
               body: opts.body ? String(opts.body) : undefined }],
    });
    const r = injected && injected[0] && injected[0].result;
    if (!r || r.error) throw new Error(r?.error || 'page-context fetch failed');
    // Response-like shim so the rest of doFetch needs no changes.
    return {
      ok: r.ok, status: r.status, redirected: r.redirected, type: r.type,
      headers: { get: name => {
        const n = String(name).toLowerCase();
        if (n === 'content-type') return r.ct || null;
        if (n === 'retry-after') return r.ra || null;
        return null;
      } },
      text: async () => r.text,
    };
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('request timed out')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Human-readable reason from an Instagram error body (JSON or plain text). */
function igErrorDetail(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.startsWith('<')) return '';
  try {
    const j = JSON.parse(raw);
    const candidate = [j?.message, j?.error_type, j?.errors?.[0]?.message, j?.feedback_message, j?.error]
      .find(v => typeof v === 'string' && v.trim());
    if (candidate) return candidate.trim().slice(0, 200);
  } catch { /* not JSON — fall through */ }
  return raw.slice(0, 200);
}

async function doFetch(url, { method = 'GET', headers = {}, body = null, raw = false, provider = null } = {}) {
  const bodyStr = body ? (typeof body === 'string' ? body : body.toString()) : undefined;
  const init    = { method, headers, body: bodyStr };

  let res;
  let timedOut = false;
  try {
    if (provider) {
      try {
        res = await withTimeout(provider(url, init), REQUEST_TIMEOUT_MS);
      } catch (err) {
        log({ pageFetchFailed: err?.message || String(err), fallingBackTo: 'service-worker' });
        res = null; // fall through to the plain service-worker fetch below
      }
    }
    if (!res) {
      const ctl = new AbortController();
      const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, REQUEST_TIMEOUT_MS);
      try {
        res = await fetch(url, {
          ...init,
          credentials: 'include',
          redirect: 'manual',
          signal: ctl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (err) {
    return {
      success: false,
      error: timedOut
        ? { code: 'TIMEOUT', message: `Instagram did not respond within ${REQUEST_TIMEOUT_MS / 1000}s.` }
        : { code: 'NETWORK', message: 'Could not reach Instagram: ' + (err?.message || err) },
    };
  }

  const redirected = res.type === 'opaqueredirect' ||
    res.redirected ||
    (res.status >= 300 && res.status < 400);

  log({ url: url.split('?')[0], status: res.status, redirected });

  if (res.status === 429) {
    const retryAfter = parseFloat(res.headers.get('retry-after')) || 0;
    return {
      success: false,
      error: {
        code: 'IG_RATE_LIMITED', status: 429, retryAfter,
        message: `Instagram returned 429 (rate limited). Wait ~${retryAfter || 60}s before retrying.`,
      },
    };
  }
  if (res.status === 401 || res.status === 403) {
    // Instagram puts the real reason in the body: "Please wait a few
    // minutes…", "checkpoint_required", "login_required", or an HTML login
    // wall. Without reading it every 403 looked like an expired session, which
    // sent people to log out when all they needed was to wait. Surface it.
    let text = '';
    try { text = await res.text(); } catch { /* body may be empty */ }
    const detail = igErrorDetail(text);
    const d = detail.toLowerCase();
    log({ authFailure: true, status: res.status, detail: detail || '(no body)' });

    const isHtml = /^\s*</.test(text) ||
      (res.headers.get('content-type') || '').toLowerCase().includes('text/html');

    if (/checkpoint|challenge|verify|confirm|unusual activity|suspicious/.test(d)) {
      return {
        success: false,
        error: {
          code: 'IG_CHECKPOINT', status: res.status,
          message: `Instagram wants this account verified (HTTP ${res.status})${detail ? `: “${detail}”` : ''}. Open instagram.com, complete the on-screen check, then reload this tab.`,
        },
      };
    }
    if (/wait a few minutes|rate.?limit|too many|spam|try again later|temporarily/.test(d)) {
      return {
        success: false,
        error: {
          code: 'IG_RATE_LIMITED', status: res.status,
          message: `Instagram is rate-limiting this session (HTTP ${res.status})${detail ? `: “${detail}”` : ''}. Wait 10–60 minutes — logging out will not help.`,
        },
      };
    }
    if (/(^|[^a-z])(login_required|user_has_logged_out|not logged in|invalid user)([^a-z]|$)/.test(d)) {
      return {
        success: false,
        error: {
          code: 'IG_REQUIRE_LOGIN', status: res.status,
          message: `Instagram says this session is logged out (HTTP ${res.status})${detail ? `: “${detail}”` : ''}. Log out of instagram.com, log back in, then reload the tab.`,
        },
      };
    }
    if (isHtml) {
      return {
        success: false,
        error: {
          code: 'IG_HTML_WALL', status: res.status,
          message: `Instagram answered with an HTML page (HTTP ${res.status}) — a login wall or rate limit, not necessarily a dead session. Reload instagram.com in this tab and retry, or wait a few minutes.`,
        },
      };
    }
    return {
      success: false,
      error: {
        code: 'IG_AUTH_HTTP', status: res.status,
        message: `Instagram returned ${res.status} and refused the session${detail ? `: “${detail}”` : ''}. Log out of instagram.com, log back in, then reload the tab.`,
      },
    };
  }
  if (redirected) {
    return {
      success: false,
      error: {
        code: 'IG_REQUIRE_LOGIN', status: res.status,
        message: 'Instagram redirected the request (usually the login page). Log in at instagram.com and reload the tab.',
      },
    };
  }
  if (!res.ok) {
    return {
      success: false,
      error: { code: 'HTTP', status: res.status, message: `Instagram request failed (HTTP ${res.status}).` },
    };
  }

  let text = '';
  try { text = await res.text(); } catch { /* empty body is fine for raw html checks */ }

  if (raw) return { success: true, text };

  try {
    return { success: true, json: JSON.parse(text) };
  } catch {
    if ((res.headers.get('content-type') || '').includes('text/html') ||
        /^\s*<(!doctype|html)/i.test(text)) {
      return {
        success: false,
        error: {
          code: 'IG_HTML_WALL',
          message: 'Instagram returned an HTML page instead of data (login wall or rate limit). Log out and back in, or wait a few minutes.',
        },
      };
    }
    return {
      success: false,
      error: { code: 'NON_JSON', message: 'Instagram returned a non-JSON response.' },
    };
  }
}

/** Authenticated request against i.instagram.com. */
async function igFetchAuthed(auth, opts, tabId) {
  const res = await doFetch(opts.url, {
    method: opts.method || 'GET',
    headers: { ...auth.headers, ...(opts.headers || {}) },
    body: opts.body || null,
    provider: pageFetchProvider(tabId),
  });
  if (res.success) return res;
  return { success: false, error: { ...res.error, code: res.error.code } };
}

/**
 * Generic entry point used by the panel for every non-profile-media call
 * (web_profile_info, feed-by-id, clips, followings, profile HTML).
 *
 * kind: 'api'   -> https://i.instagram.com + path   (authenticated, mobile API)
 *       'web'   -> https://www.instagram.com + path (authenticated, web API:
 *                  web_profile_info lives here, not on i.instagram.com)
 *       'html'  -> https://www.instagram.com + path (plain HTML, no auth)
 */
async function igRequest(tabId, req) {
  const { path, method = 'GET', body = null, kind = 'api', raw = false, headers = {} } = req || {};

  if (!path || typeof path !== 'string') {
    return { success: false, error: { code: 'REQUEST', message: 'Invalid request path.' } };
  }
  if (kind !== 'api' && kind !== 'web' && kind !== 'html') {
    return { success: false, error: { code: 'REQUEST', message: `Unknown request kind "${kind}".` } };
  }

  if (kind === 'html') {
    return doFetch(path.startsWith('http') ? path : IG_WEB_ORIGIN + path, {
      method,
      headers: { Accept: 'text/html,application/xhtml+xml', ...headers },
      body, raw: true,
      provider: pageFetchProvider(tabId),
    });
  }

  const auth = await resolveAuth(tabId);
  if (auth.error) return { success: false, error: auth.error };

  const origin = kind === 'web' ? IG_WEB_ORIGIN : IG_API_ORIGIN;
  const url = path.startsWith('http') ? path : origin + path;
  const finalHeaders = { ...auth.headers, ...headers };
  // Every POST body this extension builds is URL-encoded. Without an explicit
  // content-type, fetch() labels it text/plain and Instagram can ignore it —
  // e.g. the reels endpoint /api/v1/clips/user/ then returns zero items.
  if (method !== 'GET' && method !== 'HEAD' && body &&
      !Object.keys(finalHeaders).some(k => k.toLowerCase() === 'content-type')) {
    finalHeaders['content-type'] = 'application/x-www-form-urlencoded';
  }
  const res = await doFetch(url, {
    method,
    headers: finalHeaders,
    body,
    raw,
    provider: pageFetchProvider(tabId),
  });
  return res;
}

/* ═══════════════════════════════════════════════════════════════════════════
   4. PROFILE MEDIA  (Bulk-Saver's proven query construction + fallback)
   ═══════════════════════════════════════════════════════════════════════════ */

function parseMediaPayload(json, provider, username) {
  if (json?.errors?.length) {
    throw new IgError('IG_SCHEMA_DELETED', 'Instagram rejected the profile query — reload the page and retry.');
  }

  const conn = json?.data?.[GQL_FIELD];
  const items = provider === 'graphql'
    ? (Array.isArray(conn?.edges) ? conn.edges.map(e => e?.node?.media ?? e?.node).filter(Boolean) : null)
    : json?.items;
  const hasNext = provider === 'graphql' ? conn?.page_info?.has_next_page : json?.more_available;
  const cursor  = provider === 'graphql' ? conn?.page_info?.end_cursor   : json?.next_max_id;

  if (!Array.isArray(items) || typeof hasNext !== 'boolean') {
    // Diagnostic: show exactly what Instagram sent back instead of failing
    // blind. Never log tokens/cookies — only response shape and a short sample.
    try {
      const top = json && typeof json === 'object' ? Object.keys(json) : [];
      const dataKeys = json?.data && typeof json.data === 'object' ? Object.keys(json.data) : [];
      const connKeys = conn && typeof conn === 'object' ? Object.keys(conn) : [];
      log({
        parseShape: true, provider, top, dataKeys, connKeys,
        status: json?.status, errors: Array.isArray(json?.errors)
          ? json.errors.map(e => e?.message || e?.code || String(e)).slice(0, 3) : undefined,
        sample: JSON.stringify(json).slice(0, 300),
      });
    } catch {}
    throw new IgError('IG_SCHEMA_DELETED', 'Instagram changed the response structure — InstaScrap needs updating.');
  }
  if (hasNext && !(typeof cursor === 'string' && cursor.trim())) {
    throw new IgError('CURSOR', 'Instagram did not return a pagination cursor — stopping.');
  }

  // Guard against silently mixing another account's posts into the results.
  const want = String(username || '').trim().toLowerCase();
  for (const it of items) {
    const owner = String(it?.user?.username || '').trim().toLowerCase();
    const coauthored = Array.isArray(it?.coauthor_producers) &&
      it.coauthor_producers.some(u => String(u?.username || '').trim().toLowerCase() === want);
    if (owner && owner !== want && !coauthored) {
      throw new IgError('OWNER', 'Instagram returned posts belonging to a different account than requested — stopping.');
    }
  }

  return { items, hasNext, cursor: hasNext ? cursor : null };
}

async function fetchMediaPage(username, cursor, provider, auth, tabId) {
  if (provider === 'graphql') {
    const spec  = cursor ? GQL_SPEC.next : GQL_SPEC.first;
    const docId = auth.queries?.[spec.name] || spec.id;

    let variables = {
      data: {
        count: 12,
        include_reel_media_seen_timestamp: true,
        include_relationship_info: true,
        latest_besties_reel_media: true,
        latest_reel_media: true,
      },
      username,
      __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
      __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: false,
      __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false,
      ...(cursor ? { after: cursor, first: 12 } : {}),
    };
    // Prefer the page's exact captured variables shape, retargeted to this
    // username/cursor. Falls back to the template above if none was captured.
    const capturedVars = auth.gqlVariables?.[spec.name];
    if (capturedVars) {
      try {
        const v = JSON.parse(capturedVars);
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          v.username = username;
          if (cursor) { v.after = cursor; v.first = 12; }
          variables = v;
        }
      } catch {}
    }

    const baseBody = {
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: spec.name,
      server_timestamps: 'true',
      doc_id: docId,
      variables: JSON.stringify(variables),
    };
    const baseHeaders = {
      'content-type': 'application/x-www-form-urlencoded',
      'x-fb-friendly-name': spec.name,
      'x-root-field-name': GQL_FIELD,
    };

    // Strategy chain, best first. The web endpoint with the page's own tokens
    // is what the working extension uses; the bare i.instagram.com request is
    // kept as a fallback for when the page hasn't emitted a GraphQL POST yet.
    const strategies = [];
    if (auth.gqlTokens) {
      const t = auth.gqlTokens;
      strategies.push({
        name: 'web-captured',
        url: IG_WEB_GRAPHQL_URL,
        headers: { ...baseHeaders, 'x-fb-lsd': t.lsd },
        body: {
          __a: '1', __d: 'www', __comet_req: '7',
          ...baseBody,
          lsd: t.lsd, fb_dtsg: t.fbDtsg, jazoest: t.jazoest,
        },
      });
    }
    strategies.push({ name: 'i-api', url: IG_GRAPHQL_URL, headers: baseHeaders, body: baseBody });

    let lastErr = null;
    let emptyPage = null;
    for (let i = 0; i < strategies.length; i++) {
      const st = strategies[i];
      const res = await igFetchAuthed(auth, {
        url: st.url, method: 'POST',
        headers: st.headers, body: new URLSearchParams(st.body),
      }, tabId);
      if (!res.success) {
        lastErr = new IgError(res.error.code, res.error.message, res.error.status, res.error.retryAfter);
        log({ gqlStrategy: st.name, failed: res.error.code });
        continue;
      }
      let page;
      try {
        page = parseMediaPayload(res.json, 'graphql', username);
      } catch (err) {
        lastErr = err;
        log({ gqlStrategy: st.name, parseFailed: err.code });
        continue;
      }
      // A valid-but-empty FIRST page usually means a rejected request, not an
      // empty profile. Only try the next strategy while one remains; the final
      // strategy's empty result is still returned as an empty page.
      if (!cursor && page.items.length === 0 && i < strategies.length - 1) {
        log({ gqlStrategy: st.name, emptyFirstPage: true, tryingNext: strategies[i + 1].name });
        emptyPage = page;
        continue;
      }
      log({ gqlStrategy: st.name, posts: page.items.length, hasNext: page.hasNext });
      return page;
    }
    if (emptyPage) return emptyPage;
    throw lastErr || new IgError('IG_SCHEMA_DELETED', 'Instagram returned no profile data — reload the profile and retry.');
  }

  // REST fallback: /api/v1/feed/user/<username>/username/?count=12
  let url = `${IG_API_ORIGIN}/api/v1/feed/user/${encodeURIComponent(username)}/username/?count=12`;
  if (cursor) url += `&max_id=${encodeURIComponent(cursor)}`;

  const res = await igFetchAuthed(auth, { url, method: 'GET', headers: {} }, tabId);
  if (!res.success) {
    throw new IgError(res.error.code, res.error.message, res.error.status, res.error.retryAfter);
  }
  return parseMediaPayload(res.json, 'feed', username);
}

/** Soft check — the panel may legitimately run from any Instagram page. */
async function verifyTab(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch {
    return { code: 'PAGE_UNAVAILABLE', message: 'The Instagram tab was closed. Reopen the profile and try again.' };
  }
  if (!tab?.url) {
    return { code: 'PAGE_UNAVAILABLE', message: 'Could not read the Instagram tab address. Reload it and try again.' };
  }
  let u;
  try { u = new URL(tab.url); } catch { return null; }
  if (u.hostname !== 'instagram.com' && !u.hostname.endsWith('.instagram.com')) {
    return { code: 'REQUEST', message: 'The Instagram tab has navigated away from instagram.com — go back and reload.' };
  }
  return null;
}

// GraphQL problems worth retrying over the REST feed (first page only).
const FALLBACK_CODES = ['IG_HTML_WALL', 'NON_JSON', 'IG_REQUIRE_LOGIN', 'IG_SCHEMA_DELETED', 'IG_AUTH_HTTP', 'QUERY'];

async function profileMediaPage(tabId, req) {
  const username = String(req?.username || '').trim();
  const next     = req?.next || null;

  if (!/^[\w.]{1,30}$/.test(username)) {
    return { success: false, error: { code: 'REQUEST', message: 'That is not a valid Instagram username.' } };
  }
  if (next && next.provider !== 'graphql' && next.provider !== 'feed') {
    return { success: false, error: { code: 'CURSOR', message: 'Invalid pagination cursor.' } };
  }
  if (next && (typeof next.cursor !== 'string' || !next.cursor.trim() || next.cursor.length > 20000)) {
    return { success: false, error: { code: 'CURSOR', message: 'Invalid pagination cursor.' } };
  }

  const tabProblem = await verifyTab(tabId);
  if (tabProblem) return { success: false, error: tabProblem };

  const auth = await resolveAuth(tabId);
  if (auth.error) return { success: false, error: auth.error };

  const provider = next?.provider || 'graphql';
  const cursor   = next?.cursor || null;

  try {
    const page = await fetchMediaPage(username, cursor, provider, auth, tabId);
    if (page.cursor && cursor && page.cursor === cursor) {
      throw new IgError('CURSOR', 'Instagram repeated the same cursor — stopping to avoid an endless loop.');
    }
    log({ provider, posts: page.items.length, hasNext: page.hasNext });
    return {
      success: true,
      provider,
      items: page.items,
      postCount: page.items.length,
      next: page.hasNext ? { provider, cursor: page.cursor } : null,
    };
  } catch (err) {
    if (!(err instanceof IgError)) throw err;

    if (!next && FALLBACK_CODES.includes(err.code)) {
      log({ graphqlFailed: err.code, fallingBackTo: 'feed' });
      try {
        const page = await fetchMediaPage(username, null, 'feed', auth, tabId);
        log({ provider: 'feed', posts: page.items.length, hasNext: page.hasNext });
        return {
          success: true,
          provider: 'feed',
          items: page.items,
          postCount: page.items.length,
          next: page.hasNext ? { provider: 'feed', cursor: page.cursor } : null,
        };
      } catch (err2) {
        return { success: false, error: toErrorPayload(err2) };
      }
    }

    return { success: false, error: toErrorPayload(err) };
  }
}

function toErrorPayload(err) {
  return {
    code: err?.code || 'NETWORK',
    status: err?.status,
    retryAfter: err?.retryAfter,
    message: err?.message || String(err),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   5. MESSAGE API
   ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Guarantee exactly one sendResponse per message. Without this, a synchronous
 * throw or a rejected promise inside an async handler leaves the port unanswered
 * and Chrome reports "The message port closed before a response" to the panel,
 * which hides the real cause.
 */
function respondOnce(sendResponse) {
  let sent = false;
  return payload => {
    if (sent) return;
    sent = true;
    try { sendResponse(payload); }
    catch (err) { console.warn('[InstaScrap] sendResponse failed:', err); }
  };
}

const IG_API_ACTIONS = ['getProfileMediaPage', 'igRequest', 'igAuthStatus'];

function handleIgApiMessage(msg, sender, sendResponse) {
  const action = msg && msg.action;
  if (!IG_API_ACTIONS.includes(action)) return false;

  const tabId   = sender.tab?.id ?? msg.tabId ?? null;
  const respond = respondOnce(sendResponse);

  try {
    switch (action) {
      case 'getProfileMediaPage':
        profileMediaPage(tabId, msg)
          .then(respond, err => respond({ success: false, error: toErrorPayload(err) }));
        return true;

      case 'igRequest':
        igRequest(tabId, msg)
          .then(respond, err => respond({ success: false, error: toErrorPayload(err) }));
        return true;

      case 'igAuthStatus':
        authStatus(tabId)
          .then(respond, err => respond({
            hasTab: tabId != null, ready: false, message: err?.message || String(err),
          }));
        return true;
    }
  } catch (err) {
    // A synchronous failure inside the handler itself.
    respond({ success: false, error: toErrorPayload(err) });
    return true;
  }
  return false;
}
