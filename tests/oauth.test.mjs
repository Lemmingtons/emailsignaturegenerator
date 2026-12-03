import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import worker from '../_worker.js';
import { isAllowedGoogleRedirectUri } from '../js/oauth.js';

const ORIGIN = 'https://emailsignaturegenerator.ai';
const SECRET = 'fixture-oauth-signing-secret-0123456789';
const WEBHOOK_SECRET = 'fixture-oauth-webhook-secret';
const REDIRECT_URI = 'https://oauth-redirect.googleusercontent.com/r/emailsignaturegenerator';
const REDIRECT_URI_2 = 'https://oauth-redirect-sandbox.googleusercontent.com/a/emailsignaturegenerator-sbx';
const tick = () => new Promise((resolve) => setImmediate(resolve));

function memoryBucket() {
  const store = new Map();
  let version = 0;
  const wrap = (entry) => entry && ({
    etag: entry.etag,
    httpEtag: `"${entry.etag}"`,
    body: entry.body,
    text: async () => entry.body,
    customMetadata: entry.customMetadata || {},
  });
  return {
    store,
    async get(key) {
      await tick();
      if (this.beforeGet) await this.beforeGet(key);
      return wrap(store.get(key));
    },
    async head(key) { await tick(); return wrap(store.get(key)); },
    async put(key, body, options = {}) {
      await tick();
      if (this.beforePut) await this.beforePut(key, body, options);
      const current = store.get(key);
      const only = options.onlyIf || {};
      if (only.etagMatches && (!current || current.etag !== only.etagMatches)) return null;
      if (only.etagDoesNotMatch === '*' && current) return null;
      const entry = { body: String(body), etag: `oauth-e${++version}`, customMetadata: options.customMetadata };
      store.set(key, entry);
      return wrap(entry);
    },
    async delete(key) { await tick(); store.delete(key); },
    async list({ prefix = '', limit = 1000 } = {}) {
      await tick();
      return { objects: [...store.keys()].filter((k) => k.startsWith(prefix)).slice(0, limit).map((key) => ({ key })), truncated: false };
    },
  };
}

function makeEnv(overrides = {}) {
  const limiterKeys = [];
  return {
    PRO_SIGNING_SECRET: SECRET,
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_LIVEMODE: 'false',
    STRIPE_PAYMENT_LINK_ID: 'plink_oauthpro',
    STRIPE_TEAM_PAYMENT_LINK_ID: 'plink_oauthteam',
    OAUTH_DCR_ENABLED: 'true',
    UPLOADS: memoryBucket(),
    limiterKeys,
    RATE_LIMIT: { limit: async ({ key }) => { limiterKeys.push(key); return { success: true }; } },
    ASSETS: { fetch: async (req) => new Response('asset:' + new URL(req.url).pathname, { status: 200 }) },
    ...overrides,
  };
}

const call = (env, p, init = {}) => worker.fetch(new Request(ORIGIN + p, init), env);
let seq = 0;
async function webhook(env, type, object) {
  const payload = JSON.stringify({ id: `evt_oauth_${++seq}`, type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex');
  const res = await call(env, '/api/stripe-webhook', { method: 'POST', headers: { 'Stripe-Signature': `t=${t},v1=${sig}` }, body: payload });
  assert.equal(res.status, 200);
}
async function buy(env, plan = 'pro') {
  const n = ++seq;
  const session = {
    id: `cs_test_oauth${n}`,
    payment_intent: `pi_oauth${n}`,
    mode: 'payment',
    status: 'complete',
    payment_status: 'paid',
    livemode: false,
    payment_link: plan === 'team' ? 'plink_oauthteam' : 'plink_oauthpro',
  };
  await webhook(env, 'checkout.session.completed', session);
  const res = await call(env, `/api/verify-payment?session_id=${session.id}`);
  assert.equal(res.status, 302);
  const token = new URLSearchParams(new URL(res.headers.get('Location')).hash.slice(1)).get('token');
  return { token, paymentIntent: session.payment_intent };
}

function signTestJwt(payload, secret) {
  const b64 = (v) => Buffer.from(v).toString('base64url');
  const input = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify(payload))}`;
  const sig = createHmac('sha256', secret).update(input).digest('base64url');
  return `${input}.${sig}`;
}

function makePkce(seed = `verifier-${++seq}-${'a'.repeat(40)}`) {
  const verifier = seed;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function registerClient(env, overrides = {}, extraHeaders = {}) {
  const authMethod = overrides.token_endpoint_auth_method || 'client_secret_post';
  const body = {
    client_name: 'Google Gemini Test',
    redirect_uris: [REDIRECT_URI],
    ...(authMethod === 'none' ? {} : { grant_types: ['authorization_code', 'refresh_token'] }),
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
    ...overrides,
  };
  const res = await call(env, '/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  return { res, data: await res.json() };
}

async function getConsent(env, params) {
  const qs = new URLSearchParams(params);
  const res = await call(env, `/oauth/authorize?${qs.toString()}`);
  const html = await res.text();
  const tokenMatch = /id="oauth-request-token"\s+value="([^"]+)"/.exec(html);
  return { res, html, requestToken: tokenMatch ? tokenMatch[1] : '' };
}

async function approveConsent(env, requestToken, buyerToken, decision = 'approve') {
  const res = await call(env, '/oauth/authorize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(buyerToken ? { Authorization: `Bearer ${buyerToken}` } : {}),
    },
    body: JSON.stringify({ request_token: requestToken, decision }),
  });
  return { res, data: await res.json() };
}

async function postToken(env, formObj, { basic = null, headers: extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders };
  if (basic) {
    headers.Authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(basic.id)}:${encodeURIComponent(basic.secret)}`).toString('base64');
  }
  const body = typeof formObj === 'string' ? formObj : new URLSearchParams(formObj).toString();
  const res = await call(env, '/oauth/token', { method: 'POST', headers, body });
  return { res, data: await res.json() };
}

async function postRevoke(env, formObj, { basic = null, headers: extraHeaders = {} } = {}) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders };
  if (basic) {
    headers.Authorization = 'Basic ' + Buffer.from(`${encodeURIComponent(basic.id)}:${encodeURIComponent(basic.secret)}`).toString('base64');
  }
  const body = typeof formObj === 'string' ? formObj : new URLSearchParams(formObj).toString();
  const res = await call(env, '/oauth/revoke', { method: 'POST', headers, body });
  return { res, data: await res.json() };
}

function callMcp(env, accessToken, method, params, id = 1) {
  return call(env, '/mcp', {
    method: 'POST',
    headers: {
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }),
  });
}

async function authorizeAndExchange(env, client, buyerToken, { redirectUri = REDIRECT_URI, scope, basic = false } = {}) {
  const pkce = makePkce();
  const consent = await getConsent(env, {
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    ...(scope ? { scope } : {}),
  });
  assert.equal(consent.res.status, 200);
  const approved = await approveConsent(env, consent.requestToken, buyerToken);
  assert.equal(approved.res.status, 200);
  const code = new URL(approved.data.redirect_uri).searchParams.get('code');
  const form = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: pkce.verifier,
    ...(!basic ? { client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}) } : {}),
  };
  const tok = await postToken(env, form, basic ? { basic: { id: client.client_id, secret: client.client_secret } } : {});
  assert.equal(tok.res.status, 200);
  return { ...tok.data, code, pkce };
}

// ── 1. Discovery, RFC 9728 Metadata, Domain Verification & Brand SVG ─────────
{
  const env = makeEnv();
  const metaRes = await call(env, '/.well-known/oauth-authorization-server');
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.issuer, ORIGIN);
  assert.equal(meta.authorization_endpoint, `${ORIGIN}/oauth/authorize`);
  assert.equal(meta.token_endpoint, `${ORIGIN}/oauth/token`);
  assert.equal(meta.revocation_endpoint, `${ORIGIN}/oauth/revoke`);
  assert.equal(meta.registration_endpoint, `${ORIGIN}/oauth/register`);
  assert.deepEqual(meta.response_types_supported, ['code']);
  assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(meta.revocation_endpoint_auth_methods_supported, ['client_secret_post', 'client_secret_basic', 'none']);
  assert.deepEqual(meta.scopes_supported, ['templates:read', 'brand:extract', 'signatures:generate']);

  // Sandbox origin overrides discovery issuer and sets noindex.
  const sandboxMetaRes = await worker.fetch(new Request('https://sandbox.example.workers.dev/.well-known/oauth-authorization-server'), { SANDBOX_MODE: 'true' });
  assert.equal(sandboxMetaRes.status, 200);
  assert.equal(sandboxMetaRes.headers.get('X-Robots-Tag'), 'noindex, nofollow, noarchive');
  assert.equal((await sandboxMetaRes.json()).issuer, 'https://sandbox.example.workers.dev');

  // Protected resource metadata (RFC 9728 root + path-inserted /mcp).
  for (const prmPath of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const prmRes = await call(env, prmPath);
    assert.equal(prmRes.status, 200, prmPath);
    const prm = await prmRes.json();
    assert.equal(prm.resource, `${ORIGIN}/mcp`);
    assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  }

  // Unauthenticated /mcp advertises resource_metadata in WWW-Authenticate without duplicating Cache-Control.
  const unauthMcp = await callMcp(env, '', 'tools/list');
  assert.equal(unauthMcp.status, 401);
  assert.equal(unauthMcp.headers.get('Cache-Control'), 'no-store, private');
  assert.match(unauthMcp.headers.get('WWW-Authenticate'), /resource_metadata="https:\/\/emailsignaturegenerator\.ai\/\.well-known\/oauth-protected-resource\/mcp"/);

  // Domain verification file: 404 when unset, 200 JSON (no redirect) when configured, 503 on bad JSON, 405 on POST.
  assert.equal((await call(env, '/.well-known/google-connected-apps')).status, 404);
  const verifyEnv = makeEnv({ GOOGLE_CONNECTED_APPS_VERIFICATION: JSON.stringify({ verification_token: 'google-connected-apps-challenge-123' }) });
  const verifiedRes = await call(verifyEnv, '/.well-known/google-connected-apps');
  assert.equal(verifiedRes.status, 200);
  assert.match(verifiedRes.headers.get('Content-Type'), /^application\/json/);
  assert.equal((await verifiedRes.json()).verification_token, 'google-connected-apps-challenge-123');
  assert.equal((await call(verifyEnv, '/.well-known/google-connected-apps', { method: 'HEAD' })).status, 200);
  assert.equal((await call(verifyEnv, '/.well-known/google-connected-apps', { method: 'POST' })).status, 405);
  assert.equal((await call(makeEnv({ GOOGLE_CONNECTED_APPS_VERIFICATION: '{broken' }), '/.well-known/google-connected-apps')).status, 503);

  // Brand 500x500 circular SVG & static asset boundaries.
  const svgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../assets/oauth-logo.svg');
  const svg = fs.readFileSync(svgPath, 'utf8');
  assert.match(svg, /width="500"[^>]*height="500"[^>]*viewBox="0 0 500 500"/);
  assert.match(svg, /<circle[^>]*cx="250"[^>]*cy="250"[^>]*r="250"/);
  assert.equal((await call(env, '/assets/oauth-logo.svg')).status, 200);
  assert.equal((await call(env, '/js/oauth-authorize.js')).status, 200);
  assert.equal((await call(env, '/js/oauth.js')).status, 404, 'server OAuth module is never publicly served');
}

// ── 2. Strict Google Redirect URI Allowlist, DCR Gating & IPv6 /48 Normalization ─
{
  const allowed = [
    'https://oauth-redirect.googleusercontent.com/r/my-app-123',
    'https://oauth-redirect-sandbox.googleusercontent.com/r/my-app-123',
    'https://oauth-redirect-test.googleusercontent.com/r/my-app-123',
    'https://oauth-redirect.googleusercontent.com/a/my-app-123',
    'https://oauth-redirect-sandbox.googleusercontent.com/a/my-app-123',
    'https://oauth-redirect-test.googleusercontent.com/a/my-app-123',
  ];
  for (const uri of allowed) {
    assert.equal(isAllowedGoogleRedirectUri(uri), true, `should allow ${uri}`);
  }
  const rejected = [
    '',
    'http://oauth-redirect.googleusercontent.com/r/app',
    'https://evil.example/r/app',
    'https://oauth-redirect.googleusercontent.com.evil.example/r/app',
    'https://sub.oauth-redirect.googleusercontent.com/r/app',
    'https://oauth-redirect.googleusercontent.com./r/app',
    'https://oauth-redirect.googleusercontent.com:443/r/app',
    'https://oauth-redirect.googleusercontent.com:8443/r/app',
    'https://user:pass@oauth-redirect.googleusercontent.com/r/app',
    'https://oauth-redirect.googleusercontent.com/r/',
    'https://oauth-redirect.googleusercontent.com/x/app',
    'https://oauth-redirect.googleusercontent.com/r/app/../other',
    'https://oauth-redirect.googleusercontent.com/r/app/%2e%2e/other',
    'https://oauth-redirect.googleusercontent.com/r/app//other',
    'https://oauth-redirect.googleusercontent.com/r/app?state=injected&error=server_error',
    'https://oauth-redirect.googleusercontent.com/r/app#fragment',
    'https://oauth-redirect.googleusercontent.com\\r\\app',
    'javascript:alert(1)',
  ];
  for (const uri of rejected) {
    assert.equal(isAllowedGoogleRedirectUri(uri), false, `should reject ${uri}`);
  }

  // DCR is disabled by default (prevents unauthenticated R2 write amplification).
  const closedEnv = makeEnv({ OAUTH_DCR_ENABLED: undefined });
  const closedDcr = await registerClient(closedEnv);
  assert.equal(closedDcr.res.status, 403);
  assert.equal(closedDcr.data.error, 'registration_not_supported');
  assert.equal(closedEnv.UPLOADS.store.size, 0, 'disabled DCR writes nothing to R2');

  // RFC 7591 initial access token gates DCR when configured.
  const tokenGatedEnv = makeEnv({ OAUTH_DCR_ENABLED: undefined, OAUTH_DCR_INITIAL_TOKEN: 'dcr-initial-secret-xyz' });
  assert.equal((await registerClient(tokenGatedEnv)).res.status, 401);
  assert.equal((await registerClient(tokenGatedEnv, {}, { Authorization: 'Bearer wrong' })).res.status, 401);
  assert.equal((await registerClient(tokenGatedEnv, {}, { Authorization: 'Bearer dcr-initial-secret-xyz' })).res.status, 201);

  // Optional OAUTH_DCR_REDIRECT_PREFIX further restricts DCR to a specific project prefix.
  const prefixedEnv = makeEnv({ OAUTH_DCR_REDIRECT_PREFIX: 'https://oauth-redirect.googleusercontent.com/r/our-project' });
  assert.equal((await registerClient(prefixedEnv, { redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/attacker-project'] })).res.status, 400);
  assert.equal((await registerClient(prefixedEnv, { redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/our-project'] })).res.status, 201);

  // IPv6 host rotation within the same /48 shares one rate-limit bucket.
  const ipEnv = makeEnv();
  await registerClient(ipEnv, {}, { 'CF-Connecting-IP': '2001:db8:abcd:1::1' });
  await registerClient(ipEnv, {}, { 'CF-Connecting-IP': '2001:db8:abcd:ffff::9999' });
  assert.equal(ipEnv.limiterKeys.length, 2);
  assert.equal(ipEnv.limiterKeys[0], ipEnv.limiterKeys[1], 'IPv6 addresses in the same /48 map to one limiter key');

  // Public `none` client cannot request non-rotating refresh_token grant (OAuth 2.1 §4.3.1).
  const env = makeEnv();
  const badPublicRefresh = await registerClient(env, { token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] });
  assert.equal(badPublicRefresh.res.status, 400);
  assert.equal(badPublicRefresh.data.error, 'invalid_client_metadata');

  const badDcr = await registerClient(env, { redirect_uris: ['https://evil.example/callback'] });
  assert.equal(badDcr.res.status, 400);
  assert.equal(badDcr.data.error, 'invalid_redirect_uri');

  const okDcr = await registerClient(env, { redirect_uris: allowed });
  assert.equal(okDcr.res.status, 201);
  assert.match(okDcr.data.client_id, /^esg_cid_[a-f0-9]{32}$/);
  assert.match(okDcr.data.client_secret, /^esg_cs_[a-f0-9]{48}$/);
  for (const { body } of env.UPLOADS.store.values()) {
    assert.ok(!body.includes(okDcr.data.client_secret), 'client_secret is hashed, never stored raw');
  }
}

// ── 3. Consent Validation, Mandatory request_token, PKCE S256 & Code Replay ──
{
  const env = makeEnv();
  const buyer = await buy(env, 'pro');
  const { data: client } = await registerClient(env, {
    client_name: 'Gemini "Assistant"',
    redirect_uris: [REDIRECT_URI, REDIRECT_URI_2],
  });
  const pkce = makePkce();

  // Bad client_id, unallowlisted redirect_uri, plain PKCE, missing challenge, bad scope, foreign resource -> 400 before rendering consent.
  for (const [label, params] of [
    ['unknown client', { client_id: 'esg_cid_00000000000000000000000000000000', redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256' }],
    ['unregistered redirect', { client_id: client.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/other-app', response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256' }],
    ['evil redirect', { client_id: client.client_id, redirect_uri: 'https://evil.example/r/steal', response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256' }],
    ['query-injected redirect', { client_id: client.client_id, redirect_uri: `${REDIRECT_URI}?state=injected`, response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256' }],
    ['plain PKCE rejected', { client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'plain' }],
    ['missing PKCE challenge', { client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge_method: 'S256' }],
    ['invalid scope', { client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256', scope: 'admin:all' }],
    ['foreign resource', { client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: pkce.challenge, code_challenge_method: 'S256', resource: 'https://evil.example/mcp' }],
  ]) {
    const { res, html } = await getConsent(env, params);
    assert.equal(res.status, 400, label);
    assert.ok(!html.includes('oauth-consent-form'), `${label} must not render consent form`);
  }
  const dupRes = await call(env, `/oauth/authorize?client_id=${client.client_id}&client_id=other&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${pkce.challenge}&code_challenge_method=S256`);
  assert.equal(dupRes.status, 400);

  // Valid GET /oauth/authorize shows full redirect hostname + pathname AND unverified-name notice for DCR clients.
  const consent = await getConsent(env, {
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    state: 'state-xyz-123',
    scope: 'templates:read brand:extract signatures:generate',
    resource: `${ORIGIN}/mcp`,
  });
  assert.equal(consent.res.status, 200);
  assert.equal(consent.res.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(consent.res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.match(consent.res.headers.get('Cache-Control'), /no-store/);
  assert.match(consent.res.headers.get('Content-Security-Policy'), /script-src 'self'/);
  assert.ok(!consent.html.includes('<script>'), 'consent page has zero inline scripts');
  assert.ok(consent.html.includes('Gemini &quot;Assistant&quot;'), 'client name is HTML escaped');
  assert.ok(consent.html.includes('oauth-redirect.googleusercontent.com/r/emailsignaturegenerator'), 'full redirect path is shown');
  assert.ok(consent.html.includes('not been independently verified'), 'DCR client name displays unverified notice');

  // POST /oauth/authorize strictly requires server-signed request_token (raw JSON params or tampered/expired token fail).
  const rawParamsPost = await call(env, '/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyer.token}` },
    body: JSON.stringify({
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      decision: 'approve',
    }),
  });
  assert.equal(rawParamsPost.status, 400, 'POST /oauth/authorize rejects raw params without request_token');
  assert.equal((await approveConsent(env, consent.requestToken.slice(0, -6) + 'XXXXXX', buyer.token)).res.status, 400, 'tampered request_token fails');

  // Deny decision redirects cleanly with error=access_denied and writes no code.
  const storeBeforeDeny = env.UPLOADS.store.size;
  const denied = await approveConsent(env, consent.requestToken, '', 'deny');
  assert.equal(denied.res.status, 200);
  const deniedUrl = new URL(denied.data.redirect_uri);
  assert.equal(deniedUrl.origin + deniedUrl.pathname, REDIRECT_URI);
  assert.equal(deniedUrl.searchParams.get('error'), 'access_denied');
  assert.equal(deniedUrl.searchParams.get('state'), 'state-xyz-123');
  assert.equal(env.UPLOADS.store.size, storeBeforeDeny);

  // Approve fails without buyer token, with foreign Origin, or with legacy cus_ token.
  assert.equal((await approveConsent(env, consent.requestToken, '')).res.status, 401);
  const legacyCusToken = signTestJwt({ sub: 'cus_LEGACY123', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
  assert.equal((await approveConsent(env, consent.requestToken, legacyCusToken)).res.status, 403, 'legacy cus_ token cannot approve OAuth');
  const foreignOrigin = await call(env, '/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Authorization: `Bearer ${buyer.token}` },
    body: JSON.stringify({ request_token: consent.requestToken, decision: 'approve' }),
  });
  assert.equal(foreignOrigin.status, 403);

  // Approve succeeds for Pro buyer; check PKCE/redirect/resource/protocol failures.
  const approved = await approveConsent(env, consent.requestToken, buyer.token);
  assert.equal(approved.res.status, 200);
  const code = new URL(approved.data.redirect_uri).searchParams.get('code');

  // Mismatched redirect_uri (even another valid URI registered for the SAME client) fails closed.
  assert.equal((await postToken(env, {
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI_2,
    client_id: client.client_id, client_secret: client.client_secret, code_verifier: pkce.verifier,
  })).res.status, 400);

  // Foreign resource indicator on /oauth/token fails closed with invalid_target.
  const badResourceTok = await postToken(env, {
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, client_secret: client.client_secret, code_verifier: pkce.verifier,
    resource: 'https://evil.example/mcp',
  });
  assert.equal(badResourceTok.res.status, 400);
  assert.equal(badResourceTok.data.error, 'invalid_target');

  // Wrong PKCE verifier, missing verifier, wrong secret, mixed Basic+Post secret, JSON Content-Type, gzip, duplicate params, foreign Origin.
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: client.client_secret, code_verifier: 'wrong-verifier-' + 'b'.repeat(40) })).res.status, 400);
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: client.client_secret })).res.status, 400);
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: 'esg_cs_wrong', code_verifier: pkce.verifier })).res.status, 401);
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: client.client_secret, code_verifier: pkce.verifier }, { basic: { id: client.client_id, secret: client.client_secret } })).res.status, 400);
  assert.equal((await call(env, '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 415, '/oauth/token requires application/x-www-form-urlencoded');
  assert.equal((await postToken(env, `grant_type=authorization_code&code=${code}&code=dup`, {})).res.status, 400, 'duplicate form params rejected');
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code }, { headers: { 'Content-Encoding': 'gzip' } })).res.status, 415);
  assert.equal((await postToken(env, { grant_type: 'authorization_code', code }, { headers: { Origin: 'https://evil.example' } })).res.status, 403);

  // Concurrent code exchange race: exactly one wins at exchange time AND loser triggers replay revocation so compromised grant cannot survive.
  const [raceA, raceB] = await Promise.all([
    postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: client.client_secret, code_verifier: pkce.verifier }),
    postToken(env, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: client.client_id, client_secret: client.client_secret, code_verifier: pkce.verifier }),
  ]);
  assert.ok([raceA.res.status, raceB.res.status].includes(400), 'at least one concurrent exchange fails closed');
  const raceWinner = raceA.res.status === 200 ? raceA.data : (raceB.res.status === 200 ? raceB.data : null);
  if (raceWinner) {
    assert.equal((await callMcp(env, raceWinner.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401, 'concurrent code replay revokes the issued grant');
  }

  // Interleaved replay window (replay arrives AFTER code marked 'used' but BEFORE winner writes oauth/grants/{hash}.json):
  // tombstone forces the winning grant write to fail closed!
  const windowEnv = makeEnv();
  const windowBuyer = await buy(windowEnv, 'pro');
  const { data: windowClient } = await registerClient(windowEnv);
  const windowPkce = makePkce();
  const windowConsent = await getConsent(windowEnv, {
    client_id: windowClient.client_id, redirect_uri: REDIRECT_URI, response_type: 'code',
    code_challenge: windowPkce.challenge, code_challenge_method: 'S256',
  });
  const windowCode = new URL((await approveConsent(windowEnv, windowConsent.requestToken, windowBuyer.token)).data.redirect_uri).searchParams.get('code');
  let holdGrantPut = true;
  let releaseGrantPut;
  const grantPaused = new Promise((resolve) => { releaseGrantPut = resolve; });
  let grantReached;
  const waitedForGrant = new Promise((resolve) => { grantReached = resolve; });
  windowEnv.UPLOADS.beforePut = async (key, body) => {
    if (holdGrantPut && key.startsWith('oauth/grants/') && JSON.parse(body).status === 'active') {
      holdGrantPut = false;
      grantReached();
      await grantPaused;
    }
  };
  const firstExch = postToken(windowEnv, {
    grant_type: 'authorization_code', code: windowCode, redirect_uri: REDIRECT_URI,
    client_id: windowClient.client_id, client_secret: windowClient.client_secret, code_verifier: windowPkce.verifier,
  });
  await waitedForGrant;
  // Replay hits while request 1 is paused before writing active grant -> writes revoked tombstone!
  const replayInWindow = await postToken(windowEnv, {
    grant_type: 'authorization_code', code: windowCode, redirect_uri: REDIRECT_URI,
    client_id: windowClient.client_id, client_secret: windowClient.client_secret, code_verifier: windowPkce.verifier,
  });
  assert.equal(replayInWindow.res.status, 400);
  releaseGrantPut();
  const firstResult = await firstExch;
  assert.equal(firstResult.res.status, 400, 'winner fails closed when replay tombstone lands before grant creation');

  // Sequential replay revokes the previously issued grant.
  const seqGrant = await authorizeAndExchange(env, client, buyer.token);
  assert.equal((await callMcp(env, seqGrant.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200);
  const seqReplay = await postToken(env, {
    grant_type: 'authorization_code', code: seqGrant.code, redirect_uri: REDIRECT_URI,
    client_id: client.client_id, client_secret: client.client_secret, code_verifier: seqGrant.pkce.verifier,
  });
  assert.equal(seqReplay.res.status, 400);
  assert.equal(seqReplay.data.error, 'invalid_grant');
  assert.equal((await callMcp(env, seqGrant.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: seqGrant.refresh_token, client_id: client.client_id, client_secret: client.client_secret })).res.status, 400);

  // Expired authorization code (> 300s) and expired request_token (> 300s) fail closed.
  const expPkce = makePkce();
  const expConsent = await getConsent(env, {
    client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code',
    code_challenge: expPkce.challenge, code_challenge_method: 'S256',
  });
  const expCode = new URL((await approveConsent(env, expConsent.requestToken, buyer.token)).data.redirect_uri).searchParams.get('code');
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 305_000;
    assert.equal((await approveConsent(env, expConsent.requestToken, buyer.token)).res.status, 400, 'expired request_token rejected');
    assert.equal((await postToken(env, {
      grant_type: 'authorization_code', code: expCode, redirect_uri: REDIRECT_URI,
      client_id: client.client_id, client_secret: client.client_secret, code_verifier: expPkce.verifier,
    })).res.status, 400, 'expired authorization code rejected');
  } finally {
    Date.now = realNow;
  }

  // Verify zero raw secrets/tokens stored in R2.
  for (const { body } of env.UPLOADS.store.values()) {
    for (const secretVal of [code, pkce.verifier, seqGrant.access_token, seqGrant.refresh_token, client.client_secret, buyer.token]) {
      assert.ok(!body.includes(secretVal), 'R2 storage never persists raw OAuth secrets or tokens');
    }
  }
}

// ── 4. Composed Path: MCP (3 tools), Persistent Refresh, Scope Escalation, Revoke, Cross-Client ─
{
  const env = makeEnv();
  const teamBuyer = await buy(env, 'team');
  const proBuyer = await buy(env, 'pro');

  // Register Basic-auth client A + confidential client B (for cross-client isolation) + auth_code-only client C.
  const { data: clientA } = await registerClient(env, { token_endpoint_auth_method: 'client_secret_basic' });
  const { data: clientB } = await registerClient(env, { token_endpoint_auth_method: 'client_secret_post' });
  const { data: clientNoRefresh } = await registerClient(env, { grant_types: ['authorization_code'], token_endpoint_auth_method: 'client_secret_post' });
  const { data: clientReadOnly } = await registerClient(env, { scope: 'templates:read', token_endpoint_auth_method: 'client_secret_post' });

  // Auth-method confusion: Basic client rejected when using POST body secret; Basic + matching client_id accepted.
  const pkceA = makePkce();
  const consentA = await getConsent(env, {
    client_id: clientA.client_id, redirect_uri: REDIRECT_URI, response_type: 'code',
    code_challenge: pkceA.challenge, code_challenge_method: 'S256',
    scope: 'templates:read brand:extract signatures:generate',
  });
  const codeA = new URL((await approveConsent(env, consentA.requestToken, proBuyer.token)).data.redirect_uri).searchParams.get('code');

  assert.equal((await postToken(env, {
    grant_type: 'authorization_code', code: codeA, redirect_uri: REDIRECT_URI,
    client_id: clientA.client_id, client_secret: clientA.client_secret, code_verifier: pkceA.verifier,
  })).res.status, 401, 'client_secret_basic client rejected with client_secret_post');

  // Cross-client isolation: Client B cannot exchange Client A's code.
  assert.equal((await postToken(env, {
    grant_type: 'authorization_code', code: codeA, redirect_uri: REDIRECT_URI,
    client_id: clientB.client_id, client_secret: clientB.client_secret, code_verifier: pkceA.verifier,
  })).res.status, 400, 'Client B cannot exchange Client A code');

  // Basic + matching client_id (no body secret) succeeds for interop; mismatched client_id fails 400.
  assert.equal((await postToken(env, {
    grant_type: 'authorization_code', code: codeA, redirect_uri: REDIRECT_URI,
    client_id: clientB.client_id, code_verifier: pkceA.verifier,
  }, { basic: { id: clientA.client_id, secret: clientA.client_secret } })).res.status, 400, 'conflicting Basic and body client_id fails');

  const exchanged = await postToken(env, {
    grant_type: 'authorization_code', code: codeA, redirect_uri: REDIRECT_URI,
    client_id: clientA.client_id, code_verifier: pkceA.verifier,
  }, { basic: { id: clientA.client_id, secret: clientA.client_secret } });
  assert.equal(exchanged.res.status, 200);
  const { access_token: accessToken, refresh_token: refreshToken } = exchanged.data;

  // Cross-client isolation: Client B cannot refresh or revoke Client A's tokens.
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientB.client_id, client_secret: clientB.client_secret })).res.status, 400, 'Client B cannot refresh Client A grant');
  assert.equal((await postRevoke(env, { token: refreshToken, client_id: clientB.client_id, client_secret: clientB.client_secret })).res.status, 200);
  assert.equal((await postRevoke(env, { token: accessToken, client_id: clientB.client_id, client_secret: clientB.client_secret })).res.status, 200);
  assert.equal((await callMcp(env, accessToken, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200, 'Client B revoke cannot affect Client A grant');

  // DCR restricted client scopes cannot be exceeded on /oauth/authorize.
  assert.equal((await getConsent(env, {
    client_id: clientReadOnly.client_id, redirect_uri: REDIRECT_URI, response_type: 'code',
    code_challenge: makePkce().challenge, code_challenge_method: 'S256', scope: 'signatures:generate',
  })).res.status, 400, 'client cannot request scopes outside its registered scope');

  // authorization_code-only client receives no refresh_token and gets unauthorized_client on refresh_token grant.
  const noRefGrant = await authorizeAndExchange(env, clientNoRefresh, proBuyer.token);
  assert.equal(noRefGrant.refresh_token, undefined, 'authorization_code-only client receives no refresh_token');
  const unauthRefresh = await postToken(env, {
    grant_type: 'refresh_token', refresh_token: 'esg_rt_anything',
    client_id: clientNoRefresh.client_id, client_secret: clientNoRefresh.client_secret,
  });
  assert.equal(unauthRefresh.res.status, 400);
  assert.equal(unauthRefresh.data.error, 'unauthorized_client');

  // Public `none` client gets no refresh_token and rejects unexpected secret.
  const { data: pubClient } = await registerClient(env, { token_endpoint_auth_method: 'none' });
  const pubGrant = await authorizeAndExchange(env, pubClient, proBuyer.token);
  assert.equal(pubGrant.refresh_token, undefined);
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: 'x', client_id: pubClient.client_id, client_secret: 'unexpected' })).res.status, 401);

  // MCP initialize + tools/list + list_templates + generate_signatures + extract_brand (with SSRF + rate-limit checks).
  assert.equal((await callMcp(env, accessToken, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'gemini', version: '1.0' } })).status, 200);
  const listRes = await callMcp(env, accessToken, 'tools/list');
  assert.deepEqual((await listRes.json()).result.tools.map((t) => t.name), ['list_templates', 'generate_signatures', 'extract_brand']);
  assert.equal((await (await callMcp(env, accessToken, 'tools/call', { name: 'list_templates', arguments: {} })).json()).result.structuredContent.maxRows, 19);
  assert.equal((await (await callMcp(env, accessToken, 'tools/call', { name: 'generate_signatures', arguments: { employees: [{ fullName: 'Ada Lovelace', email: 'ada@acme.example' }] } })).json()).result.structuredContent.valid, 1);
  assert.equal((await (await callMcp(env, accessToken, 'tools/call', { name: 'generate_signatures', arguments: { employees: Array.from({ length: 20 }, (_, i) => ({ fullName: 'Staff ' + i })) } })).json()).result.structuredContent.code, 'team_plan_required');

  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const savedFetch = globalThis.fetch;
  const fetchedUrls = [];
  globalThis.fetch = async (input) => {
    const href = typeof input === 'string' ? input : input.url;
    fetchedUrls.push(href);
    if (href === 'https://acme-brand.example.com/') {
      return new Response('<html><head><title>Acme Brand Co</title><meta name="theme-color" content="#0B5FFF"><link rel="apple-touch-icon" href="/logo.png"></head><body><a href="tel:+15550199">Call</a></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (href === 'https://acme-brand.example.com/logo.png') return new Response(PNG, { status: 200, headers: { 'Content-Type': 'image/png' } });
    if (href === 'https://ssrf-hop.example.com/') return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } });
    return new Response('nope', { status: 404 });
  };
  try {
    const brandRes = await callMcp(env, accessToken, 'tools/call', { name: 'extract_brand', arguments: { url: 'acme-brand.example.com' } });
    const brandData = (await brandRes.json()).result;
    assert.equal(brandData.isError, false);
    assert.equal(brandData.structuredContent.company, 'Acme Brand Co');
    assert.equal(brandData.structuredContent.colors.primary, '#0B5FFF');
    assert.equal(brandData.structuredContent.logo.detected, true);
    assert.equal(brandData.structuredContent.logo.dataUri, undefined);
    assert.ok(env.limiterKeys.some((k) => k.startsWith('brand-mcp:')));

    for (const bad of ['http://127.0.0.1/', 'localhost', '169.254.169.254', 'https://intranet.local/', 'emailsignaturegenerator.ai', 'https://evil.workers.dev/']) {
      fetchedUrls.length = 0;
      const ssrf = await callMcp(env, accessToken, 'tools/call', { name: 'extract_brand', arguments: { url: bad } });
      assert.equal((await ssrf.json()).result.structuredContent.code, 'invalid_url');
      assert.equal(fetchedUrls.length, 0);
    }
    fetchedUrls.length = 0;
    assert.equal((await (await callMcp(env, accessToken, 'tools/call', { name: 'extract_brand', arguments: { url: 'ssrf-hop.example.com' } })).json()).result.structuredContent.code, 'site_unreachable');
    assert.deepEqual(fetchedUrls, ['https://ssrf-hop.example.com/']);

    const brandLimitedEnv = { ...env, RATE_LIMIT: { limit: async ({ key }) => ({ success: !key.startsWith('brand-mcp:') }) } };
    const limitedBrand = await callMcp(brandLimitedEnv, accessToken, 'tools/call', { name: 'extract_brand', arguments: { url: 'acme-brand.example.com' } });
    assert.equal(limitedBrand.status, 429);
    assert.equal(limitedBrand.headers.get('Retry-After'), '60');
  } finally {
    globalThis.fetch = savedFetch;
  }

  // Persistent Linking refresh + scope narrowing + scope escalation rejection + refresh expiry + revoke by access_token!
  const narrowGrant = await authorizeAndExchange(env, clientB, proBuyer.token, { scope: 'templates:read' });
  const escalateRefresh = await postToken(env, {
    grant_type: 'refresh_token', refresh_token: narrowGrant.refresh_token,
    client_id: clientB.client_id, client_secret: clientB.client_secret,
    scope: 'templates:read signatures:generate',
  });
  assert.equal(escalateRefresh.res.status, 400);
  assert.equal(escalateRefresh.data.error, 'invalid_scope', 'refresh cannot escalate scopes beyond original grant');

  // Revoking via an active esg_oauth_ access_token revokes the entire underlying grant.
  const revByAccess = await postRevoke(env, { token: narrowGrant.access_token, client_id: clientB.client_id, client_secret: clientB.client_secret });
  assert.equal(revByAccess.res.status, 200);
  assert.equal((await callMcp(env, narrowGrant.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: narrowGrant.refresh_token, client_id: clientB.client_id, client_secret: clientB.client_secret })).res.status, 400);

  const grantHash = createHash('sha256').update(refreshToken).digest('hex');
  const grantBefore = JSON.parse(env.UPLOADS.store.get(`oauth/grants/${grantHash}.json`).body);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 3601 * 1000;
    assert.equal((await callMcp(env, accessToken, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);

    const refreshed = await postToken(env, { grant_type: 'refresh_token', refresh_token: refreshToken }, { basic: { id: clientA.client_id, secret: clientA.client_secret } });
    assert.equal(refreshed.res.status, 200);
    assert.equal(refreshed.data.refresh_token, refreshToken, 'Persistent Linking returns the exact same refresh_token');
    assert.notEqual(refreshed.data.access_token, accessToken);
    const grantAfter = JSON.parse(env.UPLOADS.store.get(`oauth/grants/${grantHash}.json`).body);
    assert.ok(grantAfter.expiresAt > grantBefore.expiresAt);
    assert.equal((await callMcp(env, refreshed.data.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200);

    // Narrowed scope enforces 403 insufficient_scope with resource_metadata.
    const narrowed = await postToken(env, { grant_type: 'refresh_token', refresh_token: refreshToken, scope: 'templates:read' }, { basic: { id: clientA.client_id, secret: clientA.client_secret } });
    assert.equal(narrowed.res.status, 200);
    const deniedGen = await callMcp(env, narrowed.data.access_token, 'tools/call', { name: 'generate_signatures', arguments: { employees: [{ fullName: 'Blocked' }] } });
    assert.equal(deniedGen.status, 403);
    assert.match(deniedGen.headers.get('WWW-Authenticate'), /insufficient_scope/);
    assert.match(deniedGen.headers.get('WWW-Authenticate'), /resource_metadata=/);

    // Revoke via expired access_token ALSO revokes the underlying grant!
    const expRevoke = await postRevoke(env, { token: accessToken }, { basic: { id: clientA.client_id, secret: clientA.client_secret } });
    assert.equal(expRevoke.res.status, 200);
    assert.equal((await callMcp(env, refreshed.data.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);
    assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: refreshToken }, { basic: { id: clientA.client_id, secret: clientA.client_secret } })).res.status, 400);

    // Expired refresh token (> 90 days) fails closed.
    const expRefGrant = await authorizeAndExchange(env, clientB, proBuyer.token);
    Date.now = () => realNow() + 3601 * 1000 + 91 * 24 * 60 * 60 * 1000;
    assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: expRefGrant.refresh_token, client_id: clientB.client_id, client_secret: clientB.client_secret })).res.status, 400, 'expired 90-day refresh token rejected');
  } finally {
    Date.now = realNow;
  }

  // Refresh vs Revoke concurrent race: revoked grant cannot be resurrected.
  const raceEnv = makeEnv();
  const raceBuyer = await buy(raceEnv, 'pro');
  const { data: raceClient } = await registerClient(raceEnv);
  const raceGrant = await authorizeAndExchange(raceEnv, raceClient, raceBuyer.token);
  const raceHash = createHash('sha256').update(raceGrant.refresh_token).digest('hex');
  let holdRefreshPut = true;
  let releaseRefreshPut;
  const refreshPaused = new Promise((resolve) => { releaseRefreshPut = resolve; });
  let refreshReached;
  const waitedRefresh = new Promise((resolve) => { refreshReached = resolve; });
  raceEnv.UPLOADS.beforePut = async (key, body) => {
    if (holdRefreshPut && key === `oauth/grants/${raceHash}.json` && JSON.parse(body).status === 'active') {
      holdRefreshPut = false;
      refreshReached();
      await refreshPaused;
    }
  };
  const racingRefresh = postToken(raceEnv, { grant_type: 'refresh_token', refresh_token: raceGrant.refresh_token, client_id: raceClient.client_id, client_secret: raceClient.client_secret });
  await waitedRefresh;
  const concurrentRevoke = await postRevoke(raceEnv, { token: raceGrant.refresh_token, client_id: raceClient.client_id, client_secret: raceClient.client_secret });
  assert.equal(concurrentRevoke.res.status, 200);
  releaseRefreshPut();
  const raceRefreshRes = await racingRefresh;
  assert.equal(raceRefreshRes.res.status, 400, 'concurrent refresh fails closed after revoke wins');
  assert.equal(JSON.parse(raceEnv.UPLOADS.store.get(`oauth/grants/${raceHash}.json`).body).status, 'revoked', 'revoked status is preserved');

  // Static Connected Console client requires explicit exact OAUTH_STATIC_REDIRECT_URIS (no wildcard!).
  const staticNoRedirects = { ...env, OAUTH_STATIC_CLIENT_ID: 'google-static-client-id', OAUTH_STATIC_CLIENT_SECRET: 'google-static-client-secret-xyz' };
  assert.equal((await getConsent(staticNoRedirects, {
    client_id: staticNoRedirects.OAUTH_STATIC_CLIENT_ID,
    redirect_uri: REDIRECT_URI_2, response_type: 'code',
    code_challenge: makePkce().challenge, code_challenge_method: 'S256',
  })).res.status, 400, 'static client fails closed without explicit OAUTH_STATIC_REDIRECT_URIS');

  const staticEnv = {
    ...staticNoRedirects,
    OAUTH_STATIC_REDIRECT_URIS: REDIRECT_URI_2,
  };
  // Static client rejects another Google project's redirect URI!
  assert.equal((await getConsent(staticEnv, {
    client_id: staticEnv.OAUTH_STATIC_CLIENT_ID,
    redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/other-google-project',
    response_type: 'code', code_challenge: makePkce().challenge, code_challenge_method: 'S256',
  })).res.status, 400, 'static client rejects non-allowlisted Google project redirect');

  const staticConsent = await getConsent(staticEnv, {
    client_id: staticEnv.OAUTH_STATIC_CLIENT_ID,
    redirect_uri: REDIRECT_URI_2, response_type: 'code',
    code_challenge: makePkce().challenge, code_challenge_method: 'S256',
  });
  assert.equal(staticConsent.res.status, 200);
  assert.ok(!staticConsent.html.includes('not been independently verified'), 'static Connected Apps client omits DCR unverified-name warning');

  const staticTok = await authorizeAndExchange(staticEnv, {
    client_id: staticEnv.OAUTH_STATIC_CLIENT_ID,
    client_secret: staticEnv.OAUTH_STATIC_CLIENT_SECRET,
  }, teamBuyer.token, { redirectUri: REDIRECT_URI_2 });
  const teamGen = await callMcp(staticEnv, staticTok.access_token, 'tools/call', {
    name: 'generate_signatures',
    arguments: { employees: Array.from({ length: 25 }, (_, i) => ({ fullName: 'Team Member ' + i })) },
  });
  assert.equal((await teamGen.json()).result.structuredContent.valid, 25);
}

// ── 5. Token Isolation Matrix, Auth.md Scope Boundary & Revocation Propagation ─
{
  const env = makeEnv();
  const buyer = await buy(env, 'team');
  const { data: client } = await registerClient(env);
  const tok = await authorizeAndExchange(env, client, buyer.token);
  const oauthToken = tok.access_token;
  const rawInnerJwt = oauthToken.slice('esg_oauth_'.length);

  // Publish a card owned by buyer so we can test DELETE /api/card/:slug isolation too.
  const cardRes = await call(env, '/api/card', {
    method: 'POST',
    headers: { Authorization: `Bearer ${buyer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fullName: 'Owner Card' }),
  });
  assert.equal(cardRes.status, 200);
  const cardSlug = (await cardRes.json()).slug;
  assert.ok(cardSlug);

  const consentForIso = await getConsent(env, {
    client_id: client.client_id, redirect_uri: REDIRECT_URI, response_type: 'code',
    code_challenge: makePkce().challenge, code_challenge_method: 'S256',
  });

  // OAuth access token (and its unprefixed inner JWT) MUST be rejected on every Pro, Team, Key-Mgmt, REST, A2A, Auth.md, and OAuth-Approve route.
  for (const candidate of [oauthToken, rawInnerJwt]) {
    for (const [p, method, extraHeaders] of [
      ['/api/upload-image', 'POST', {}],
      ['/api/signature', 'POST', {}],
      ['/api/card', 'POST', {}],
      [`/api/card/${cardSlug}`, 'DELETE', {}],
      ['/api/team', 'POST', {}],
      ['/api/v1/access-key', 'GET', {}],
      ['/api/v1/access-key', 'POST', {}],
      ['/api/v1/templates', 'GET', {}],
      ['/api/v1/signatures/batch', 'POST', {}],
      ['/a2a/message:send', 'POST', { 'A2A-Version': '1.0', 'Content-Type': 'application/a2a+json' }],
      ['/api/v1/agent/approve', 'POST', {}],
      ['/oauth/authorize', 'POST', {}],
    ]) {
      const res = await call(env, p, {
        method,
        headers: { Authorization: `Bearer ${candidate}`, 'Content-Type': 'application/json', ...extraHeaders },
        ...(method === 'POST' ? { body: JSON.stringify({ request_token: consentForIso.requestToken, user_code: 'AAAA-BBBB', decision: 'approve', action: 'rotate' }) } : {}),
      });
      assert.ok([400, 401].includes(res.status), `${method} ${p} rejects OAuth token (got ${res.status})`);
      if (p !== '/api/v1/agent/approve') assert.equal(res.status, 401, `${method} ${p} returns 401 for OAuth token`);
    }
    const verifyRes = await call(env, '/api/verify-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: candidate }),
    });
    assert.equal((await verifyRes.json()).valid, false);
  }

  // auth.md temporary agent key respects its consented scopes (cannot call extract_brand!).
  const agentReg = await (await call(env, '/api/v1/agent/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent_name: 'Scoped Agent' }),
  })).json();
  const agentReqToken = new URL(agentReg.claim.verification_uri).searchParams.get('request');
  assert.equal((await call(env, '/api/v1/agent/approve', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${buyer.token}` },
    body: JSON.stringify({ request_token: agentReqToken, user_code: agentReg.claim.user_code }),
  })).status, 200);
  const agentKey = (await (await call(env, '/api/v1/agent/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claim_token: agentReg.claim_token }),
  })).json()).access_token;
  assert.equal((await callMcp(env, agentKey, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200);
  assert.equal((await callMcp(env, agentKey, 'tools/call', { name: 'extract_brand', arguments: { url: 'acme.com' } })).status, 403, 'auth.md key cannot call unconsented extract_brand scope');

  // Team colleague cannot approve OAuth consent.
  const teamCreate = await call(env, '/api/team', {
    method: 'POST',
    headers: { Authorization: `Bearer ${buyer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: 1, data: { company: 'Test' } }),
  });
  const teamId = (await teamCreate.json()).id;
  const memberToken = (await (await call(env, `/api/team/${teamId}/join`, { method: 'POST' })).json()).token;
  assert.equal((await approveConsent(env, consentForIso.requestToken, memberToken)).res.status, 403);

  // Bulk-key rotation AND explicit bulk-key revocation both invalidate OAuth tokens, and re-authorizing works after revoke.
  assert.equal((await call(env, '/api/v1/access-key', {
    method: 'POST', headers: { Authorization: `Bearer ${buyer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'rotate' }),
  })).status, 200);
  assert.equal((await callMcp(env, oauthToken, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: client.client_id, client_secret: client.client_secret })).res.status, 400);

  const tokAfterRotate = await authorizeAndExchange(env, client, buyer.token);
  assert.equal((await callMcp(env, tokAfterRotate.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200);
  assert.equal((await call(env, '/api/v1/access-key', {
    method: 'POST', headers: { Authorization: `Bearer ${buyer.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'revoke' }),
  })).status, 200);
  assert.equal((await callMcp(env, tokAfterRotate.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401, 'bulk-key revoke invalidates OAuth access token');
  assert.equal((await postToken(env, { grant_type: 'refresh_token', refresh_token: tokAfterRotate.refresh_token, client_id: client.client_id, client_secret: client.client_secret })).res.status, 400, 'bulk-key revoke invalidates OAuth refresh token');
  const tokAfterRevoke = await authorizeAndExchange(env, client, buyer.token);
  assert.equal((await callMcp(env, tokAfterRevoke.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200, 'buyer can cleanly re-authorize after revoking bulk key');

  // Full Stripe refund & charge dispute revoke active OAuth access and refresh tokens immediately.
  for (const eventType of ['charge.refunded', 'charge.dispute.created']) {
    const revEnv = makeEnv();
    const b = await buy(revEnv, 'pro');
    const { data: c } = await registerClient(revEnv);
    const t = await authorizeAndExchange(revEnv, c, b.token);
    assert.equal((await callMcp(revEnv, t.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 200);
    await webhook(revEnv, eventType, { payment_intent: b.paymentIntent, amount: 900, amount_refunded: 900, refunded: true });
    assert.equal((await callMcp(revEnv, t.access_token, 'tools/call', { name: 'list_templates', arguments: {} })).status, 401);
    assert.equal((await postToken(revEnv, { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: c.client_id, client_secret: c.client_secret })).res.status, 400);
  }
}

// ── 6. Consent UI Client Script (js/oauth-authorize.js) Safety Checks ────────
{
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const scriptSource = fs.readFileSync(path.join(root, 'js/oauth-authorize.js'), 'utf8');
  const siteFacts = JSON.parse(JSON.stringify(globalThis.SiteFacts));

  function makeEl(id, defaults = {}) {
    const listeners = new Map();
    return {
      id, textContent: '', href: '', value: '', hidden: false, disabled: false, ...defaults,
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      async trigger(type, ev = {}) { for (const fn of listeners.get(type) || []) await fn({ preventDefault() {}, ...ev }); },
    };
  }
  async function runConsentUi({ requestToken, storedToken, fetchImpl }) {
    const elements = {
      'oauth-request-token': makeEl('oauth-request-token', { value: requestToken }),
      'oauth-status': makeEl('oauth-status'),
      'oauth-error': makeEl('oauth-error', { hidden: true }),
      'purchase-status': makeEl('purchase-status'),
      'retry-purchase': makeEl('retry-purchase', { hidden: true }),
      'purchase-help': makeEl('purchase-help', { hidden: true }),
      'purchase-support': makeEl('purchase-support'),
      'oauth-consent-form': makeEl('oauth-consent-form'),
      'oauth-approve': makeEl('oauth-approve', { disabled: true, textContent: 'Allow access' }),
      'oauth-deny': makeEl('oauth-deny'),
    };
    const replacedHistory = [];
    const navigated = [];
    const context = {
      URL,
      Set,
      location: {
        href: `${ORIGIN}/oauth/authorize?client_id=abc&code_challenge=xyz&state=s1`,
        replace: (u) => navigated.push(u),
      },
      history: { replaceState: (_s, _t, u) => replacedHistory.push(u) },
      localStorage: { getItem: (k) => (k === siteFacts.proTokenStorageKey ? storedToken : null) },
      document: { getElementById: (id) => elements[id] || null },
      window: { SiteFacts: siteFacts },
      fetch: fetchImpl,
      console,
    };
    vm.createContext(context);
    await vm.runInContext(scriptSource, context);
    return { elements, replacedHistory, navigated };
  }

  const okUi = await runConsentUi({
    requestToken: 'signed-req-token',
    storedToken: 'buyer-pro-token',
    fetchImpl: async (u) => {
      if (u === '/api/v1/access-key') return { ok: true, status: 200, json: async () => ({ plan: 'pro', maxRows: 19 }) };
      if (u === '/oauth/authorize') return { ok: true, status: 200, json: async () => ({ redirect_uri: `${REDIRECT_URI}?code=c1&state=s1` }) };
      throw new Error('unexpected ' + u);
    },
  });
  assert.deepEqual(okUi.replacedHistory, ['/oauth/authorize']);
  assert.equal(okUi.elements['oauth-approve'].disabled, false);
  await okUi.elements['oauth-consent-form'].trigger('submit');
  assert.deepEqual(okUi.navigated, [`${REDIRECT_URI}?code=c1&state=s1`]);

  const evilUi = await runConsentUi({
    requestToken: 'signed-req-token',
    storedToken: 'buyer-pro-token',
    fetchImpl: async (u) => {
      if (u === '/api/v1/access-key') return { ok: true, status: 200, json: async () => ({ plan: 'pro', maxRows: 19 }) };
      if (u === '/oauth/authorize') return { ok: true, status: 200, json: async () => ({ redirect_uri: 'https://evil.example/r/steal' }) };
      throw new Error('unexpected ' + u);
    },
  });
  await evilUi.elements['oauth-consent-form'].trigger('submit');
  assert.deepEqual(evilUi.navigated, []);
  assert.equal(evilUi.elements['oauth-error'].hidden, false);
}

// ── 7. Rate-Limit Keying (Shared Egress Safe), Body Caps & Log Hygiene ───────
{
  const env = makeEnv();
  const buyer = await buy(env, 'pro');
  const { data: client } = await registerClient(env);
  const g1 = await authorizeAndExchange(env, client, buyer.token);
  const g2 = await authorizeAndExchange(env, client, buyer.token);

  // Two grants refreshing behind the same Google backend egress IP get distinct per-grant rate-limit keys.
  env.limiterKeys.length = 0;
  await postToken(env, { grant_type: 'refresh_token', refresh_token: g1.refresh_token, client_id: client.client_id, client_secret: client.client_secret }, { headers: { 'CF-Connecting-IP': '198.51.100.10' } });
  await postToken(env, { grant_type: 'refresh_token', refresh_token: g2.refresh_token, client_id: client.client_id, client_secret: client.client_secret }, { headers: { 'CF-Connecting-IP': '198.51.100.10' } });
  const refreshKeys = env.limiterKeys.filter((k) => k.startsWith(`oauth:refresh:${client.client_id}:`));
  assert.equal(refreshKeys.length, 2);
  assert.notEqual(refreshKeys[0], refreshKeys[1], 'distinct grants behind same Google egress IP do not collide in rate limit');

  const errors = [];
  const realError = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    assert.equal((await registerClient({ ...env, RATE_LIMIT: undefined })).res.status, 503);
    assert.equal((await registerClient({ ...env, RATE_LIMIT: { limit: async () => ({ success: false }) } })).res.status, 429);

    const big = await call(env, '/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], pad: 'x'.repeat(5000) }),
    });
    assert.equal(big.status, 413);

    const secretVerifier = 'SUPER-SECRET-PKCE-VERIFIER-' + 'z'.repeat(30);
    const secretCode = 'esg_code_SUPER_SECRET_CODE_VALUE';
    const crashEnv = makeEnv({
      UPLOADS: {
        get: async () => { throw new Error('R2 failure containing pi_secret_123'); },
        put: async () => { throw new Error('R2 failure'); },
      },
    });
    const crashRes = await postToken(crashEnv, {
      grant_type: 'authorization_code',
      code: secretCode,
      redirect_uri: REDIRECT_URI,
      client_id: 'esg_cid_0123456789abcdef0123456789abcdef',
      client_secret: 'esg_cs_SUPER_SECRET_CLIENT_SECRET',
      code_verifier: secretVerifier,
    });
    assert.equal(crashRes.res.status, 503);
    const allLogs = errors.join('\n');
    const bodyText = JSON.stringify(crashRes.data);
    for (const sensitive of [secretVerifier, secretCode, 'esg_cs_SUPER_SECRET_CLIENT_SECRET', 'pi_secret_123', SECRET]) {
      assert.ok(!allLogs.includes(sensitive), `error log must not leak ${sensitive}`);
      assert.ok(!bodyText.includes(sensitive), `error body must not leak ${sensitive}`);
    }
  } finally {
    console.error = realError;
  }
}

console.log('OAuth 2.1 & Connected Apps MCP tests passed: discovery, RFC 9728, domain verification, DCR gating, IPv6 /48 limit, redirect allowlist, PKCE S256, concurrent/windowed/sequential code replay, Persistent Linking refresh, revoke race, cross-client isolation, scope boundaries, token isolation, SSRF, consent UI and log hygiene.');
