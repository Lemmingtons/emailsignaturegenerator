import './site-facts.js';

export const OAUTH_ACCESS_PREFIX = 'esg_oauth_';
export const OAUTH_SCOPES = Object.freeze(['templates:read', 'brand:extract', 'signatures:generate']);

const ACCESS_AUD = 'signature-oauth-access-v1';
const REQUEST_AUD = 'signature-oauth-request-v1';
const CODE_TTL = 300; // 5 minutes
const REQUEST_TTL = 300; // 5 minutes
const ACCESS_TTL = 3600; // 1 hour
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 days sliding (Persistent Linking)
const CLOCK_SKEW = 60;

const ALLOWED_REDIRECT_HOSTS = new Set([
  'oauth-redirect.googleusercontent.com',
  'oauth-redirect-sandbox.googleusercontent.com',
  'oauth-redirect-test.googleusercontent.com',
]);

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_RE = /^[\x20-\x7e]{1,512}$/;
const AUTH_METHODS = new Set(['client_secret_post', 'client_secret_basic', 'none']);

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, private',
  Pragma: 'no-cache',
  Vary: 'Authorization',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

const CONSENT_CSP = "default-src 'none'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const SCOPE_LABELS = Object.freeze({
  'templates:read': 'Read the available signature templates and your plan limits.',
  'brand:extract': 'Extract company logos, brand colours, and contact links from public websites.',
  'signatures:generate': 'Generate email signatures within your plan’s batch limit.',
});

const now = () => Math.floor(Date.now() / 1000);
const encode = (value) => new TextEncoder().encode(value);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function base64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomHex(byteLength) {
  return hex(crypto.getRandomValues(new Uint8Array(byteLength)));
}

function randomToken(prefix, byteLength = 32) {
  return prefix + base64url(crypto.getRandomValues(new Uint8Array(byteLength)).buffer);
}

async function sha256Hex(value) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(value))));
}

async function sha256Base64url(value) {
  return base64url(await crypto.subtle.digest('SHA-256', encode(value)));
}

async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encode(a)),
    crypto.subtle.digest('SHA-256', encode(b)),
  ]);
  const ua = new Uint8Array(da);
  const ub = new Uint8Array(db);
  let diff = a.length ^ b.length;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

// Normalizes IPv6 client addresses to their /48 prefix so callers cannot rotate
// host bits inside an IPv6 allocation to bypass per-IP rate limits.
function normalizeRateLimitIp(rawIp) {
  const ip = String(rawIp || 'local').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const zoneIndex = ip.indexOf('%');
  const bare = zoneIndex >= 0 ? ip.slice(0, zoneIndex) : ip;
  const halves = bare.split('::');
  if (halves.length > 2) return ip;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return ip;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return ip;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return ip;
  return full.slice(0, 3).map((group) => group.padStart(4, '0')).join(':') + '::/48';
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function oauthError(status, error, description = '', headers = {}) {
  if (status >= 500) console.error(JSON.stringify({ event: 'oauth_error', status, code: error }));
  const body = description ? { error, error_description: description } : { error };
  return jsonResponse(body, status, headers);
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, private',
      Pragma: 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': CONSENT_CSP,
    },
  });
}

// Strict Google Connected Apps Redirect URI allowlist.
// Only permits HTTPS URLs on Google's documented OAuth redirect hosts under /r/* or /a/*,
// with no query strings, fragments, credentials, ports, or traversal segments.
export function isAllowedGoogleRedirectUri(uri) {
  if (typeof uri !== 'string' || uri.length < 20 || uri.length > 2048) return false;
  if (/[\u0000-\u001f\u007f\s\\?#]/.test(uri)) return false;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '' || parsed.search !== '' || parsed.hash !== '') return false;
  if (!ALLOWED_REDIRECT_HOSTS.has(parsed.hostname)) return false;
  const expectedPrefix = `https://${parsed.hostname}/`;
  if (!uri.startsWith(expectedPrefix)) return false;
  if (parsed.href !== uri) return false;
  const rawPath = uri.slice(expectedPrefix.length - 1);
  if (/%(?:2e|2f|5c)/i.test(rawPath) || rawPath.includes('//')) return false;
  if (parsed.pathname !== rawPath) return false;
  const segments = parsed.pathname.slice(1).split('/');
  if (segments.length < 2) return false;
  if (segments[0] !== 'r' && segments[0] !== 'a') return false;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || seg === '.' || seg === '..') return false;
    if (!/^[A-Za-z0-9._~:@!$&'()*+,;=-]+$/.test(seg)) return false;
  }
  return true;
}

export function oauthServerMetadata(origin) {
  const base = origin || globalThis.SiteFacts.origin;
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    revocation_endpoint: `${base}/oauth/revoke`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    revocation_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
    scopes_supported: [...OAUTH_SCOPES],
  };
}

export function oauthProtectedResourceMetadata(origin) {
  const base = origin || globalThis.SiteFacts.origin;
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
  };
}

function parseScopes(raw, allowed = OAUTH_SCOPES) {
  if (raw === undefined || raw === null || raw === '') return [...allowed];
  if (typeof raw !== 'string' || raw.length > 256) return null;
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return [...allowed];
  const unique = [];
  for (const part of parts) {
    if (!allowed.includes(part)) return null;
    if (!unique.includes(part)) unique.push(part);
  }
  return unique;
}

function sanitizeClientName(value) {
  if (value === undefined || value === null || value === '') return 'Connected App';
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned || cleaned.length > 100 || /[<>]/.test(cleaned)) return null;
  return cleaned;
}

function parseStaticRedirectUris(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let candidates = [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return [];
      candidates = parsed;
    } catch {
      return [];
    }
  } else {
    candidates = trimmed.split(',').map((item) => item.trim()).filter(Boolean);
  }
  if (!candidates.length || candidates.length > 10) return [];
  const valid = [];
  for (const uri of candidates) {
    if (!isAllowedGoogleRedirectUri(uri)) return [];
    if (!valid.includes(uri)) valid.push(uri);
  }
  return valid;
}

function validateResourceIndicator(resource, url, env) {
  if (resource === undefined || resource === null || resource === '') return true;
  if (typeof resource !== 'string' || resource.length > 256) return false;
  const expectedOrigin = env.SANDBOX_MODE === 'true' ? url.origin : globalThis.SiteFacts.origin;
  const normalized = resource.replace(/\/+$/, '');
  return normalized === expectedOrigin || normalized === `${expectedOrigin}/mcp`;
}

async function readTextCapped(request, maxBytes) {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    return { error: oauthError(413, 'invalid_request', 'Request body too large') };
  }
  if (!request.body) return { error: oauthError(400, 'invalid_request', 'Request body is required') };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        return { error: oauthError(413, 'invalid_request', 'Request body too large') };
      }
      chunks.push(value);
    }
  } catch {
    return { error: oauthError(400, 'invalid_request', 'Could not read request body') };
  } finally {
    reader.releaseLock();
  }
  if (!size) return { error: oauthError(400, 'invalid_request', 'Request body is required') };
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { error: oauthError(400, 'invalid_request', 'Request body must be valid UTF-8') };
  }
}

async function readFormParams(request, maxBytes) {
  if (request.headers.has('Content-Encoding') && request.headers.get('Content-Encoding').trim().toLowerCase() !== 'identity') {
    return { error: oauthError(415, 'invalid_request', 'Encoded request bodies are not supported') };
  }
  const contentType = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    return { error: oauthError(415, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded') };
  }
  const raw = await readTextCapped(request, maxBytes);
  if (raw.error) return raw;
  const search = new URLSearchParams(raw.text);
  const params = Object.create(null);
  for (const [key, value] of search.entries()) {
    if (Object.hasOwn(params, key)) {
      return { error: oauthError(400, 'invalid_request', 'Duplicate OAuth parameter') };
    }
    params[key] = value;
  }
  return { params };
}

function parseBasicAuth(header) {
  if (!header) return null;
  const match = /^Basic ([A-Za-z0-9+/=]{4,4096})$/i.exec(header.trim());
  if (!match) return { invalid: true };
  let decoded;
  try {
    decoded = atob(match[1]);
  } catch {
    return { invalid: true };
  }
  const colon = decoded.indexOf(':');
  if (colon <= 0) return { invalid: true };
  const rawId = decoded.slice(0, colon);
  const rawSecret = decoded.slice(colon + 1);
  try {
    return {
      clientId: decodeURIComponent(rawId.replace(/\+/g, ' ')),
      clientSecret: decodeURIComponent(rawSecret.replace(/\+/g, ' ')),
    };
  } catch {
    return { invalid: true };
  }
}

function renderErrorPage(title, message) {
  const facts = globalThis.SiteFacts;
  const support = escapeHtml(facts.supportEmail);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)} | ${escapeHtml(facts.siteName)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/css/styles.css">
  <link rel="stylesheet" href="/css/connect-agent.css">
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>
  <header class="site-header"><a class="site-logo" href="/">Email Signature Generator</a><nav class="site-nav" aria-label="Main navigation"><a href="/email-signature-templates">Templates</a><a href="/bulk">Bulk signatures</a><a href="/generator" class="nav-cta">Create Signature</a></nav></header>
  <main id="main-content" class="agent-connect">
    <p class="agent-eyebrow">CONNECTION ERROR</p>
    <h1>${escapeHtml(title)}</h1>
    <p class="agent-alert" role="alert">${escapeHtml(message)}</p>
    <p class="agent-muted">Need help? Email <a href="mailto:${support}">${support}</a>.</p>
    <p class="agent-back"><a href="/bulk">Back to bulk signatures</a></p>
  </main>
</body>
</html>`;
}

function renderConsentPage({ clientName, redirectTarget, unverifiedName, scopes, requestToken }) {
  const facts = globalThis.SiteFacts;
  const scopeItems = scopes
    .map((scope) => `<li>${escapeHtml(SCOPE_LABELS[scope] || scope)}</li>`)
    .join('');
  const nameNotice = unverifiedName
    ? '<p class="agent-muted">This name was supplied during app registration and has not been independently verified. Only approve a connection you just started.</p>'
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>Authorize connected app | ${escapeHtml(facts.siteName)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/css/styles.css">
  <link rel="stylesheet" href="/css/connect-agent.css">
</head>
<body>
  <a class="skip-link" href="#main-content">Skip to content</a>
  <header class="site-header"><a class="site-logo" href="/">Email Signature Generator</a><nav class="site-nav" aria-label="Main navigation"><a href="/email-signature-templates">Templates</a><a href="/bulk">Bulk signatures</a><a href="/generator" class="nav-cta">Create Signature</a></nav></header>
  <main id="main-content" class="agent-connect">
    <p class="agent-eyebrow">CONNECTED APP AUTHORIZATION</p>
    <h1>Connect ${escapeHtml(clientName)}.</h1>
    <p class="agent-intro">Allow this connected app to use your paid Email Signature Generator plan. Your purchase access stays in this browser.</p>
    <noscript><p class="agent-alert">Enable JavaScript to review and approve this connection.</p></noscript>
    <p id="oauth-status" class="agent-status" role="status">Checking your purchase…</p>
    <p id="oauth-error" class="agent-alert" role="alert" hidden></p>
    <section id="oauth-details" class="agent-card" aria-labelledby="oauth-request-heading">
      <p class="agent-eyebrow">PERMISSIONS REQUESTED</p>
      <h2 id="oauth-request-heading">${escapeHtml(clientName)}</h2>
      ${nameNotice}
      <p class="agent-muted">Approving redirects back to <strong>${escapeHtml(redirectTarget)}</strong>. Only approve a connection you just started.</p>
      <div class="agent-permissions">
        <h3>You’re allowing it to</h3>
        <ul>${scopeItems}</ul>
        <p>It cannot read saved signatures, manage your purchase, upload hosted images, or send email. You can revoke access at any time from <a href="/bulk#api-heading">Bulk signatures</a> or your connected app settings.</p>
      </div>
      <p id="purchase-status" class="agent-muted" role="status">Checking your purchase…</p>
      <button type="button" id="retry-purchase" class="btn btn-secondary" hidden>Check my purchase again</button>
      <p id="purchase-help" class="agent-alert" hidden>Open this link in the browser where you purchased access. Using another browser? Open your access link there first (use “Copy my access link” in the <a href="/generator" target="_blank" rel="noopener">signature builder</a>), or email <a id="purchase-support" href="#"></a>. Then restart the connection from your app.</p>
      <form id="oauth-consent-form">
        <input type="hidden" id="oauth-request-token" value="${escapeHtml(requestToken)}">
        <button id="oauth-approve" class="btn btn-primary" type="submit" disabled>Allow access</button>
        <button id="oauth-deny" class="btn btn-secondary" type="button">Cancel</button>
      </form>
    </section>
    <p class="agent-back"><a href="/bulk">Back to bulk signatures</a></p>
  </main>
  <script src="/js/site-facts.js"></script>
  <script src="/js/oauth-authorize.js"></script>
</body>
</html>`;
}

export function createOAuthServer({ signJwt, verifyJwt, bulkAccess, readJsonObject, isEntitlementRevoked, uploadBucket }) {
  async function checkLimit(env, key) {
    if (typeof env.RATE_LIMIT?.limit !== 'function') {
      return oauthError(503, 'temporarily_unavailable', 'Rate limit unavailable');
    }
    let result;
    try {
      result = await env.RATE_LIMIT.limit({ key });
    } catch {
      return oauthError(503, 'temporarily_unavailable', 'Rate limit unavailable');
    }
    if (!result || typeof result.success !== 'boolean') {
      return oauthError(503, 'temporarily_unavailable', 'Rate limit unavailable');
    }
    if (!result.success) {
      return oauthError(429, 'rate_limited', 'Too many requests', { 'Retry-After': '60' });
    }
    return null;
  }

  async function limitByIp(request, env, action) {
    const ip = normalizeRateLimitIp(request.headers.get('CF-Connecting-IP') || 'local');
    return checkLimit(env, `oauth:${action}:${await sha256Hex(ip)}`);
  }

  async function lookupClient(clientId, env) {
    if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) return null;
    if (typeof env.OAUTH_STATIC_CLIENT_ID === 'string' && env.OAUTH_STATIC_CLIENT_ID &&
        typeof env.OAUTH_STATIC_CLIENT_SECRET === 'string' && env.OAUTH_STATIC_CLIENT_SECRET &&
        await constantTimeEqual(clientId, env.OAUTH_STATIC_CLIENT_ID)) {
      const staticRedirects = parseStaticRedirectUris(env.OAUTH_STATIC_REDIRECT_URIS);
      if (!staticRedirects.length) return null;
      return {
        clientId: env.OAUTH_STATIC_CLIENT_ID,
        clientName: 'Google Connected Apps',
        authMethod: 'static',
        staticSecret: env.OAUTH_STATIC_CLIENT_SECRET,
        redirectUris: staticRedirects,
        grantTypes: ['authorization_code', 'refresh_token'],
        scopes: [...OAUTH_SCOPES],
      };
    }
    const bucket = uploadBucket(env);
    if (!bucket) return null;
    const stored = await readJsonObject(bucket, `oauth/clients/${clientId}.json`);
    if (!stored || stored.clientId !== clientId || !Array.isArray(stored.redirectUris) || !stored.redirectUris.length) {
      return null;
    }
    if (!AUTH_METHODS.has(stored.authMethod)) return null;
    return stored;
  }

  function clientAllowsRedirectUri(client, redirectUri) {
    if (!isAllowedGoogleRedirectUri(redirectUri)) return false;
    return Array.isArray(client.redirectUris) && client.redirectUris.includes(redirectUri);
  }

  function clientAllowsRefresh(client) {
    if (client.authMethod === 'none') return false;
    if (client.authMethod === 'static') return true;
    return Array.isArray(client.grantTypes) && client.grantTypes.includes('refresh_token');
  }

  async function verifyEntitlementAndNonce(bucket, entitlementId, ownerId, expectedNonce) {
    if (typeof entitlementId !== 'string' || !/^ent_[A-Za-z0-9_-]{40,64}$/.test(entitlementId)) return null;
    if (typeof ownerId !== 'string' || !ownerId) return null;
    if (typeof expectedNonce !== 'string' || !/^[a-f0-9]{48}$/.test(expectedNonce)) return null;
    const [revoked, entitlement, bulkState] = await Promise.all([
      isEntitlementRevoked(bucket, entitlementId),
      readJsonObject(bucket, `entitlements/active/${entitlementId}.json`),
      readJsonObject(bucket, `bulk-api/access/${ownerId}.json`),
    ]);
    if (revoked) return null;
    if (!entitlement || entitlement.status !== 'active' || entitlement.entitlementId !== entitlementId || !['pro', 'team'].includes(entitlement.plan)) {
      return null;
    }
    if (!bulkState || bulkState.active !== true || bulkState.nonce !== expectedNonce) return null;
    return {
      plan: entitlement.plan,
      maxRows: entitlement.plan === 'team' ? globalThis.SiteFacts.bulkMaxRows : globalThis.SiteFacts.bulkIndividualMaxRows,
    };
  }

  async function authenticateClient(request, params, env) {
    const authHeader = request.headers.get('Authorization') || '';
    const basic = parseBasicAuth(authHeader);
    if (basic?.invalid) {
      return { error: oauthError(401, 'invalid_client', 'Malformed Basic credentials', { 'WWW-Authenticate': 'Basic' }) };
    }
    const bodyClientId = typeof params.client_id === 'string' ? params.client_id : '';
    const bodyClientSecret = typeof params.client_secret === 'string' ? params.client_secret : '';
    if (basic && bodyClientSecret) {
      return { error: oauthError(400, 'invalid_request', 'Use only one client authentication method') };
    }
    if (basic && bodyClientId && bodyClientId !== basic.clientId) {
      return { error: oauthError(400, 'invalid_request', 'Conflicting client_id values') };
    }
    const clientId = basic ? basic.clientId : bodyClientId;
    const clientSecret = basic ? basic.clientSecret : bodyClientSecret;
    const method = basic ? 'client_secret_basic' : (bodyClientSecret ? 'client_secret_post' : 'none');
    const authFailHeaders = basic ? { 'WWW-Authenticate': 'Basic' } : {};
    const client = await lookupClient(clientId, env);
    if (!client) {
      return { error: oauthError(401, 'invalid_client', 'Unknown client', authFailHeaders) };
    }
    if (client.authMethod === 'static') {
      if (!clientSecret || !await constantTimeEqual(clientSecret, client.staticSecret)) {
        return { error: oauthError(401, 'invalid_client', 'Client authentication failed', authFailHeaders) };
      }
      return { client };
    }
    if (client.authMethod === 'none') {
      if (method !== 'none') {
        return { error: oauthError(401, 'invalid_client', 'Unexpected client secret for public client', authFailHeaders) };
      }
      return { client };
    }
    if (client.authMethod !== method || !clientSecret || typeof client.clientSecretHash !== 'string' || !/^[a-f0-9]{64}$/.test(client.clientSecretHash)) {
      return { error: oauthError(401, 'invalid_client', 'Client authentication failed', authFailHeaders) };
    }
    const secretHash = await sha256Hex(clientSecret);
    if (!await constantTimeEqual(secretHash, client.clientSecretHash)) {
      return { error: oauthError(401, 'invalid_client', 'Client authentication failed', authFailHeaders) };
    }
    return { client };
  }

  async function validateAuthorizeParams(params, url, env) {
    const clientId = params.client_id;
    const redirectUri = params.redirect_uri;
    const client = await lookupClient(clientId, env);
    if (!client) return { error: 'invalid_client', message: 'This application is not registered.' };
    if (!clientAllowsRedirectUri(client, redirectUri)) {
      return { error: 'invalid_redirect_uri', message: 'The redirect address is not permitted for this application.' };
    }
    if (params.response_type !== 'code') {
      return { error: 'unsupported_response_type', message: 'Only authorization code requests (response_type=code) are supported.' };
    }
    if (params.code_challenge_method !== 'S256') {
      return { error: 'invalid_request', message: 'PKCE with code_challenge_method=S256 is required.' };
    }
    if (typeof params.code_challenge !== 'string' || !CODE_CHALLENGE_RE.test(params.code_challenge)) {
      return { error: 'invalid_request', message: 'A valid S256 PKCE code_challenge is required.' };
    }
    const state = params.state === undefined || params.state === null ? '' : params.state;
    if (typeof state !== 'string' || (state !== '' && !STATE_RE.test(state))) {
      return { error: 'invalid_request', message: 'The state parameter is invalid.' };
    }
    const allowedScopes = Array.isArray(client.scopes) && client.scopes.length ? client.scopes : OAUTH_SCOPES;
    const scopes = parseScopes(params.scope, allowedScopes);
    if (!scopes) {
      return { error: 'invalid_scope', message: 'One or more requested scopes are not supported.' };
    }
    if (!validateResourceIndicator(params.resource, url, env)) {
      return { error: 'invalid_target', message: 'Resource indicator does not match this MCP server.' };
    }
    return {
      client,
      clientId: client.clientId,
      clientName: client.clientName || 'Connected App',
      redirectUri,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: 'S256',
      scopes,
      state,
    };
  }

  async function mintAccessToken(env, { entitlementId, nonce, grantHash, clientId, scopes, issuedAt }) {
    const token = await signJwt({
      aud: ACCESS_AUD,
      sub: entitlementId,
      ent: 1,
      bkv: nonce,
      gid: grantHash,
      cid: clientId,
      scp: scopes,
      iat: issuedAt,
      exp: issuedAt + ACCESS_TTL,
    }, `${ACCESS_AUD}:${env.PRO_SIGNING_SECRET}`);
    return OAUTH_ACCESS_PREFIX + token;
  }

  async function revokeGrantByHash(bucket, grantHash, expectedClientId, { tombstoneIfMissing = false } = {}) {
    const path = `oauth/grants/${grantHash}.json`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const obj = await bucket.get(path);
      if (!obj) {
        if (!tombstoneIfMissing) return true;
        // Write a revoked tombstone so a racing grant creation fails closed on etagDoesNotMatch.
        const tombstone = {
          version: 1,
          status: 'revoked',
          clientId: expectedClientId || '',
          revokedAt: now(),
        };
        const written = await bucket.put(path, JSON.stringify(tombstone), {
          httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
          onlyIf: { etagDoesNotMatch: '*' },
        });
        if (written !== null) return true;
        continue;
      }
      if (!obj.etag) return false;
      let grant = null;
      try { grant = JSON.parse(await obj.text()); } catch { return true; }
      if (!grant || (expectedClientId && grant.clientId && grant.clientId !== expectedClientId)) return true;
      if (grant.status === 'revoked') return true;
      const written = await bucket.put(path, JSON.stringify({ ...grant, status: 'revoked', revokedAt: now() }), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
        onlyIf: { etagMatches: obj.etag },
      });
      if (written !== null) return true;
    }
    return false;
  }

  async function handleRegister(request, env, url) {
    if (request.method !== 'POST') return oauthError(405, 'invalid_request', 'Use POST', { Allow: 'POST' });
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return oauthError(403, 'invalid_request', 'Origin not allowed');
    if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return oauthError(415, 'invalid_request', 'Content-Type must be application/json');
    }
    if (request.headers.has('Content-Encoding') && request.headers.get('Content-Encoding').trim().toLowerCase() !== 'identity') {
      return oauthError(415, 'invalid_request', 'Encoded request bodies are not supported');
    }
    const bucket = uploadBucket(env);
    if (!env.PRO_SIGNING_SECRET || !bucket) return oauthError(503, 'temporarily_unavailable', 'OAuth service unavailable');
    const limited = await limitByIp(request, env, 'register');
    if (limited) return limited;

    // Gate dynamic client registration to prevent unauthenticated R2 write amplification:
    // require either an RFC 7591 initial access token (OAUTH_DCR_INITIAL_TOKEN) or explicit opt-in (OAUTH_DCR_ENABLED=true).
    const initialToken = typeof env.OAUTH_DCR_INITIAL_TOKEN === 'string' ? env.OAUTH_DCR_INITIAL_TOKEN.trim() : '';
    if (initialToken) {
      const provided = /^Bearer (\S{1,4096})$/i.exec(request.headers.get('Authorization') || '')?.[1] || '';
      if (!provided || !await constantTimeEqual(provided, initialToken)) {
        return oauthError(401, 'invalid_token', 'Valid registration access token required', { 'WWW-Authenticate': 'Bearer' });
      }
    } else if (env.OAUTH_DCR_ENABLED !== 'true') {
      return oauthError(403, 'registration_not_supported', 'Dynamic client registration is not enabled');
    }

    const raw = await readTextCapped(request, 4096);
    if (raw.error) return raw.error;
    let body;
    try {
      body = JSON.parse(raw.text);
    } catch {
      return oauthError(400, 'invalid_client_metadata', 'Invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthError(400, 'invalid_client_metadata', 'Registration body must be a JSON object');
    }
    if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10) {
      return oauthError(400, 'invalid_redirect_uri', 'redirect_uris must be a non-empty array of at most 10 URIs');
    }
    const dcrRedirectPrefix = typeof env.OAUTH_DCR_REDIRECT_PREFIX === 'string' ? env.OAUTH_DCR_REDIRECT_PREFIX.trim() : '';
    const redirectUris = [];
    for (const uri of body.redirect_uris) {
      if (!isAllowedGoogleRedirectUri(uri)) {
        return oauthError(400, 'invalid_redirect_uri', 'Only official Google Connected Apps redirect URIs are permitted');
      }
      if (dcrRedirectPrefix && !uri.startsWith(dcrRedirectPrefix)) {
        return oauthError(400, 'invalid_redirect_uri', 'Redirect URI does not match allowed application prefix');
      }
      if (!redirectUris.includes(uri)) redirectUris.push(uri);
    }
    const clientName = sanitizeClientName(body.client_name);
    if (!clientName) {
      return oauthError(400, 'invalid_client_metadata', 'Invalid client_name');
    }
    const authMethod = body.token_endpoint_auth_method === undefined ? 'client_secret_post' : body.token_endpoint_auth_method;
    if (typeof authMethod !== 'string' || !AUTH_METHODS.has(authMethod)) {
      return oauthError(400, 'invalid_client_metadata', 'Unsupported token_endpoint_auth_method');
    }
    const defaultGrantTypes = authMethod === 'none' ? ['authorization_code'] : ['authorization_code', 'refresh_token'];
    const grantTypes = body.grant_types === undefined ? defaultGrantTypes : body.grant_types;
    if (!Array.isArray(grantTypes) || !grantTypes.length ||
        !grantTypes.includes('authorization_code') ||
        grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
      return oauthError(400, 'invalid_client_metadata', 'Unsupported grant_types');
    }
    // OAuth 2.1 §4.3.1: non-rotating refresh tokens require confidential client authentication.
    if (authMethod === 'none' && grantTypes.includes('refresh_token')) {
      return oauthError(400, 'invalid_client_metadata', 'Confidential client authentication is required for refresh_token grants');
    }
    const responseTypes = body.response_types === undefined ? ['code'] : body.response_types;
    if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== 'code') {
      return oauthError(400, 'invalid_client_metadata', 'Only response_types=["code"] is supported');
    }
    const scopes = parseScopes(body.scope, OAUTH_SCOPES);
    if (!scopes) {
      return oauthError(400, 'invalid_client_metadata', 'Unsupported scope');
    }

    const clientId = 'esg_cid_' + randomHex(16);
    const issuedAt = now();
    const clientSecret = authMethod === 'none' ? '' : 'esg_cs_' + randomHex(24);
    const record = {
      version: 1,
      clientId,
      clientName,
      redirectUris,
      grantTypes: [...new Set(grantTypes)],
      responseTypes: ['code'],
      authMethod,
      ...(clientSecret ? { clientSecretHash: await sha256Hex(clientSecret) } : {}),
      scopes,
      issuedAt,
    };
    const written = await bucket.put(`oauth/clients/${clientId}.json`, JSON.stringify(record), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (written === null) return oauthError(503, 'temporarily_unavailable', 'Could not register client');

    return jsonResponse({
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: record.grantTypes,
      response_types: record.responseTypes,
      token_endpoint_auth_method: authMethod,
      scope: scopes.join(' '),
    }, 201);
  }

  async function handleAuthorize(request, env, url) {
    if (request.method !== 'GET' && request.method !== 'POST') {
      return oauthError(405, 'invalid_request', 'Use GET or POST', { Allow: 'GET, POST' });
    }
    const bucket = uploadBucket(env);
    if (!env.PRO_SIGNING_SECRET || !bucket) {
      if (request.method === 'GET') {
        return htmlResponse(renderErrorPage('Authorization unavailable', 'The OAuth service is temporarily unavailable. Please try again shortly.'), 503);
      }
      return oauthError(503, 'temporarily_unavailable', 'OAuth service unavailable');
    }

    if (request.method === 'GET') {
      const limited = await limitByIp(request, env, 'authorize-get');
      if (limited) {
        return htmlResponse(renderErrorPage(
          limited.status === 429 ? 'Too many requests' : 'Authorization unavailable',
          limited.status === 429 ? 'Please wait a minute and start the connection again.' : 'The OAuth service is temporarily unavailable.'
        ), limited.status);
      }
      const queryParams = Object.create(null);
      for (const [key, value] of url.searchParams.entries()) {
        if (Object.hasOwn(queryParams, key)) {
          return htmlResponse(renderErrorPage('Invalid authorization request', 'Duplicate OAuth parameters are not allowed.'), 400);
        }
        queryParams[key] = value;
      }
      const validated = await validateAuthorizeParams(queryParams, url, env);
      if (validated.error) {
        return htmlResponse(renderErrorPage('Invalid authorization request', validated.message), 400);
      }
      const issuedAt = now();
      const requestToken = await signJwt({
        aud: REQUEST_AUD,
        cid: validated.clientId,
        ruri: validated.redirectUri,
        ch: validated.codeChallenge,
        scp: validated.scopes,
        st: validated.state,
        iat: issuedAt,
        exp: issuedAt + REQUEST_TTL,
      }, `${REQUEST_AUD}:${env.PRO_SIGNING_SECRET}`);
      const parsedRedirect = new URL(validated.redirectUri);
      return htmlResponse(renderConsentPage({
        clientName: validated.clientName,
        redirectTarget: `${parsedRedirect.hostname}${parsedRedirect.pathname}`,
        unverifiedName: validated.client.authMethod !== 'static',
        scopes: validated.scopes,
        requestToken,
      }), 200);
    }

    // POST /oauth/authorize — buyer approval or denial from consent page.
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return oauthError(403, 'invalid_request', 'Origin not allowed');
    if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return oauthError(415, 'invalid_request', 'Content-Type must be application/json');
    }
    if (request.headers.has('Content-Encoding') && request.headers.get('Content-Encoding').trim().toLowerCase() !== 'identity') {
      return oauthError(415, 'invalid_request', 'Encoded request bodies are not supported');
    }
    const limited = await limitByIp(request, env, 'authorize-post');
    if (limited) return limited;

    const raw = await readTextCapped(request, 8192);
    if (raw.error) return raw.error;
    let body;
    try {
      body = JSON.parse(raw.text);
    } catch {
      return oauthError(400, 'invalid_request', 'Invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthError(400, 'invalid_request', 'Invalid request body');
    }
    const decision = body.decision === undefined ? 'approve' : body.decision;
    if (decision !== 'approve' && decision !== 'deny') {
      return oauthError(400, 'invalid_request', 'Invalid authorization decision');
    }

    // Strictly require a server-signed request_token emitted by GET /oauth/authorize.
    if (typeof body.request_token !== 'string' || !body.request_token || body.request_token.length > 4096) {
      return oauthError(400, 'invalid_request', 'A valid authorization request_token is required');
    }
    const checked = await verifyJwt(body.request_token, `${REQUEST_AUD}:${env.PRO_SIGNING_SECRET}`);
    const p = checked.payload;
    if (!checked.valid || !p || p.aud !== REQUEST_AUD ||
        !Number.isInteger(p.iat) || !Number.isInteger(p.exp) ||
        p.iat > now() + CLOCK_SKEW || p.exp - p.iat !== REQUEST_TTL ||
        typeof p.cid !== 'string' || typeof p.ruri !== 'string' ||
        typeof p.ch !== 'string' ||
        !Array.isArray(p.scp) || !p.scp.length || p.scp.some((s) => typeof s !== 'string' || !OAUTH_SCOPES.includes(s))) {
      return oauthError(400, 'invalid_request', 'Authorization request has expired or is invalid');
    }
    const validated = await validateAuthorizeParams({
      client_id: p.cid,
      redirect_uri: p.ruri,
      response_type: 'code',
      code_challenge: p.ch,
      code_challenge_method: 'S256',
      scope: p.scp.join(' '),
      state: typeof p.st === 'string' ? p.st : '',
    }, url, env);
    if (validated.error) {
      return oauthError(400, validated.error, validated.message);
    }

    if (decision === 'deny') {
      const target = new URL(validated.redirectUri);
      target.searchParams.set('error', 'access_denied');
      if (validated.state) target.searchParams.set('state', validated.state);
      return jsonResponse({ redirect_uri: target.toString() }, 200);
    }

    // Approval requires the original paid buyer's browser purchase token.
    const paid = await bulkAccess.purchase(request, env);
    if (paid instanceof Response) return paid;

    // Ensure the buyer has an active bulk nonce so revoking or rotating the
    // agent key at /bulk also revokes every connected OAuth grant immediately.
    const managed = await bulkAccess.manage(new Request(url.origin + '/api/v1/access-key', {
      method: 'POST',
      headers: { Authorization: request.headers.get('Authorization'), 'Content-Type': 'application/json' },
      body: '{"action":"create"}',
    }), env);
    if (!managed.ok) return managed;
    const bulkState = await readJsonObject(bucket, `bulk-api/access/${paid.id}.json`);
    if (!bulkState || bulkState.active !== true || !/^[a-f0-9]{48}$/.test(bulkState.nonce || '')) {
      return oauthError(503, 'temporarily_unavailable', 'Could not initialize access state');
    }

    const code = randomToken('esg_code_', 32);
    const codeHash = await sha256Hex(code);
    const issuedAt = now();
    const codeRecord = {
      version: 1,
      status: 'pending',
      entitlementId: paid.verified.payload.sub,
      ownerId: paid.id,
      nonce: bulkState.nonce,
      clientId: validated.clientId,
      redirectUri: validated.redirectUri,
      codeChallenge: validated.codeChallenge,
      codeChallengeMethod: 'S256',
      scopes: validated.scopes,
      issuedAt,
      expiresAt: issuedAt + CODE_TTL,
    };
    const written = await bucket.put(`oauth/codes/${codeHash}.json`, JSON.stringify(codeRecord), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    if (written === null) return oauthError(503, 'temporarily_unavailable', 'Could not issue authorization code');

    const target = new URL(validated.redirectUri);
    target.searchParams.set('code', code);
    if (validated.state) target.searchParams.set('state', validated.state);
    return jsonResponse({ redirect_uri: target.toString() }, 200);
  }

  async function handleToken(request, env, url) {
    if (request.method !== 'POST') return oauthError(405, 'invalid_request', 'Use POST', { Allow: 'POST' });
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return oauthError(403, 'invalid_request', 'Origin not allowed');
    const bucket = uploadBucket(env);
    if (!env.PRO_SIGNING_SECRET || !bucket || typeof env.RATE_LIMIT?.limit !== 'function') {
      return oauthError(503, 'temporarily_unavailable', 'OAuth service unavailable');
    }

    const parsed = await readFormParams(request, 8192);
    if (parsed.error) {
      const limited = await limitByIp(request, env, 'token-unauth');
      if (limited) return limited;
      return parsed.error;
    }
    const params = parsed.params;

    const auth = await authenticateClient(request, params, env);
    if (auth.error) {
      const limited = await limitByIp(request, env, 'token-unauth');
      if (limited) return limited;
      return auth.error;
    }
    const { client } = auth;

    if (!validateResourceIndicator(params.resource, url, env)) {
      return oauthError(400, 'invalid_target', 'Resource indicator does not match this MCP server');
    }

    const grantType = params.grant_type;
    if (grantType === 'authorization_code') {
      const code = params.code;
      const redirectUri = params.redirect_uri;
      const codeVerifier = params.code_verifier;
      if (typeof code !== 'string' || !code || code.length > 512) {
        const limited = await limitByIp(request, env, 'token-unauth');
        if (limited) return limited;
        return oauthError(400, 'invalid_request', 'Missing or invalid authorization code');
      }
      const codeHash = await sha256Hex(code);
      const tokenLimit = await checkLimit(env, `oauth:token:${client.clientId}:${codeHash.slice(0, 16)}`);
      if (tokenLimit) return tokenLimit;

      if (!clientAllowsRedirectUri(client, redirectUri)) {
        return oauthError(400, 'invalid_grant', 'Redirect URI mismatch');
      }
      if (typeof codeVerifier !== 'string' || !CODE_VERIFIER_RE.test(codeVerifier)) {
        return oauthError(400, 'invalid_grant', 'A valid PKCE code_verifier is required');
      }

      const codePath = `oauth/codes/${codeHash}.json`;
      const codeObj = await bucket.get(codePath);
      if (!codeObj) return oauthError(400, 'invalid_grant', 'Invalid or expired authorization code');
      if (!codeObj.etag) return oauthError(503, 'temporarily_unavailable', 'Storage concurrency guard unavailable');
      let codeRecord;
      try {
        codeRecord = JSON.parse(await codeObj.text());
      } catch {
        return oauthError(400, 'invalid_grant', 'Invalid authorization code state');
      }

      // Authorization code replay detection: revoke any grant issued from this code,
      // writing a tombstone if the winning request has not written the grant yet.
      if (codeRecord.status !== 'pending') {
        if (typeof codeRecord.grantHash === 'string' && /^[a-f0-9]{64}$/.test(codeRecord.grantHash)) {
          await revokeGrantByHash(bucket, codeRecord.grantHash, codeRecord.clientId, { tombstoneIfMissing: true });
        }
        return oauthError(400, 'invalid_grant', 'Authorization code already used');
      }
      if (!Number.isInteger(codeRecord.expiresAt) || codeRecord.expiresAt <= now()) {
        return oauthError(400, 'invalid_grant', 'Authorization code expired');
      }
      if (codeRecord.clientId !== client.clientId || codeRecord.redirectUri !== redirectUri) {
        return oauthError(400, 'invalid_grant', 'Authorization code mismatch');
      }
      if (codeRecord.codeChallengeMethod !== 'S256' || typeof codeRecord.codeChallenge !== 'string') {
        return oauthError(400, 'invalid_grant', 'Invalid PKCE challenge');
      }
      const computedChallenge = await sha256Base64url(codeVerifier);
      if (!await constantTimeEqual(computedChallenge, codeRecord.codeChallenge)) {
        return oauthError(400, 'invalid_grant', 'PKCE verification failed');
      }

      const active = await verifyEntitlementAndNonce(bucket, codeRecord.entitlementId, codeRecord.ownerId, codeRecord.nonce);
      if (!active) return oauthError(400, 'invalid_grant', 'Purchase access is no longer active');

      const allowRefresh = clientAllowsRefresh(client);
      const refreshToken = randomToken('esg_rt_', 32);
      const grantHash = await sha256Hex(refreshToken);
      const issuedAt = now();

      // Atomically consume the authorization code before creating the grant.
      const consumed = await bucket.put(codePath, JSON.stringify({
        ...codeRecord,
        status: 'used',
        usedAt: issuedAt,
        grantHash,
      }), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
        onlyIf: { etagMatches: codeObj.etag },
      });
      if (consumed === null) {
        // Concurrent code replay: re-read winning grantHash and revoke it fail-closed.
        const latest = await readJsonObject(bucket, codePath);
        if (latest && typeof latest.grantHash === 'string' && /^[a-f0-9]{64}$/.test(latest.grantHash)) {
          await revokeGrantByHash(bucket, latest.grantHash, latest.clientId, { tombstoneIfMissing: true });
        }
        return oauthError(400, 'invalid_grant', 'Authorization code already used');
      }

      const scopes = Array.isArray(codeRecord.scopes) && codeRecord.scopes.length
        ? codeRecord.scopes.filter((s) => OAUTH_SCOPES.includes(s))
        : [...OAUTH_SCOPES];
      const grantRecord = {
        version: 1,
        status: 'active',
        refreshAllowed: allowRefresh,
        entitlementId: codeRecord.entitlementId,
        ownerId: codeRecord.ownerId,
        nonce: codeRecord.nonce,
        clientId: client.clientId,
        scopes,
        issuedAt,
        expiresAt: issuedAt + (allowRefresh ? REFRESH_TTL : ACCESS_TTL),
      };
      const grantWritten = await bucket.put(`oauth/grants/${grantHash}.json`, JSON.stringify(grantRecord), {
        httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
        onlyIf: { etagDoesNotMatch: '*' },
      });
      if (grantWritten === null) {
        // A racing replay wrote a revoked tombstone; fail closed.
        return oauthError(400, 'invalid_grant', 'Authorization code replay detected');
      }

      const accessToken = await mintAccessToken(env, {
        entitlementId: codeRecord.entitlementId,
        nonce: codeRecord.nonce,
        grantHash,
        clientId: client.clientId,
        scopes,
        issuedAt,
      });
      return jsonResponse({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL,
        ...(allowRefresh ? { refresh_token: refreshToken } : {}),
        scope: scopes.join(' '),
      }, 200);
    }

    if (grantType === 'refresh_token') {
      if (!clientAllowsRefresh(client)) {
        return oauthError(400, 'unauthorized_client', 'Client is not authorized to use refresh_token grants');
      }
      const refreshToken = params.refresh_token;
      if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 512) {
        return oauthError(400, 'invalid_request', 'Missing or invalid refresh_token');
      }
      const grantHash = await sha256Hex(refreshToken);
      const tokenLimit = await checkLimit(env, `oauth:refresh:${client.clientId}:${grantHash.slice(0, 16)}`);
      if (tokenLimit) return tokenLimit;

      const grantPath = `oauth/grants/${grantHash}.json`;
      let scopes = null;
      let entitlementId = '';
      let nonce = '';
      let issuedAt = 0;

      for (let attempt = 0; attempt < 3; attempt++) {
        const grantObj = await bucket.get(grantPath);
        if (!grantObj) return oauthError(400, 'invalid_grant', 'Invalid refresh token');
        if (!grantObj.etag) return oauthError(503, 'temporarily_unavailable', 'Storage concurrency guard unavailable');
        let grant;
        try {
          grant = JSON.parse(await grantObj.text());
        } catch {
          return oauthError(400, 'invalid_grant', 'Invalid refresh token');
        }
        issuedAt = now();
        if (!grant || grant.status !== 'active' || grant.refreshAllowed !== true ||
            grant.clientId !== client.clientId ||
            !Number.isInteger(grant.expiresAt) || grant.expiresAt <= issuedAt) {
          return oauthError(400, 'invalid_grant', 'Refresh token is expired or revoked');
        }
        const grantScopes = Array.isArray(grant.scopes) ? grant.scopes.filter((s) => OAUTH_SCOPES.includes(s)) : [];
        if (!grantScopes.length) return oauthError(400, 'invalid_grant', 'Invalid grant scopes');
        const requestedScopes = parseScopes(params.scope, grantScopes);
        if (!requestedScopes) return oauthError(400, 'invalid_scope', 'Requested scope exceeds original grant');

        const active = await verifyEntitlementAndNonce(bucket, grant.entitlementId, grant.ownerId, grant.nonce);
        if (!active) return oauthError(400, 'invalid_grant', 'Purchase access is no longer active');

        // Google Connected Apps Persistent Linking: extend expiry and return the exact same refresh_token.
        const updated = {
          ...grant,
          lastRefreshedAt: issuedAt,
          expiresAt: issuedAt + REFRESH_TTL,
        };
        const written = await bucket.put(grantPath, JSON.stringify(updated), {
          httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
          onlyIf: { etagMatches: grantObj.etag },
        });
        if (written !== null) {
          scopes = requestedScopes;
          entitlementId = grant.entitlementId;
          nonce = grant.nonce;
          break;
        }
      }

      if (!scopes) return oauthError(503, 'temporarily_unavailable', 'Could not refresh token');

      const accessToken = await mintAccessToken(env, {
        entitlementId,
        nonce,
        grantHash,
        clientId: client.clientId,
        scopes,
        issuedAt,
      });
      return jsonResponse({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL,
        refresh_token: refreshToken,
        scope: scopes.join(' '),
      }, 200);
    }

    return oauthError(400, 'unsupported_grant_type', 'Only authorization_code and refresh_token grants are supported');
  }

  async function handleRevoke(request, env, url) {
    if (request.method !== 'POST') return oauthError(405, 'invalid_request', 'Use POST', { Allow: 'POST' });
    const origin = request.headers.get('Origin');
    if (origin !== null && origin !== url.origin) return oauthError(403, 'invalid_request', 'Origin not allowed');
    const bucket = uploadBucket(env);
    if (!env.PRO_SIGNING_SECRET || !bucket || typeof env.RATE_LIMIT?.limit !== 'function') {
      return oauthError(503, 'temporarily_unavailable', 'OAuth service unavailable');
    }

    const parsed = await readFormParams(request, 4096);
    if (parsed.error) {
      const limited = await limitByIp(request, env, 'revoke-unauth');
      if (limited) return limited;
      return parsed.error;
    }
    const params = parsed.params;

    const auth = await authenticateClient(request, params, env);
    if (auth.error) {
      const limited = await limitByIp(request, env, 'revoke-unauth');
      if (limited) return limited;
      return auth.error;
    }
    const { client } = auth;

    const token = params.token;
    if (typeof token !== 'string' || !token || token.length > 4096) {
      return oauthError(400, 'invalid_request', 'Missing or invalid token');
    }
    const tokenKey = (await sha256Hex(token)).slice(0, 16);
    const revokeLimit = await checkLimit(env, `oauth:revoke:${client.clientId}:${tokenKey}`);
    if (revokeLimit) return revokeLimit;

    let grantHash = '';
    if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
      const checked = await verifyJwt(token.slice(OAUTH_ACCESS_PREFIX.length), `${ACCESS_AUD}:${env.PRO_SIGNING_SECRET}`);
      const p = checked.payload;
      if ((checked.valid || checked.reason === 'expired') && p && p.aud === ACCESS_AUD &&
          p.cid === client.clientId && typeof p.gid === 'string' && /^[a-f0-9]{64}$/.test(p.gid)) {
        grantHash = p.gid;
      }
    } else {
      grantHash = await sha256Hex(token);
    }

    if (grantHash) {
      const revoked = await revokeGrantByHash(bucket, grantHash, client.clientId);
      if (!revoked) return oauthError(503, 'temporarily_unavailable', 'Could not revoke token');
    }
    return jsonResponse({ revoked: true }, 200);
  }

  async function handle(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/oauth/register') return await handleRegister(request, env, url);
      if (url.pathname === '/oauth/authorize') return await handleAuthorize(request, env, url);
      if (url.pathname === '/oauth/token') return await handleToken(request, env, url);
      if (url.pathname === '/oauth/revoke') return await handleRevoke(request, env, url);
      return oauthError(404, 'invalid_request', 'Not found');
    } catch (err) {
      console.error(JSON.stringify({ event: 'oauth_error', status: 503, code: 'temporarily_unavailable', error: (err && err.name) || 'Error' }));
      return oauthError(503, 'temporarily_unavailable', 'OAuth service unavailable');
    }
  }

  async function authorizeToken(request, env) {
    const authHeader = request.headers.get('Authorization') || '';
    const match = /^Bearer (\S{1,4096})$/i.exec(authHeader);
    const token = match ? match[1] : '';
    if (!token.startsWith(OAUTH_ACCESS_PREFIX)) return null;
    const bucket = uploadBucket(env);
    if (!env.PRO_SIGNING_SECRET || !bucket) {
      return oauthError(503, 'temporarily_unavailable', 'OAuth verification unavailable');
    }
    const checked = await verifyJwt(token.slice(OAUTH_ACCESS_PREFIX.length), `${ACCESS_AUD}:${env.PRO_SIGNING_SECRET}`);
    const p = checked.payload;
    const current = now();
    if (!checked.valid || !p || p.aud !== ACCESS_AUD || p.ent !== 1 ||
        !Number.isInteger(p.iat) || !Number.isInteger(p.exp) ||
        p.iat > current + CLOCK_SKEW || p.exp - p.iat !== ACCESS_TTL ||
        typeof p.sub !== 'string' || !/^ent_[A-Za-z0-9_-]{40,64}$/.test(p.sub) ||
        typeof p.bkv !== 'string' || !/^[a-f0-9]{48}$/.test(p.bkv) ||
        typeof p.gid !== 'string' || !/^[a-f0-9]{64}$/.test(p.gid) ||
        typeof p.cid !== 'string' || !CLIENT_ID_RE.test(p.cid) ||
        !Array.isArray(p.scp) || !p.scp.length || p.scp.some((s) => !OAUTH_SCOPES.includes(s))) {
      return jsonResponse({ error: 'invalid_token', code: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    }
    const ownerId = await bulkAccess.ownerId(p.sub, env.PRO_SIGNING_SECRET);
    const [active, grant] = await Promise.all([
      verifyEntitlementAndNonce(bucket, p.sub, ownerId, p.bkv),
      readJsonObject(bucket, `oauth/grants/${p.gid}.json`),
    ]);
    if (!active || !grant || grant.status !== 'active' ||
        grant.entitlementId !== p.sub || grant.ownerId !== ownerId ||
        grant.nonce !== p.bkv || grant.clientId !== p.cid ||
        !Number.isInteger(grant.expiresAt) || grant.expiresAt <= current) {
      return jsonResponse({ error: 'invalid_token', code: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    }
    const grantScopes = Array.isArray(grant.scopes) ? grant.scopes : [];
    if (p.scp.some((s) => !grantScopes.includes(s))) {
      return jsonResponse({ error: 'invalid_token', code: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    }
    return {
      id: ownerId,
      plan: active.plan,
      maxRows: active.maxRows,
      scopes: [...p.scp],
    };
  }

  return { handle, authorizeToken };
}
