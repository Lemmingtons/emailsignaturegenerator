#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const fromRoot = (file) => path.join(root, file);

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

// The icon styles the generator actually offers, read from the markup rather than
// hardcoded, so a new toggle is covered by the checks below the moment it ships.
function iconStylesOffered() {
  const html = fs.readFileSync(fromRoot('generator.html'), 'utf8');
  const group = html.match(/id="icon-style-toggles"[\s\S]*?<\/div>/);
  if (!group) {
    fail('generator.html no longer has an #icon-style-toggles group');
    return [];
  }
  return [...group[0].matchAll(/data-value="([^"]+)"/g)].map((m) => m[1]);
}

function checkSyntax(file, mode) {
  const args = ['--check'];
  const options = { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] };
  if (mode === 'module') {
    args.push('--input-type=module');
    options.input = fs.readFileSync(fromRoot(file));
    options.stdio = ['pipe', 'pipe', 'pipe'];
  } else {
    args.push(file);
  }
  try {
    execFileSync(process.execPath, args, options);
  } catch (err) {
    fail(`${file} failed syntax check:\n${String(err.stderr || err.message)}`);
  }
}

function checkWorkerBehavior() {
  const script = [
    "import fs from 'node:fs';",
    // Imported from its real path, not a data: URL, so the Worker's own relative
    // imports (the PNG encoder) resolve the way they do under wrangler.
    "const worker = await import(new URL('_worker.js', 'file://' + process.cwd() + '/').href);",
    "function text(value) { return new TextEncoder().encode(value); }",
    "function b64url(value) { return Buffer.from(value).toString('base64').replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/g, ''); }",
    "async function signJwt(payload, secret) {",
    "  const header = b64url(text(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));",
    "  const body = b64url(text(JSON.stringify(payload)));",
    "  const input = header + '.' + body;",
    "  const key = await crypto.subtle.importKey('raw', text(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);",
    "  const sig = await crypto.subtle.sign('HMAC', key, text(input));",
    "  return input + '.' + b64url(sig);",
    "}",
    "async function signWebhook(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {",
    "  const key = await crypto.subtle.importKey('raw', text(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);",
    "  const sig = await crypto.subtle.sign('HMAC', key, text(timestamp + '.' + payload));",
    "  return 't=' + timestamp + ',v1=' + Buffer.from(sig).toString('hex');",
    "}",
    "const stored = new Map();",
    "const bucket = {",
    "  delete: async (key) => { stored.delete(key); },",
    "  head: async (key) => (stored.has(key) ? { key } : null),",
    "  put: async (key, body, options) => { stored.set(key, { body, httpMetadata: options.httpMetadata, customMetadata: options.customMetadata }); },",
    "  get: async (key) => {",
    "    const value = stored.get(key);",
    "    if (!value) return null;",
    "    return { body: value.body, httpMetadata: value.httpMetadata, httpEtag: 'test-etag', text: async () => String(value.body), writeHttpMetadata(headers) { headers.set('Content-Type', value.httpMetadata.contentType); } };",
    "  },",
    // Mirrors R2's paging contract, so a Worker that fails to follow the cursor
    // is caught here rather than silently listing only the first page in production.
    "  list: async ({ prefix, limit, cursor, include = [] }) => {",
    "    const all = [...stored.keys()].filter((k) => k.startsWith(prefix));",
    "    const start = cursor ? parseInt(cursor, 10) : 0;",
    "    const page = all.slice(start, start + limit);",
    "    const next = start + page.length;",
    "    return { objects: page.map((key) => (include.includes('customMetadata') ? { key, customMetadata: stored.get(key).customMetadata } : { key })), truncated: next < all.length, cursor: String(next) };",
    "  },",
    "};",
    "const assetRequests = [];",
    "const publicAssets = new Set(['/', '/blog/', '/index.html', '/generator.html', '/about.html', '/contact.html', '/css/styles.css', '/js/app.js', '/assets/og-image.png', '/assets/logo-512.png', '/assets/blog/student-signature-anatomy.svg', '/datasets/compliance.json', '/blog/index.html', '/blog/email-signature-best-practices.html', '/seo/email-signature-generator-for-gmail.html', '/robots.txt', '/js/brand-tool.js', '/email-signature-templates.html', '/email-signature-templates/classic.html', '/brand-extractor.html']);",
    "const limiterKeys = [];",
    "const env = { PRO_SIGNING_SECRET: 'test-secret', STRIPE_WEBHOOK_SECRET: 'whsec_test', STRIPE_PAYMENT_LINK_ID: 'plink_TEST', STRIPE_LIVEMODE: 'false', UPLOADS: bucket, RATE_LIMIT: { limit: async ({ key }) => { limiterKeys.push(key); return { success: true }; } }, ASSETS: { fetch: async (request) => {",
    "  const pathname = new URL(request.url).pathname;",
    "  assetRequests.push(pathname);",
    "  if (publicAssets.has(pathname)) return new Response('public asset', { status: 200 });",
    "  return new Response('missing', { status: 404 });",
    "} } };",
    "const postStripeEvent = async (event, targetEnv = env) => {",
    "  const payload = JSON.stringify(event);",
    "  return worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signWebhook(payload, targetEnv.STRIPE_WEBHOOK_SECRET) }, body: payload }), targetEnv);",
    "};",
    "const token = await signJwt({ sub: 'cus_TEST123', exp: Math.floor(Date.now() / 1000) + 60 }, env.PRO_SIGNING_SECRET);",
    // JWT expiry is mandatory, numeric, finite, and in the future.
    "const verifyToken = async (candidate, body) => {",
    "  const response = await worker.default.fetch(new Request('https://example.com/api/verify-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? JSON.stringify({ token: candidate }) : body }), env);",
    "  return { response, result: await response.json() };",
    "};",
    "const validCheck = await verifyToken(token);",
    "if (validCheck.response.status !== 200 || !validCheck.result.valid) throw new Error('future numeric exp was rejected');",
    "if ('payload' in validCheck.result) throw new Error('verify-token exposed its signed payload');",
    "for (const [label, exp] of [['absent', undefined], ['string', String(Math.floor(Date.now() / 1000) + 60)], ['null', null]]) {",
    "  const payload = { sub: 'cus_TEST123' }; if (exp !== undefined) payload.exp = exp;",
    "  const checked = await verifyToken(await signJwt(payload, env.PRO_SIGNING_SECRET));",
    "  if (checked.result.valid || checked.result.reason !== 'invalid_expiry') throw new Error(label + ' exp was accepted');",
    "}",
    "const expiredCheck = await verifyToken(await signJwt({ sub: 'cus_TEST123', exp: Math.floor(Date.now() / 1000) }, env.PRO_SIGNING_SECRET));",
    "if (expiredCheck.result.valid || expiredCheck.result.reason !== 'expired') throw new Error('expired exp was accepted');",
    "const verifyException = await verifyToken('', '{not json');",
    "if (verifyException.response.status !== 400 || verifyException.result.reason !== 'invalid_json' || 'detail' in verifyException.result) throw new Error('verify-token did not reject malformed JSON cleanly');",
    // Uptime monitors read /api/health: 200 when wired up, 503 naming no values.
    "const health = await worker.default.fetch(new Request('https://example.com/api/health'), env);",
    "const healthBody = await health.json();",
    "if (health.status !== 200 || healthBody.ok !== true) throw new Error('health check failed with full env: ' + JSON.stringify(healthBody));",
    "if (health.headers.get('Cache-Control') !== 'no-store') throw new Error('health check is cacheable');",
    "const unhealthy = await worker.default.fetch(new Request('https://example.com/api/health'), { ...env, STRIPE_WEBHOOK_SECRET: '' });",
    "const unhealthyBody = await unhealthy.json();",
    "if (unhealthy.status !== 503 || unhealthyBody.checks.webhook !== false) throw new Error('health check missed a missing webhook secret');",
    "if (JSON.stringify(healthBody).includes(env.PRO_SIGNING_SECRET) || JSON.stringify(healthBody).includes(env.STRIPE_WEBHOOK_SECRET)) throw new Error('health check exposed a secret');",
    "const noMode = await worker.default.fetch(new Request('https://example.com/api/health'), { ...env, STRIPE_LIVEMODE: '' });",
    "if (noMode.status !== 503 || (await noMode.json()).checks.stripeMode !== false) throw new Error('health check missed an invalid STRIPE_LIVEMODE');",
    "const brokenBucket = await worker.default.fetch(new Request('https://example.com/api/health'), { ...env, UPLOADS: { head: async () => { throw new Error('r2 down'); } } });",
    "if (brokenBucket.status !== 503) throw new Error('health check missed an R2 failure');",
    // While the live site sells the team pack, the Worker must recognise its link.
    "const liveNoTeam = await worker.default.fetch(new Request('https://example.com/api/health'), { ...env, STRIPE_LIVEMODE: 'true', STRIPE_TEAM_PAYMENT_LINK_ID: '' });",
    "if (globalThis.SiteFacts.teamPaymentLink && (liveNoTeam.status !== 503 || (await liveNoTeam.json()).checks.teamPaymentLink !== false)) throw new Error('health check missed a missing team Payment Link');",
    "const liveTeam = await worker.default.fetch(new Request('https://example.com/api/health'), { ...env, STRIPE_LIVEMODE: 'true', STRIPE_TEAM_PAYMENT_LINK_ID: 'plink_TEAM' });",
    "if (liveTeam.status !== 200) throw new Error('health check failed with the team Payment Link set');",
    // Unexpected exceptions become a logged 500 rather than a Cloudflare error page.
    "const throwingEnv = { ...env, UPLOADS: { ...bucket, put: async () => { throw new Error('r2 put failed'); } } };",
    "const crashed = await worker.default.fetch(new Request('https://example.com/api/signature', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}' }), throwingEnv);",
    "const loggedErrors = []; const realConsoleError = console.error; console.error = (line) => loggedErrors.push(String(line));",
    "const crashedRead = await worker.default.fetch(new Request('https://example.com/api/signature/' + 'B'.repeat(43)), { ...env, UPLOADS: { get: async (key) => { throw new Error('r2 get failed for ' + key); } } });",
    "console.error = realConsoleError;",
    "if (crashedRead.status !== 500) throw new Error('unhandled R2 read failure returned ' + crashedRead.status);",
    "if (loggedErrors.some((line) => line.includes('BBBB') || line.includes('signatures/'))) throw new Error('error log leaked a saved-signature id or storage key: ' + loggedErrors.join(' | '));",
    "if (!loggedErrors.some((line) => line.includes('/api/signature'))) throw new Error('unhandled error was not logged with its route');",
    "if (crashed.status !== 500 || (await crashed.json()).code !== 'server_error') throw new Error('unhandled exception did not return a clean 500');",
    // New Stripe purchases use opaque, durable entitlements and can be revoked.
    "const pendingPurchase = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_test_PURCHASE'), env);",
    "if (pendingPurchase.status !== 202 || pendingPurchase.headers.get('Retry-After') !== '3') throw new Error('checkout redirect did not wait safely for its signed webhook');",
    "const purchaseSession = { id: 'cs_test_PURCHASE', mode: 'payment', status: 'complete', payment_status: 'paid', livemode: false, payment_link: env.STRIPE_PAYMENT_LINK_ID, payment_intent: 'pi_PURCHASE' };",
    "const purchaseWebhook = await postStripeEvent({ id: 'evt_PURCHASE', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: purchaseSession } });",
    "if (purchaseWebhook.status !== 200) throw new Error('paid checkout webhook returned ' + purchaseWebhook.status);",
    "const purchase = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_test_PURCHASE'), env);",
    "if (purchase.status !== 302) throw new Error('paid checkout did not redirect: ' + purchase.status);",
    "const purchaseLocation = purchase.headers.get('Location') || '';",
    "if (purchaseLocation.includes('pi_PURCHASE') || purchaseLocation.includes('cus_')) throw new Error('payment redirect exposed a Stripe identifier');",
    "if (new URL(purchaseLocation).search) throw new Error('payment redirect put the token in the query string');",
    "const purchaseToken = new URLSearchParams(new URL(purchaseLocation).hash.slice(1)).get('token');",
    "if (!purchaseToken) throw new Error('paid checkout did not issue a token');",
    "const purchaseCheck = await verifyToken(purchaseToken);",
    "if (!purchaseCheck.result.valid || 'payload' in purchaseCheck.result) throw new Error('durable entitlement was not accepted safely');",
    // Pro is lifetime: entitlement tokens outlive their exp while R2 says active.
    "const purchasePayload = JSON.parse(Buffer.from(purchaseToken.split('.')[1], 'base64url').toString());",
    "if (purchasePayload.exp < Math.floor(Date.now() / 1000) + 50 * 365 * 24 * 60 * 60) throw new Error('new entitlement token still expires within a lifetime');",
    "const expiredEntitlementToken = await signJwt({ ...purchasePayload, iat: 1, exp: 2 }, env.PRO_SIGNING_SECRET);",
    "const expiredEntitlementCheck = await verifyToken(expiredEntitlementToken);",
    "if (!expiredEntitlementCheck.result.valid) throw new Error('a one-year entitlement token was downgraded after expiry: ' + expiredEntitlementCheck.result.reason);",
    "const forgedExpired = await verifyToken(await signJwt({ ...purchasePayload, iat: 1, exp: 2 }, 'wrong-secret'));",
    "if (forgedExpired.result.valid) throw new Error('an expired token with a forged signature was accepted');",
    "const liveEnv = { ...env, STRIPE_LIVEMODE: 'true' };",
    "const liveSession = { ...purchaseSession, id: 'cs_live_PURCHASE', livemode: true, payment_intent: 'pi_LIVEPURCHASE' };",
    "const liveWebhook = await postStripeEvent({ id: 'evt_LIVEPURCHASE', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), livemode: true, data: { object: liveSession } }, liveEnv);",
    "if (liveWebhook.status !== 200) throw new Error('live checkout webhook returned ' + liveWebhook.status);",
    "const livePurchase = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_live_PURCHASE'), liveEnv);",
    "if (livePurchase.status !== 302) throw new Error('live checkout session id was rejected: ' + livePurchase.status);",
    "const wrongLinkSession = { ...purchaseSession, id: 'cs_test_WRONG', payment_intent: 'pi_WRONG', payment_link: 'plink_OTHER' };",
    "await postStripeEvent({ id: 'evt_WRONG', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: wrongLinkSession } });",
    "const wrongLink = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_test_WRONG'), env);",
    "if (wrongLink.status === 302) throw new Error('checkout from an unexpected payment link was accepted');",
    "const unsignedWebhook = await worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=00' }, body: '{}' }), env);",
    "if (unsignedWebhook.status !== 400) throw new Error('invalid Stripe webhook signature was accepted');",
    "const stalePayload = JSON.stringify({ id: 'evt_STALE', type: 'ignored', created: 1, livemode: false, data: { object: {} } });",
    "const staleWebhook = await worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signWebhook(stalePayload, env.STRIPE_WEBHOOK_SECRET, 1) }, body: stalePayload }), env);",
    "if (staleWebhook.status !== 400) throw new Error('stale Stripe webhook signature was accepted');",
    "const refundEvent = JSON.stringify({ id: 'evt_REFUND', type: 'charge.refunded', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { id: 'ch_TEST', amount: 900, amount_refunded: 900, refunded: true, payment_intent: 'pi_PURCHASE' } } });",
    "const refundResponse = await worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signWebhook(refundEvent, env.STRIPE_WEBHOOK_SECRET) }, body: refundEvent }), env);",
    "if (refundResponse.status !== 200) throw new Error('valid refund webhook returned ' + refundResponse.status);",
    "const revokedCheck = await verifyToken(purchaseToken);",
    "if (revokedCheck.result.valid || revokedCheck.result.reason !== 'entitlement_revoked') throw new Error('refund did not revoke entitlement');",
    "const revokedExpiredCheck = await verifyToken(expiredEntitlementToken);",
    "if (revokedExpiredCheck.result.valid || revokedExpiredCheck.result.reason !== 'entitlement_revoked') throw new Error('refund did not revoke an expired lifetime token');",
    "const replayedCheckout = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_test_PURCHASE'), env);",
    "if (replayedCheckout.status !== 403) throw new Error('checkout replay reactivated a refunded entitlement');",
    "const disputeSession = { id: 'cs_test_DISPUTE', mode: 'payment', status: 'complete', payment_status: 'paid', livemode: false, payment_link: env.STRIPE_PAYMENT_LINK_ID, payment_intent: 'pi_DISPUTE' };",
    "await postStripeEvent({ id: 'evt_DISPUTE_PURCHASE', type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: disputeSession } });",
    "const disputePurchase = await worker.default.fetch(new Request('https://example.com/api/verify-payment?session_id=cs_test_DISPUTE'), env);",
    "if (disputePurchase.status !== 302) throw new Error('dispute fixture purchase did not redirect');",
    "const disputeToken = new URLSearchParams(new URL(disputePurchase.headers.get('Location')).hash.slice(1)).get('token');",
    "const disputeEvent = JSON.stringify({ id: 'evt_DISPUTE', type: 'charge.dispute.created', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { id: 'dp_TEST', payment_intent: 'pi_DISPUTE' } } });",
    "const disputeResponse = await worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signWebhook(disputeEvent, env.STRIPE_WEBHOOK_SECRET) }, body: disputeEvent }), env);",
    "if (disputeResponse.status !== 200 || (await verifyToken(disputeToken)).result.valid) throw new Error('dispute did not revoke entitlement');",
    "const wonDisputeEvent = JSON.stringify({ id: 'evt_DISPUTE_WON', type: 'charge.dispute.closed', created: Math.floor(Date.now() / 1000), livemode: false, data: { object: { id: 'dp_TEST', status: 'won', payment_intent: 'pi_DISPUTE' } } });",
    "const wonDisputeResponse = await worker.default.fetch(new Request('https://example.com/api/stripe-webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': await signWebhook(wonDisputeEvent, env.STRIPE_WEBHOOK_SECRET) }, body: wonDisputeEvent }), env);",
    "if (wonDisputeResponse.status !== 200 || !(await verifyToken(disputeToken)).result.valid) throw new Error('won dispute did not restore paid entitlement');",
    "const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]);",
    "const revokedUpload = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + purchaseToken, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), env);",
    "if (revokedUpload.status !== 401 || (await revokedUpload.json()).detail !== 'entitlement_revoked') throw new Error('protected action accepted a refunded entitlement');",
    // Missing, failed, malformed, and exhausted native limiter bindings all fail closed.
    "const noLimiterEnv = { PRO_SIGNING_SECRET: env.PRO_SIGNING_SECRET, UPLOADS: bucket };",
    "const noLimiter = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), noLimiterEnv);",
    "if (noLimiter.status !== 503 || (await noLimiter.json()).code !== 'rate_limit_not_configured') throw new Error('production upload did not fail closed without RATE_LIMIT');",
    "const brokenLimiterEnv = { ...noLimiterEnv, RATE_LIMIT: { limit: async () => { throw new Error('binding unavailable'); } } };",
    "const brokenLimiter = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), brokenLimiterEnv);",
    "if (brokenLimiter.status !== 503 || (await brokenLimiter.json()).code !== 'rate_limit_unavailable') throw new Error('failed RATE_LIMIT binding did not fail closed');",
    "const malformedLimiterEnv = { ...noLimiterEnv, RATE_LIMIT: { limit: async () => ({}) } };",
    "const malformedLimiter = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), malformedLimiterEnv);",
    "if (malformedLimiter.status !== 503 || (await malformedLimiter.json()).code !== 'rate_limit_unavailable') throw new Error('malformed RATE_LIMIT response did not fail closed');",
    "const exhaustedLimiterEnv = { ...noLimiterEnv, RATE_LIMIT: { limit: async () => ({ success: false }) } };",
    "const exhaustedLimiter = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), exhaustedLimiterEnv);",
    "if (exhaustedLimiter.status !== 429 || (await exhaustedLimiter.json()).code !== 'rate_limited') throw new Error('exhausted RATE_LIMIT binding was not enforced');",
    "const upload = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg', 'X-Image-Type': 'photo' }, body: jpeg }), env);",
    "if (upload.status !== 200) throw new Error('upload returned ' + upload.status + ': ' + await upload.text());",
    "if (!limiterKeys.includes('upload:cus_TEST123')) throw new Error('native limiter did not receive the customer key');",
    "const uploaded = await upload.json();",
    "if (uploaded.url.includes('cus_TEST123')) throw new Error('public upload URL exposes Stripe customer id');",
    "const served = await worker.default.fetch(new Request(uploaded.url), env);",
    "if (served.status !== 200) throw new Error('served upload returned ' + served.status);",
    "if (!uploaded.url.includes('/photo.jpg')) throw new Error('photo slot url mismatch: ' + uploaded.url);",
    // Logo slot: must store alongside the photo, not replace it.
    "const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);",
    "const logoUp = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/png', 'X-Image-Type': 'logo' }, body: png }), env);",
    "if (logoUp.status !== 200) throw new Error('logo upload returned ' + logoUp.status + ': ' + await logoUp.text());",
    "const logoUploaded = await logoUp.json();",
    "if (!logoUploaded.url.includes('/logo.png')) throw new Error('logo slot url mismatch: ' + logoUploaded.url);",
    "if (logoUploaded.url.includes('cus_TEST123')) throw new Error('public logo URL exposes Stripe customer id');",
    "const logoServed = await worker.default.fetch(new Request(logoUploaded.url), env);",
    "if (logoServed.status !== 200) throw new Error('served logo returned ' + logoServed.status);",
    "const photoStillThere = await worker.default.fetch(new Request(uploaded.url), env);",
    "if (photoStillThere.status !== 200) throw new Error('logo upload evicted the photo slot');",
    // Animated GIF support for the animated-photo feature.
    "const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]);",
    "const gifUp = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/gif', 'X-Image-Type': 'photo' }, body: gif }), env);",
    "if (gifUp.status !== 200) throw new Error('gif upload returned ' + gifUp.status + ': ' + await gifUp.text());",
    "const gifUploaded = await gifUp.json();",
    "if (gifUploaded.contentType !== 'image/gif') throw new Error('gif content type mismatch: ' + gifUploaded.contentType);",
    "const gifServed = await worker.default.fetch(new Request(gifUploaded.url), env);",
    "if (gifServed.status !== 200) throw new Error('served gif returned ' + gifServed.status);",
    "if (gifServed.headers.get('Content-Type') !== 'image/gif') throw new Error('served gif content type mismatch');",
    // Uploading a GIF into the photo slot preserves the earlier jpg so emails already sent keep displaying.
    "const preservedJpg = await worker.default.fetch(new Request(uploaded.url), env);",
    "if (preservedJpg.status !== 200) throw new Error('same-slot different-extension file was broken for existing sent emails');",
    // WebP sniffing, cta/divider slots, and non-image 415 rejection.
    "const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);",
    "const ctaUp = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/webp', 'X-Image-Type': 'cta' }, body: webp }), env);",
    "if (ctaUp.status !== 200 || !(await ctaUp.json()).url.includes('/cta.webp')) throw new Error('cta webp upload failed');",
    "const divUp = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/gif', 'X-Image-Type': 'divider' }, body: gif }), env);",
    "if (divUp.status !== 200 || !(await divUp.json()).url.includes('/divider.gif')) throw new Error('divider gif upload failed');",
    "const badImg = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/png', 'X-Image-Type': 'photo' }, body: '<html>not an image</html>' }), env);",
    "if (badImg.status !== 415) throw new Error('non-image upload returned ' + badImg.status);",
    // Unknown slots are rejected outright.
    "const badSlot = await worker.default.fetch(new Request('https://example.com/api/upload-image', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/png', 'X-Image-Type': 'banner' }, body: png }), env);",
    "if (badSlot.status !== 400) throw new Error('unknown image slot returned ' + badSlot.status);",
    // Social icons: tinted PNGs rendered on demand from masks embedded in the bundle.
    "const icon = await worker.default.fetch(new Request('https://example.com/i/linkedin-0891b2.png'), env);",
    "if (icon.status !== 200) throw new Error('icon returned ' + icon.status);",
    "if (icon.headers.get('Content-Type') !== 'image/png') throw new Error('icon content type mismatch');",
    "const iconBytes = new Uint8Array(await icon.arrayBuffer());",
    "const pngSig = [137, 80, 78, 71, 13, 10, 26, 10];",
    "if (!pngSig.every((b, i) => iconBytes[i] === b)) throw new Error('icon is not a PNG');",
    // Different platforms and different tints must produce different bytes.
    "const iconB = await worker.default.fetch(new Request('https://example.com/i/facebook-0891b2.png'), env);",
    "const bytesB = new Uint8Array(await iconB.arrayBuffer());",
    "if (iconBytes.length === bytesB.length && iconBytes.every((b, i) => b === bytesB[i])) throw new Error('different platforms produced identical icons');",
    "const iconC = await worker.default.fetch(new Request('https://example.com/i/linkedin-ea580c.png'), env);",
    "const bytesC = new Uint8Array(await iconC.arrayBuffer());",
    "if (iconBytes.length === bytesC.length && iconBytes.every((b, i) => b === bytesC[i])) throw new Error('different tints produced identical icons');",
    // The circle style is a separate render, not the plain tint under a new name.
    "const iconD = await worker.default.fetch(new Request('https://example.com/i/linkedin-0891b2-c.png'), env);",
    "if (iconD.status !== 200 || iconD.headers.get('Content-Type') !== 'image/png') throw new Error('circle icon returned ' + iconD.status);",
    "const bytesD = new Uint8Array(await iconD.arrayBuffer());",
    "if (iconBytes.length === bytesD.length && iconBytes.every((b, i) => b === bytesD[i])) throw new Error('circle icon matched the plain icon');",
    "const badSuffix = await worker.default.fetch(new Request('https://example.com/i/linkedin-0891b2-x.png'), env);",
    "if (badSuffix.status !== 404) throw new Error('unknown icon suffix returned ' + badSuffix.status);",
    // Reject anything not on the allow-list.
    "const badIcon = await worker.default.fetch(new Request('https://example.com/i/nonsense-0891b2.png'), env);",
    "if (badIcon.status !== 404) throw new Error('unknown icon platform returned ' + badIcon.status);",
    "const badHex = await worker.default.fetch(new Request('https://example.com/i/linkedin-zzzzzz.png'), env);",
    "if (badHex.status !== 404) throw new Error('invalid icon hex returned ' + badHex.status);",
    // Saved signatures: Pro-gated write, capability-id read, no personal data cached.
    "const sigBody = JSON.stringify({ version: 1, template: 'classic', data: { fullName: 'Jane Smith', email: 'jane@example.com' }, style: { primaryColor: '#0891B2' } });",
    "const sigSave = await worker.default.fetch(new Request('https://example.com/api/signature', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: sigBody }), env);",
    "if (sigSave.status !== 200) throw new Error('signature save returned ' + sigSave.status + ': ' + await sigSave.text());",
    "const saved = await sigSave.json();",
    "if (!/^[A-Za-z0-9_-]{40,64}$/.test(saved.id)) throw new Error('signature id is not an opaque capability: ' + saved.id);",
    "if (saved.id.includes('cus_TEST123')) throw new Error('signature id exposes Stripe customer id');",
    "const sigRead = await worker.default.fetch(new Request('https://example.com/api/signature/' + saved.id), env);",
    "if (sigRead.status !== 200) throw new Error('signature read returned ' + sigRead.status);",
    "if (!(sigRead.headers.get('Cache-Control') || '').includes('no-store')) throw new Error('saved signature must not be cached');",
    "const readBack = await sigRead.json();",
    "if (readBack.data.fullName !== 'Jane Smith') throw new Error('saved signature did not round-trip');",
    "const sigNoAuth = await worker.default.fetch(new Request('https://example.com/api/signature', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: sigBody }), env);",
    "if (sigNoAuth.status !== 401) throw new Error('unauthenticated signature save returned ' + sigNoAuth.status);",
    "const sigBadJson = await worker.default.fetch(new Request('https://example.com/api/signature', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: 'not json' }), env);",
    "if (sigBadJson.status !== 400) throw new Error('malformed signature save returned ' + sigBadJson.status);",
    "const sigMissing = await worker.default.fetch(new Request('https://example.com/api/signature/" + 'A'.repeat(43) + "'), env);",
    "if (sigMissing.status !== 404) throw new Error('unknown signature id returned ' + sigMissing.status);",
    // Card pages: Pro-gated publish, public server-rendered page, owner-only replace.
    // These are deliberately public and indexable, which is why the ownership and
    // escaping checks below matter more here than anywhere else in the Worker.
    "const cardSitemapUrl = 'https://example.com/sitemap-cards.xml';",
    "const generatorSitemapEntry = '<url><loc>https://example.com/generator</loc></url>';",
    "const emptyCardSitemap = await worker.default.fetch(new Request(cardSitemapUrl), env);",
    "if (emptyCardSitemap.status !== 200 || !(await emptyCardSitemap.text()).includes(generatorSitemapEntry)) throw new Error('empty cards sitemap omitted the generator entry');",
    "stored.set('cards/only-thin-card.json', { customMetadata: { indexable: '0' } });",
    "const onlyThinSitemap = await (await worker.default.fetch(new Request(cardSitemapUrl), env)).text();",
    "if (!onlyThinSitemap.includes(generatorSitemapEntry) || onlyThinSitemap.includes('/c/only-thin-card')) throw new Error('cards sitemap with only thin cards did not use the generator entry');",
    "stored.delete('cards/only-thin-card.json');",
    "const cardBody = JSON.stringify({ fullName: 'Jane Smith', title: 'Marketing Manager', company: 'Acme Corp', phone: '0400 000 000', email: 'jane@acme.com', website: 'https://acme.com', linkedin: 'https://linkedin.com/in/janesmith' });",
    "const cardPub = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: cardBody }), env);",
    "if (cardPub.status !== 200) throw new Error('card publish returned ' + cardPub.status + ': ' + await cardPub.text());",
    "const card = await cardPub.json();",
    "if (!/^jane-smith-[0-9a-f]{6}$/.test(card.slug)) throw new Error('card slug mismatch: ' + card.slug);",
    "const cardPage = await worker.default.fetch(new Request('https://example.com/c/' + card.slug), env);",
    "if (cardPage.status !== 200) throw new Error('card page returned ' + cardPage.status);",
    "const cardHtml = await cardPage.text();",
    "if (!cardHtml.includes('Jane Smith')) throw new Error('card page did not render the name server-side');",
    "if (!cardHtml.includes('\"@type\":\"Person\"')) throw new Error('card page is missing Person JSON-LD');",
    "if (!cardHtml.includes('<link rel=\"canonical\"')) throw new Error('card page is missing a canonical link');",
    "if (cardHtml.includes('cus_TEST123')) throw new Error('card page leaks the Stripe customer id');",
    "const vcf = await worker.default.fetch(new Request('https://example.com/c/' + card.slug + '.vcf'), env);",
    "if (vcf.status !== 200) throw new Error('vcard returned ' + vcf.status);",
    "const vcfText = await vcf.text();",
    "if (!vcfText.includes('FN:Jane Smith') || !vcfText.trim().endsWith('END:VCARD')) throw new Error('vcard body malformed');",
    "if (!vcfText.includes('\\r\\n')) throw new Error('vcard must use CRLF line endings');",
    "const otherToken = await signJwt({ sub: 'cus_OTHER', exp: Math.floor(Date.now() / 1000) + 60 }, env.PRO_SIGNING_SECRET);",
    "const steal = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + otherToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'Mallory', slug: card.slug }) }), env);",
    "if (steal.status !== 403) throw new Error('another customer overwrote a card: ' + steal.status);",
    "const stealDelete = await worker.default.fetch(new Request('https://example.com/api/card/' + card.slug, { method: 'DELETE', headers: { Authorization: 'Bearer ' + otherToken } }), env);",
    "if (stealDelete.status !== 403) throw new Error('another customer deleted a card: ' + stealDelete.status);",
    "const cardNoAuth = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: cardBody }), env);",
    "if (cardNoAuth.status !== 401) throw new Error('unauthenticated card publish returned ' + cardNoAuth.status);",
    "const cardNoName = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'x' }) }), env);",
    "if (cardNoName.status !== 400) throw new Error('nameless card publish returned ' + cardNoName.status);",
    "const cardBadSlug = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'x', slug: '../../etc/passwd' }) }), env);",
    "if (cardBadSlug.status !== 400) throw new Error('path traversal slug returned ' + cardBadSlug.status);",
    "const evilCardRes = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'Evil', title: '\"><img src=x onerror=alert(1)>', website: 'javascript:alert(1)', photoUrl: 'javascript:alert(1)' }) }), env);",
    "const evilCard = await evilCardRes.json();",
    "const evilHtml = await (await worker.default.fetch(new Request('https://example.com/c/' + evilCard.slug), env)).text();",
    "if (/<img(?![^>]*class=\"avatar\")/i.test(evilHtml)) throw new Error('card page allowed an injected tag to open');",
    "if (evilHtml.includes('javascript:')) throw new Error('card page rendered a javascript: URL');",
    "const cardMissing = await worker.default.fetch(new Request('https://example.com/c/does-not-exist'), env);",
    "if (cardMissing.status !== 404) throw new Error('unknown card returned ' + cardMissing.status);",
    "const cardSitemap = await worker.default.fetch(new Request(cardSitemapUrl), env);",
    "if (cardSitemap.status !== 200) throw new Error('cards sitemap returned ' + cardSitemap.status);",
    "const sitemapXml = await cardSitemap.text();",
    "if (!sitemapXml.includes('https://example.com/c/' + card.slug)) throw new Error('cards sitemap omitted a published card');",
    "if (sitemapXml.includes(generatorSitemapEntry)) throw new Error('cards sitemap used the generator entry despite having an indexable card');",
    "if (/name=\"robots\"/.test(cardHtml) || cardPage.headers.get('X-Robots-Tag')) throw new Error('a full card page was marked noindex');",
    // Thin cards (no role, or no website/profile link) still render but stay out of search.
    "const thinPub = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ fullName: 'Thin Person', title: 'Engineer', email: 'thin@example.com' }) }), env);",
    "const thinCard = await thinPub.json();",
    "const thinPage = await worker.default.fetch(new Request('https://example.com/c/' + thinCard.slug), env);",
    "if (thinPage.status !== 200) throw new Error('thin card page returned ' + thinPage.status);",
    "if (!(await thinPage.text()).includes('<meta name=\"robots\" content=\"noindex, follow\">')) throw new Error('thin card page is missing the noindex meta tag');",
    "if (thinPage.headers.get('X-Robots-Tag') !== 'noindex, follow') throw new Error('thin card page is missing the noindex header');",
    "if (!/name=\"robots\"/.test(evilHtml)) throw new Error('a card with no role and no valid link was left indexable');",
    "const thinSitemapXml = await (await worker.default.fetch(new Request('https://example.com/sitemap-cards.xml'), env)).text();",
    "if (thinSitemapXml.includes('/c/' + thinCard.slug)) throw new Error('cards sitemap listed a thin card');",
    "if (!thinSitemapXml.includes('/c/' + card.slug)) throw new Error('cards sitemap dropped a full card');",
    "stored.set('cards/legacy-card-abc123.json', { body: JSON.stringify({ fullName: 'Legacy' }), httpMetadata: { contentType: 'application/json' } });",
    "if (!(await (await worker.default.fetch(new Request('https://example.com/sitemap-cards.xml'), env)).text()).includes('/c/legacy-card-abc123')) throw new Error('cards sitemap dropped a card published before the indexable flag');",
    "stored.delete('cards/legacy-card-abc123.json');",
    // Card and saved-signature writes are rate limited per buyer.
    "if (!limiterKeys.includes('card:cus_TEST123')) throw new Error('card publish skipped the per-buyer rate limit');",
    "if (!limiterKeys.includes('signature:cus_TEST123')) throw new Error('signature save skipped the per-buyer rate limit');",
    "const exhaustedCard = await worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: cardBody }), exhaustedLimiterEnv);",
    "if (exhaustedCard.status !== 429) throw new Error('exhausted limiter did not stop card publishing: ' + exhaustedCard.status);",
    "const exhaustedSig = await worker.default.fetch(new Request('https://example.com/api/signature', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: sigBody }), exhaustedLimiterEnv);",
    "if (exhaustedSig.status !== 429) throw new Error('exhausted limiter did not stop signature saves: ' + exhaustedSig.status);",
    // One purchase may hold only a bounded number of live card pages.
    "const capToken = await signJwt({ sub: 'cus_CAPTEST', exp: Math.floor(Date.now() / 1000) + 60 }, env.PRO_SIGNING_SECRET);",
    "const publishAs = (bearer, body) => worker.default.fetch(new Request('https://example.com/api/card', { method: 'POST', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env);",
    "const capSlugs = [];",
    "const cardCap = globalThis.SiteFacts.maxCardsPerBuyer;",
    "if (!Number.isInteger(cardCap) || cardCap < 1) throw new Error('site facts must define a positive card cap');",
    "for (let i = 0; i < cardCap; i++) {",
    "  const published = await publishAs(capToken, { fullName: 'Cap Test' });",
    "  if (published.status !== 200) throw new Error('card ' + (i + 1) + ' under the cap returned ' + published.status);",
    "  capSlugs.push((await published.json()).slug);",
    "}",
    "const overCap = await publishAs(capToken, { fullName: 'Cap Test' });",
    "if (overCap.status !== 409 || (await overCap.json()).code !== 'card_limit_reached') throw new Error('per-buyer card cap was not enforced');",
    "const replaceAtCap = await publishAs(capToken, { fullName: 'Cap Test Updated', slug: capSlugs[0] });",
    "if (replaceAtCap.status !== 200) throw new Error('replacing an owned card at the cap returned ' + replaceAtCap.status);",
    "const otherBuyerAtCap = await publishAs(otherToken, { fullName: 'Someone Else' });",
    "if (otherBuyerAtCap.status !== 200) throw new Error('one buyer reaching the cap blocked another: ' + otherBuyerAtCap.status);",
    "const freeSlot = await worker.default.fetch(new Request('https://example.com/api/card/' + capSlugs[1], { method: 'DELETE', headers: { Authorization: 'Bearer ' + capToken } }), env);",
    "if (freeSlot.status !== 200) throw new Error('unpublishing a capped card returned ' + freeSlot.status);",
    "const afterFree = await publishAs(capToken, { fullName: 'Cap Test' });",
    "const capOwnerKeys = () => [...stored.keys()].filter((key) => key.startsWith('card-owners/') && stored.has('cards/' + key.split('/').pop() + '.json') === false);",
    "const strandedSlug = capSlugs[2];",
    "stored.delete('cards/' + strandedSlug + '.json');",
    "const strandedDelete = await worker.default.fetch(new Request('https://example.com/api/card/' + strandedSlug, { method: 'DELETE', headers: { Authorization: 'Bearer ' + capToken } }), env);",
    "if (strandedDelete.status !== 404 || capOwnerKeys().some((key) => key.endsWith('/' + strandedSlug))) throw new Error('retrying a half-finished unpublish did not free the card slot');",
    "if (afterFree.status !== 200) throw new Error('unpublishing did not free a card slot: ' + afterFree.status);",
    "if ([...stored.keys()].some((key) => key.startsWith('card-owners/') && /cus_|ent_/.test(key))) throw new Error('card owner index key exposes a customer or entitlement id');",
    "const legacy = await worker.default.fetch(new Request('https://example.com/api/upload', { method: 'POST' }), env);",
    "if (legacy.status !== 410) throw new Error('legacy upload returned ' + legacy.status);",
    // The static binding is reachable only through the explicit public policy.
    "for (const pathname of ['/', '/blog/', '/about', '/contact', '/css/styles.css', '/js/app.js', '/assets/og-image.png', '/assets/logo-512.png', '/assets/blog/student-signature-anatomy.svg', '/datasets/compliance.json', '/robots.txt', '/js/brand-tool.js', '/email-signature-templates', '/email-signature-templates/classic', '/brand-extractor']) {",
    "  const publicAsset = await worker.default.fetch(new Request('https://example.com' + pathname), env);",
    "  if (publicAsset.status !== 200) throw new Error('public asset was blocked: ' + pathname);",
    "}",
    "const httpRedirect = await worker.default.fetch(new Request('http://example.com/generator?site=acme.com'), env);",
    "if (httpRedirect.status !== 301 || httpRedirect.headers.get('Location') !== 'https://example.com/generator?site=acme.com') throw new Error('http to https redirect failed: ' + httpRedirect.status);",
    "const localHttp = await worker.default.fetch(new Request('http://localhost/'), env);",
    "if (localHttp.status !== 200) throw new Error('localhost http should not redirect: ' + localHttp.status);",
    "const blogRedirect = await worker.default.fetch(new Request('https://example.com/blog'), env);",
    "if (blogRedirect.status !== 301 || blogRedirect.headers.get('Location') !== 'https://example.com/blog/') throw new Error('/blog redirect failed: ' + blogRedirect.status);",
    "for (const [slash, clean] of [['/generator/', '/generator'], ['/about/', '/about'], ['/seo/email-signature-generator-for-gmail/', '/seo/email-signature-generator-for-gmail']]) {",
    "  const slashRedirect = await worker.default.fetch(new Request('https://example.com' + slash), env);",
    "  if (slashRedirect.status !== 301 || slashRedirect.headers.get('Location') !== 'https://example.com' + clean) throw new Error('trailing slash redirect failed: ' + slash);",
    "}",
    "const cssResp = await worker.default.fetch(new Request('https://example.com/css/styles.css'), env);",
    "if (!(cssResp.headers.get('Cache-Control') || '').includes('max-age=86400')) throw new Error('unversioned static asset missing cache header');",
    "const cssVerResp = await worker.default.fetch(new Request('https://example.com/css/styles.css?v=1'), env);",
    "if (!(cssVerResp.headers.get('Cache-Control') || '').includes('immutable')) throw new Error('versioned static asset missing immutable cache header');",
    "for (const [legacy, clean] of [['/index.html', '/'], ['/generator.html', '/generator'], ['/blog/index.html', '/blog/'], ['/blog/email-signature-best-practices.html', '/blog/email-signature-best-practices'], ['/seo/email-signature-generator-for-gmail.html', '/seo/email-signature-generator-for-gmail']]) {",
    "  const legacyResponse = await worker.default.fetch(new Request('https://example.com' + legacy), env);",
    "  if (legacyResponse.status !== 301 || legacyResponse.headers.get('Location') !== 'https://example.com' + clean) throw new Error('legacy HTML redirect failed: ' + legacy);",
    "}",
    "for (const [legacy, clean] of [['/seo/email-signature-generator-for-google-workspace', '/seo/email-signature-generator-for-gmail'], ['/seo/email-signature-generator-for-google-workspace.html', '/seo/email-signature-generator-for-gmail'], ['/seo/email-signature-generator-for-microsoft-365', '/seo/email-signature-generator-for-outlook'], ['/seo/email-signature-generator-for-microsoft-365.html', '/seo/email-signature-generator-for-outlook'], ['/seo/email-signature-checker', '/health-check'], ['/seo/email-signature-checker.html', '/health-check']]) {",
    "  const replacement = await worker.default.fetch(new Request('https://example.com' + legacy), env);",
    "  if (replacement.status !== 301 || replacement.headers.get('Location') !== 'https://example.com' + clean) throw new Error('SEO replacement redirect failed: ' + legacy);",
    "}",
    "for (const pathname of ['/seo/email-signature-generator-for-yahoo-mail', '/seo/email-signature-generator-for-yahoo-mail.html', '/seo/email-signature-for-accountants', '/seo/email-signature-for-accountants.html']) {",
    "  const removed = await worker.default.fetch(new Request('https://example.com' + pathname), env);",
    "  if (removed.status !== 404) throw new Error('removed SEO route did not return 404: ' + pathname);",
    "}",
    "for (const pathname of ['/app', '/create', '/generate']) {",
    "  const redirect = await worker.default.fetch(new Request('https://example.com' + pathname), env);",
    "  if (redirect.status !== 301 || redirect.headers.get('Location') !== 'https://example.com/generator') throw new Error('public redirect failed: ' + pathname);",
    "}",
    // Exercise R2 list() cursor pagination (truncated: true) on /sitemap-cards.xml.
    "const pagedListBucket = { ...bucket, list: async ({ prefix, cursor, include = [] }) => {",
    "  const all = [...stored.keys()].filter((k) => k.startsWith(prefix));",
    "  const start = cursor ? parseInt(cursor, 10) : 0;",
    "  const page = all.slice(start, start + 1);",
    "  const next = start + page.length;",
    "  return { objects: page.map((key) => (include.includes('customMetadata') ? { key, customMetadata: stored.get(key).customMetadata } : { key })), truncated: next < all.length, cursor: String(next) };",
    "} };",
    "const pagedSitemap = await worker.default.fetch(new Request('https://example.com/sitemap-cards.xml'), { ...env, UPLOADS: pagedListBucket });",
    "if (pagedSitemap.status !== 200 || !(await pagedSitemap.text()).includes('/c/' + card.slug)) throw new Error('paginated cards sitemap missed a card across cursor pages');",
    "for (const [clean, html] of [['/generator', '/generator.html'], ['/blog/email-signature-best-practices', '/blog/email-signature-best-practices.html'], ['/seo/email-signature-generator-for-gmail', '/seo/email-signature-generator-for-gmail.html']]) {",
    "  const before = assetRequests.length;",
    "  const cleanAsset = await worker.default.fetch(new Request('https://example.com' + clean), env);",
    "  if (cleanAsset.status !== 200 || assetRequests[before] !== clean || assetRequests[before + 1] !== html) throw new Error('clean route failed: ' + clean);",
    "}",
    "const missingRoute = await worker.default.fetch(new Request('https://example.com/does-not-exist'), env);",
    "if (missingRoute.status !== 404) throw new Error('missing clean route returned ' + missingRoute.status);",
    "if (!(missingRoute.headers.get('Content-Type') || '').includes('text/html') || !(await missingRoute.text()).includes('Page not found')) throw new Error('missing route did not render the 404 page');",
    "const missingGuide = await worker.default.fetch(new Request('https://example.com/blog/does-not-exist'), env);",
    "if (missingGuide.status !== 404 || !(await missingGuide.text()).includes('Page not found')) throw new Error('missing public-pattern page did not render the 404 page');",
    "const missingAsset = await worker.default.fetch(new Request('https://example.com/missing.js'), env);",
    "if (missingAsset.status !== 404) throw new Error('missing asset returned ' + missingAsset.status);",
    "const blockedPaths = ['/AGENTS.md', '/.gitignore', '/package.json', '/package-lock.json', '/_worker.js', '/wrangler.toml', '/_headers', '/_redirects', '/NEXT_STEPS.md', '/test.html', '/generate-pages.js', '/update-sitemap.js', '/automation/send-email.js', '/scripts/validate-site.js', '/templates/private.html', '/datasets/industries.json', '/datasets/competitors.json', '/assets/icon-masks/linkedin.bin', '/js/png-encoder.js', '/js/icon-masks.js', '/js/brand-extract.js', '/js/oauth.js', '/.git/config', '/.claude/launch.json', '/.agent/artifacts/review/manifest.json', '/.wrangler/state.json'];",
    "for (const pathname of blockedPaths) {",
    "  const before = assetRequests.length;",
    "  const blocked = await worker.default.fetch(new Request('https://example.com' + pathname), env);",
    "  if (blocked.status !== 404) throw new Error('private asset returned ' + blocked.status + ': ' + pathname);",
    "  if (assetRequests.length !== before) throw new Error('private asset reached static binding: ' + pathname);",
    "}",
    "const noAssets = await worker.default.fetch(new Request('https://example.com/does-not-exist'), { PRO_SIGNING_SECRET: 'test-secret', UPLOADS: bucket });",
    "if (noAssets.status !== 404) throw new Error('missing asset binding returned ' + noAssets.status);",
    "const googleVerify = await worker.default.fetch(new Request('https://example.com/googlee8f6af86faea90b4.html'), {});",
    "if (googleVerify.status !== 200) throw new Error('google verification returned ' + googleVerify.status);",
    "if ((await googleVerify.text()).trim() !== 'google-site-verification: googlee8f6af86faea90b4.html') throw new Error('google verification body mismatch');",
    // The legacy /photos/ route shares the bucket with entitlements, checkout
    // sessions and cards. Reading any of those leaks Stripe ids and lets anyone
    // mint a Pro token, so only legacy `<uuid>.<ext>` photo keys may be served.
    "const legacyPhotoKey = '0f8fad5b-d9cb-469f-a165-70867728950e.jpg';",
    "stored.set(legacyPhotoKey, { body: 'jpeg-bytes', httpMetadata: { contentType: 'text/html' } });",
    "stored.set('cards/jane.json', { body: JSON.stringify({ owner: 'ent_SECRET' }), httpMetadata: { contentType: 'application/json' } });",
    "stored.set('signatures/abc.json', { body: '{}', httpMetadata: { contentType: 'application/json' } });",
    "const legacyPhoto = await worker.default.fetch(new Request('https://example.com/photos/' + legacyPhotoKey), env);",
    "if (legacyPhoto.status !== 200 || legacyPhoto.headers.get('Content-Type') !== 'image/jpeg' || legacyPhoto.headers.get('X-Content-Type-Options') !== 'nosniff') throw new Error('legacy photo was not served as an image: ' + legacyPhoto.status);",
    "const privateKeys = [...stored.keys()].filter((key) => key !== legacyPhotoKey);",
    "if (!privateKeys.some((key) => key.startsWith('entitlements/active/')) || !privateKeys.some((key) => key.startsWith('entitlements/checkout-sessions/'))) throw new Error('legacy photo test needs stored entitlement and checkout records: ' + privateKeys.join(','));",
    "for (const key of [...privateKeys, '../cards/jane.json', 'cards%2Fjane.json', legacyPhotoKey.toUpperCase(), legacyPhotoKey + '.json', legacyPhotoKey.replace('.jpg', '.html')]) {",
    "  const leaked = await worker.default.fetch(new Request('https://example.com/photos/' + key), env);",
    "  if (leaked.status !== 404) throw new Error('legacy photo route served a private object: ' + key);",
    "}",
  ].join('\n');

  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    fail(`Worker behavior check failed:\n${String(err.stderr || err.message)}`);
  }
}

function read(file) {
  return fs.readFileSync(fromRoot(file), 'utf8');
}

function assert(condition, message) {
  if (!condition) fail(message);
}

checkSyntax('js/site-facts.js');
checkSyntax('js/generator-core.js');
checkSyntax('js/templates.js');
checkSyntax('js/gif-encoder.js');
checkSyntax('js/photo-animator.js');
checkSyntax('js/sweep-animator.js');
checkSyntax('js/motion.js');
checkSyntax('js/app.js');
checkSyntax('js/home.js');
checkSyntax('js/health-check.js');
checkSyntax('js/brand-tool.js');
checkSyntax('js/bulk.js');
checkSyntax('js/bulk-core.js');
checkSyntax('js/bulk-spreadsheet-worker.js');
checkSyntax('js/connect-agent.js');
checkSyntax('js/oauth-authorize.js');
checkSyntax('generate-pages.js');
checkSyntax('update-sitemap.js');
checkSyntax('scripts/checkout-funnel.js');
checkSyntax('scripts/export-search-console.js');
checkSyntax('scripts/monitor-site.js');
checkSyntax('scripts/build-demo-animations.js');
checkSyntax('automation/send-email.js');
checkSyntax('_worker.js', 'module');

const facts = require('../js/site-facts');
global.SiteFacts = facts;
const core = require('../js/generator-core');
const { TEMPLATES } = require('../js/templates');
const landingHtml = fs.readFileSync(fromRoot('index.html'), 'utf8');
const examplesHtml = fs.readFileSync(fromRoot('email-signature-examples.html'), 'utf8');
const llmsText = fs.readFileSync(fromRoot('llms.txt'), 'utf8');

const templates = Object.entries(TEMPLATES);
assert(templates.length === facts.templateCount, `Expected ${facts.templateCount} templates, found ${templates.length}`);

// llms.txt is what AI answer engines read first, so every page in the sitemap
// must be listed there, and nothing removed from the sitemap may linger.
{
  const sitemapLocs = [...fs.readFileSync(fromRoot('sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
  const llmsLinks = new Set([...llmsText.matchAll(/\]\((https:\/\/[^)\s]+)\)/g)].map(m => m[1]));
  for (const loc of sitemapLocs) assert(llmsLinks.has(loc), `llms.txt must link sitemap page ${loc}`);
  for (const link of llmsLinks) assert(sitemapLocs.includes(link), `llms.txt links ${link}, which is not in sitemap.xml`);
}

// Setup guides must name the export button the generator actually shows.
{
  const generatorHtml = fs.readFileSync(fromRoot('generator.html'), 'utf8');
  assert(generatorHtml.includes('<span class="btn-label">Copy HTML</span>'), 'generator export button label changed; update the setup guides');
  for (const file of fs.readdirSync(fromRoot('seo')).filter(f => f.endsWith('.html'))) {
    assert(!/Copy for Gmail/i.test(fs.readFileSync(fromRoot(`seo/${file}`), 'utf8')), `seo/${file} names a "Copy for Gmail" button the generator does not have`);
  }
}

// Hand-written pages quote the template count too; keep them on the canonical fact.
for (const file of ['index.html', 'generator.html', ...fs.readdirSync(fromRoot('blog')).filter(f => f.endsWith('.html')).map(f => `blog/${f}`)]) {
  for (const match of fs.readFileSync(fromRoot(file), 'utf8').matchAll(/\b(\d+) (?:professional |signature )?templates\b/g)) {
    assert(Number(match[1]) === facts.templateCount, `${file} says "${match[0]}" but site-facts has ${facts.templateCount} templates`);
  }
}

// Example starter links must open a template that exists.
{
  const starterLinks = [...read('email-signature-examples.html').matchAll(/href="\/generator\?template=([a-z]+)/g)];
  assert(starterLinks.length >= 52, `email-signature-examples.html should link every example to a starter template, found ${starterLinks.length}`);
  for (const [, id] of starterLinks) assert(TEMPLATES[id], `email-signature-examples.html links to unknown template ${id}`);
}

// The homepage OfferCatalog and every "N email-safe fonts" claim follow the
// canonical template count and the generator's font list.
{
  const catalog = fs.readFileSync(fromRoot('index.html'), 'utf8').match(/"numberOfItems":\s*(\d+)/);
  assert(catalog && Number(catalog[1]) === facts.templateCount, `index.html OfferCatalog numberOfItems must be ${facts.templateCount}`);
  // llms.txt also quotes per-category counts, so only its overall claims are checked here.
  for (const match of fs.readFileSync(fromRoot('llms.txt'), 'utf8').matchAll(/\b(\d+) (?:professional |signature )templates\b|\ball (\d+) templates\b/g)) {
    const n = Number(match[1] || match[2]);
    assert(n === facts.templateCount, `llms.txt says "${match[0]}" but site-facts has ${facts.templateCount} templates`);
  }
  const fontFiles = ['index.html', 'generator.html', 'llms.txt', ...fs.readdirSync(fromRoot('seo')).filter(f => f.endsWith('.html')).map(f => `seo/${f}`)];
  for (const file of fontFiles) {
    for (const match of fs.readFileSync(fromRoot(file), 'utf8').matchAll(/\b(\d+) email-safe fonts\b/gi)) {
      assert(Number(match[1]) === core.fontFamilies.length, `${file} says "${match[0]}" but the generator offers ${core.fontFamilies.length} fonts`);
    }
  }
}

const llmsCategoryLabels = {
  professional: 'Professional', creative: 'Creative', minimal: 'Minimal',
  social: 'Social-First', sales: 'Sales / CTA', industry: 'Industry',
};
const templateCategoryCounts = templates.reduce((counts, [, template]) => {
  counts[template.category] = (counts[template.category] || 0) + 1;
  return counts;
}, {});
for (const [category, label] of Object.entries(llmsCategoryLabels)) {
  assert(llmsText.includes(`**${label}**`) && llmsText.includes(`(${templateCategoryCounts[category]} templates)`),
    `llms.txt must report the live ${label} template count`);
}
// Single paid plan: every template is available in the builder, and nothing in
// site-facts should reintroduce a free/paid template split.
assert(facts.freeTemplateCount === undefined, 'freeTemplateCount must not come back — there is one plan');
assert(facts.freeBrandingText === undefined, 'freeBrandingText must not come back — signatures carry no branding');
assert(facts.proPrice.amount === 9, 'Canonical Pro price must remain 9');
assert(facts.proPrice.currency === 'USD', 'Canonical Pro price currency must be USD');
assert(facts.proPrice.displayWithCurrency === 'US$9', 'Canonical Pro price label must identify US dollars');
assert(!facts.paymentLink.includes('/test_'), 'Non-browser validation must resolve the live payment link');
const homeJs = fs.readFileSync(fromRoot('js/home.js'), 'utf8');
assert(/<script src="js\/site-facts\.js"(?: defer)?><\/script>/.test(landingHtml), 'Landing page must load canonical site facts');
assert(landingHtml.includes('<script src="js/home.js" defer></script>'), 'Landing page must load js/home.js');
assert(homeJs.includes("checkoutButton.href = window.SiteFacts.paymentLink"), 'Landing checkout must use the environment-aware canonical payment link');
assert(!landingHtml.includes('buy.stripe.com'), 'Landing HTML must not hardcode an environment-specific payment link');
assert(landingHtml.includes('"priceCurrency": "USD"'), 'Landing structured data must use the canonical USD currency');
assert(!landingHtml.includes('$9 AUD'), 'Landing copy must not retain the retired AUD price');
const landingTitle = landingHtml.match(/<title>([^<]+)<\/title>/)?.[1] || '';
const landingDescription = landingHtml.match(/<meta name="description" content="([^"]+)">/)?.[1] || '';
assert(landingTitle.length > 0 && landingTitle.length <= 60,
  `Landing title must stay within 60 characters, found ${landingTitle.length}`);
assert(landingDescription.length > 0 && landingDescription.length <= 160,
  `Landing description must stay within 160 characters, found ${landingDescription.length}`);
// The WiseStamp yearly figure on the homepage, paywall and llms.txt must match the competitor dataset.
{
  const wisestamp = JSON.parse(read('datasets/competitors.json')).find((entry) => entry.slug === 'wisestamp-alternative');
  assert(Number.isInteger(wisestamp?.entryPlanAnnualUsd), 'competitors.json wisestamp-alternative needs entryPlanAnnualUsd');
  for (const file of ['index.html', 'generator.html', 'llms.txt']) {
    const text = read(file);
    assert(text.includes(`$${wisestamp.entryPlanAnnualUsd}`), `${file} must quote WiseStamp's US$${wisestamp.entryPlanAnnualUsd} a year from competitors.json`);
    for (const [, amount] of text.matchAll(/\$(\d{2,4})(?:\/year| a year)/g)) {
      assert(Number(amount) === wisestamp.entryPlanAnnualUsd, `${file} quotes $${amount} a year, but competitors.json says ${wisestamp.entryPlanAnnualUsd}`);
    }
  }
}
// Every "<tool> alternative" page is built to one spec (COMPARISON_SPEC in
// generate-pages.js): comparison table, verdict, when each fits, how to switch,
// links to the other comparisons, six FAQs and at least eight in-body links.
{
  const competitors = JSON.parse(read('datasets/competitors.json'));
  const slugs = new Set(competitors.map((entry) => entry.slug));
  const onDisk = fs.readdirSync(fromRoot('seo')).filter((f) => f.endsWith('-alternative.html')).map((f) => f.replace(/\.html$/, ''));
  for (const slug of onDisk) assert(slugs.has(slug), `seo/${slug}.html has no entry in competitors.json`);
  const hub = read('seo/best-email-signature-generators.html');
  const sitemap = read('sitemap.xml');
  for (const entry of competitors) {
    const file = `seo/${entry.slug}.html`;
    assert(fs.existsSync(fromRoot(file)), `${file} is missing; run npm run generate`);
    if (!fs.existsSync(fromRoot(file))) continue;
    const html = read(file);
    const main = html.match(/<main[\s\S]*<\/main>/)?.[0] || '';
    assert((html.match(/<h1[\s>]/g) || []).length === 1, `${file} must have exactly one <h1>`);
    assert(!/\{\{\w+\}\}/.test(html), `${file} contains an unfilled {{placeholder}}`);
    assert((html.match(/"@type": "Question"/g) || []).length === 6, `${file} must carry exactly 6 FAQ questions`);
    assert((main.match(/<details class="instructions">/g) || []).length === 6, `${file} must show exactly 6 FAQs`);
    for (const heading of ['the verdict', 'is the better choice', 'When this generator is the better choice', 'How to switch from', 'Other email signature tools compared']) {
      assert(main.includes(heading), `${file} is missing the "${heading}" section`);
    }
    assert(/<table class="comparison-table">/.test(main), `${file} is missing its comparison table`);
    assert(/details checked on <time datetime="\d{4}-\d{2}-\d{2}">/.test(main), `${file} must date its competitor facts`);
    const internal = new Set([...main.matchAll(/href="(\/[^"#]*)/g)].map((m) => m[1]));
    assert(internal.size >= 8, `${file} has ${internal.size} distinct internal links in <main>; the spec needs at least 8`);
    for (const other of competitors) {
      if (other.slug !== entry.slug) assert(main.includes(`href="/seo/${other.slug}"`), `${file} must link to /seo/${other.slug}`);
    }
    assert(hub.includes(`href="/seo/${entry.slug}"`), `seo/best-email-signature-generators.html must link to /seo/${entry.slug}`);
    assert(sitemap.includes(`/seo/${entry.slug}</loc>`), `sitemap.xml is missing /seo/${entry.slug}`);
  }
}
// The landing title and description quote the price; a price change must update them.
for (const [label, text] of [['title', landingTitle], ['description', landingDescription]]) {
  for (const price of text.match(/US\$\d+(?:\.\d+)?/g) || []) {
    assert(price === facts.proPrice.displayWithCurrency, `Landing ${label} quotes ${price}, but the canonical price is ${facts.proPrice.displayWithCurrency}`);
  }
}
{
  const examplesTitle = examplesHtml.match(/<title>([^<]+)<\/title>/)?.[1] || '';
  assert(/Email Signature Examples/.test(examplesTitle) && !/templates/i.test(examplesTitle),
    'Examples page must target examples without mislabelling them as product templates');
}
assert(!examplesHtml.includes('52 Professional Templates'),
  `Examples page must not conflate 52 examples with the canonical ${facts.templateCount} product templates`);
for (const officialSource of ['support.google.com/mail/answer/8395', 'support.microsoft.com/', 'support.apple.com/guide/mail/mail11943/mac']) {
  assert(examplesHtml.includes(officialSource), `Examples page must retain official source: ${officialSource}`);
}
{
  // The structured-data date must match the visible "Updated" line, so the two
  // are refreshed together when the page content genuinely changes.
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const isoDate = examplesHtml.match(/"dateModified": "(\d{4})-(\d{2})-(\d{2})"/);
  const visible = isoDate && `Updated ${Number(isoDate[3])} ${months[Number(isoDate[2]) - 1]} ${isoDate[1]}`;
  assert(visible && examplesHtml.includes(visible),
    'Examples structured data must expose the genuine content refresh date');
}

// Animated photo pipeline: the GIF must be structurally valid, animate, and keep
// frame 0 as the resting image (classic Outlook renders only that frame).
{
  const GifEncoder = require('../js/gif-encoder');
  const PhotoAnimator = require('../js/photo-animator');

  const size = 64;
  const photo = new Uint8ClampedArray(size * size * 4);
  const second = new Uint8ClampedArray(size * size * 4);
  // Stands in for the initials tile the browser draws with a real font.
  const monogram = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      photo[i] = 40 + x * 2; photo[i + 1] = 90; photo[i + 2] = 200 - y; photo[i + 3] = 255;
      second[i] = 200 - x; second[i + 1] = 30 + y; second[i + 2] = 80; second[i + 3] = 255;
      monogram[i] = 8; monogram[i + 1] = 145; monogram[i + 2] = 178; monogram[i + 3] = 255;
    }
  }

  for (const [id, spec] of Object.entries(PhotoAnimator.EFFECTS)) {
    const built = PhotoAnimator.buildFrames({
      photo, size, effect: id, shape: 'circle',
      background: '#ffffff', accentColor: '#0891B2',
      secondPhoto: spec.needsSecondPhoto ? second : null,
      monogram: spec.needsMonogram ? monogram : null,
    });

    assert(built.frames.length === spec.frames, `${id} produced ${built.frames.length} frames, expected ${spec.frames}`);

    // Frame 0 must be the untouched photo inside the shape, so the Outlook still is
    // a clean headshot rather than a mid-animation state.
    const centre = ((size / 2) * size + size / 2) * 4;
    assert(
      Math.abs(built.frames[0][centre] - photo[centre]) <= 1,
      `${id} frame 0 must rest on the source photo at the centre`
    );

    // Corners sit outside the circle and must be the baked background, not stray pixels.
    assert(built.frames[0][0] === 255 && built.frames[0][1] === 255 && built.frames[0][2] === 255,
      `${id} must composite the circular mask onto the background colour`);

    // Something has to actually move.
    let moved = 0;
    const last = built.frames[built.frames.length - 1];
    for (const frame of built.frames) {
      for (let p = 0; p < frame.length; p += 4) {
        if (frame[p] !== built.frames[0][p]) { moved++; break; }
      }
    }
    assert(moved > 0, `${id} produced no motion`);
    assert(last.length === photo.length, `${id} final frame is the wrong size`);

    const bytes = GifEncoder.encode({
      width: size, height: size, frames: built.frames,
      delay: built.delay, loop: false, dither: false,
    });

    // Any effect declared loopable must return to its opening frame, or repeating
    // it would jump. The crossfade is correctly declared non-looping.
    if (spec.loops) {
      const opening = built.frames[0];
      const closing = built.frames[built.frames.length - 1];
      for (let p = 0; p < opening.length; p += 4) {
        assert(Math.abs(opening[p] - closing[p]) <= 1,
          `${id} is declared loopable but does not return to its opening frame`);
      }
    }

    assert(Buffer.from(bytes.subarray(0, 6)).toString('latin1') === 'GIF89a', `${id} missing GIF89a header`);
    assert(bytes[bytes.length - 1] === 0x3B, `${id} missing GIF trailer`);
    // One image descriptor (0x2C) per frame.
    let descriptors = 0;
    for (let i = 0; i < bytes.length - 1; i++) if (bytes[i] === 0x2C) descriptors++;
    assert(descriptors >= spec.frames, `${id} encoded ${descriptors} image descriptors for ${spec.frames} frames`);
    // Looping must stay off: the Netscape block is what makes a GIF repeat forever.
    assert(!Buffer.from(bytes).includes(Buffer.from('NETSCAPE2.0')), `${id} must not loop by default`);
  }

  // The breathing loop: one pass, then a long hold on the resting frame, repeating.
  // The hold must be near-free, or the whole approach is not worth having.
  {
    const size = 64;
    const spec = PhotoAnimator.EFFECTS.ring;
    const built = PhotoAnimator.buildFrames({
      photo, size, effect: 'ring', shape: 'circle',
      background: '#ffffff', accentColor: '#0891B2',
    });

    const once = GifEncoder.encode({
      width: size, height: size, frames: built.frames,
      delay: built.delay, loop: false, dither: false,
    });
    const breathing = GifEncoder.encode({
      width: size, height: size,
      frames: built.frames.concat([built.frames[0]]),
      delay: built.frames.map(() => built.delay).concat([500]),
      loop: true, dither: false,
    });

    const netscape = Buffer.from('NETSCAPE2.0');
    assert(!Buffer.from(once).includes(netscape), 'play-once GIF must omit the looping block');
    assert(Buffer.from(breathing).includes(netscape), 'breathing GIF must carry the looping block');
    assert(breathing.length < once.length * 1.05,
      `held frame is not free: ${once.length} -> ${breathing.length} bytes`);
    assert(spec.loops === true, 'ring must be declared loopable');
    assert(PhotoAnimator.EFFECTS.crossfade.loops === false,
      'crossfade must stay play-once: it ends on the second photo');
  }

  // The app must route every encode through the shared loop policy rather than
  // calling the encoder directly, so the two effects cannot drift apart.
  {
    const appSource = read('js/app.js');
    assert(appSource.includes('function encodeSignatureGif'), 'app must define the shared loop policy');
    assert(!/GifEncoder\.encode\(/.test(appSource.replace(/function encodeSignatureGif[\s\S]*?\n  }\n/, '')),
      'animation encoding must go through encodeSignatureGif, not GifEncoder.encode directly');
    assert(/ANIMATION_HOLD_CS = 500/.test(appSource), 'breathing hold should be 5 seconds');
  }

  // Frame differencing must actually shrink a static sequence.
  const still = [];
  for (let i = 0; i < 8; i++) still.push(photo.slice());
  const optimised = GifEncoder.encode({ width: size, height: size, frames: still, dither: false, optimise: true });
  const unoptimised = GifEncoder.encode({ width: size, height: size, frames: still, dither: false, optimise: false });
  assert(optimised.length * 2 < unoptimised.length,
    `Frame differencing ineffective: ${optimised.length} vs ${unoptimised.length} bytes`);
}

// Animated CTA button: frame 0 must be the resting button, motion must exist, and
// the templates must degrade to a text anchor when no CTA image is hosted.
{
  const GifEncoder = require('../js/gif-encoder');
  const SweepAnimator = require('../js/sweep-animator');

  const w = 160;
  const h = 40;
  const button = new Uint8ClampedArray(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    button[i] = 8; button[i + 1] = 145; button[i + 2] = 178; button[i + 3] = 255;
  }

  const built = SweepAnimator.buildFrames({ artwork: button, width: w, height: h });
  assert(built.frames.length === SweepAnimator.DEFAULTS.frames, 'CTA frame count mismatch');

  // Frame 0 and the final frame are the untouched button — the sheen enters and
  // leaves the canvas, so Outlook's first-frame still is a normal button.
  const first = built.frames[0];
  const last = built.frames[built.frames.length - 1];
  for (let i = 0; i < button.length; i += 4) {
    assert(Math.abs(first[i] - button[i]) <= 1, 'CTA frame 0 must equal the resting button');
    assert(Math.abs(last[i] - button[i]) <= 1, 'CTA final frame must return to rest');
  }

  // A middle frame must actually be brighter somewhere.
  const mid = built.frames[Math.floor(built.frames.length / 2)];
  let brighter = 0;
  for (let i = 0; i < mid.length; i += 4) if (mid[i] > button[i] + 2) brighter++;
  assert(brighter > 0, 'CTA sheen produced no visible highlight');

  const bytes = GifEncoder.encode({
    width: w, height: h, frames: built.frames,
    delay: built.delay, loop: false, dither: false,
  });
  assert(Buffer.from(bytes.subarray(0, 6)).toString('latin1') === 'GIF89a', 'CTA gif missing header');
  assert(!Buffer.from(bytes).includes(Buffer.from('NETSCAPE2.0')), 'CTA gif must not loop');
  // Flat button art should stay small; a blown-up figure means differencing broke.
  assert(bytes.length < 60_000, `CTA gif unexpectedly large: ${bytes.length} bytes`);

  // Template integration: image button when hosted, text anchor otherwise.
  // Local sample rather than the shared one below, so this block stays self-contained.
  const ctaSample = { fullName: 'Jane Smith', title: 'Marketing Manager', email: 'jane@acme.com' };
  const ctaStyle = { ...core.previewStyle, ctaText: 'Book a Meeting', ctaUrl: 'https://example.com' };
  const plain = core.buildSignatureHtml({
    template: TEMPLATES.ctabox, data: ctaSample, style: ctaStyle, compliance: null,
  });
  assert(plain.includes('Book a Meeting') && !plain.includes('cta.gif'),
    'CTA must render as a text anchor when no animated image is hosted');

  const animated = core.buildSignatureHtml({
    template: TEMPLATES.ctabox,
    data: { ...ctaSample, ctaImageUrl: 'https://emailsignaturegenerator.ai/u/abcdef0123456789/cta.gif', ctaImageWidth: 160, ctaImageHeight: 40 },
    style: ctaStyle,
    compliance: null,
  });
  assert(animated.includes('cta.gif'), 'CTA must use the hosted animated image when present');
  assert(/alt="Book a Meeting"/.test(animated),
    'Animated CTA needs the label as alt text for clients that block images');
  assert(animated.includes('href="https://example.com"'), 'Animated CTA must stay inside its link');
}

// Animated divider: swaps the border rule for a hosted image, and degrades to the
// plain border when none is hosted.
{
  const dividerStyle = { ...core.previewStyle, dividerStyle: 'line' };
  const sample = { fullName: 'Jane Smith', title: 'Marketing Manager', email: 'jane@acme.com' };

  const plain = core.buildSignatureHtml({
    template: TEMPLATES.classic, data: sample, style: dividerStyle, compliance: null,
  });
  assert(plain.includes('border-top: 2px solid'), 'divider must fall back to a CSS border');
  assert(!plain.includes('divider.gif'), 'divider must not reference an image when none is hosted');

  const animated = core.buildSignatureHtml({
    template: TEMPLATES.classic,
    data: { ...sample, dividerImageUrl: 'https://emailsignaturegenerator.ai/u/abcdef0123456789/divider.gif', dividerImageHeight: 6 },
    style: dividerStyle,
    compliance: null,
  });
  assert(animated.includes('divider.gif'), 'divider must use the hosted image when present');
  // Full-width so it fills the cell exactly as the border does.
  assert(/width="100%"[^>]*height="6"|height="6"[^>]*width="100%"/.test(animated),
    'animated divider must be full width with an explicit height');
  assert(/alt=""/.test(animated), 'decorative divider must have empty alt text');

  // `none` means no rule at all, animated or otherwise.
  const hidden = core.buildSignatureHtml({
    template: TEMPLATES.classic,
    data: { ...sample, dividerImageUrl: 'https://example.com/u/x/divider.gif', dividerImageHeight: 6 },
    style: { ...core.previewStyle, dividerStyle: 'none' },
    compliance: null,
  });
  assert(!hidden.includes('divider.gif'), 'divider style "none" must suppress the animated rule too');
}

// Saved signatures must bring their animation back. The hosted image URLs ride
// along in `data`, but they live in module state rather than form inputs, so the
// generic "set every input by id" restore skips them and the signature silently
// reopens without the animation it was saved with.
{
  const appSource = read('js/app.js');
  assert(appSource.includes('function restoreAnimationState'),
    'restoring a saved signature must restore its animation state');
  assert(/restoreAnimationState\(state\)/.test(appSource),
    'applySignatureState must call restoreAnimationState');
  for (const field of ['ctaImageUrl', 'dividerImageUrl']) {
    assert(new RegExp(`data\\.${field}`).test(appSource),
      `restore must read ${field} back out of the saved payload`);
  }
  // These are what getFormData writes into the saved payload; if a field is
  // renamed on one side only, restore silently stops working.
  for (const field of ['ctaImageUrl', 'ctaImageWidth', 'ctaImageHeight', 'dividerImageUrl', 'dividerImageHeight']) {
    assert(appSource.includes(`${field}:`), `getFormData must still emit ${field}`);
  }
}

// One animation per signature: enabling any effect must clear the others.
{
  const appSource = read('js/app.js');
  assert(appSource.includes('function claimAnimationSlot'), 'app must enforce one animation per signature');
  for (const slot of ['photo', 'cta', 'divider']) {
    assert(appSource.includes(`claimAnimationSlot('${slot}')`), `${slot} animation must claim the single slot`);
  }
}

// No template may emit an inline `data:` image. Gmail and Outlook strip them, so
// anything that reaches a signature this way is invisible to the recipient — which
// is exactly how the social icons shipped broken.
{
  const iconStyles = iconStylesOffered();
  const rich = {
    fullName: 'Jane Smith', title: 'Marketing Manager', company: 'Acme Corp',
    phone: '+61 400 000 000', email: 'jane@acme.com',
    website: 'https://acme.com', linkedin: 'https://linkedin.com/in/jane',
    instagram: 'https://instagram.com/jane', facebook: 'https://facebook.com/jane',
    google: 'https://google.com/jane',
    photoUrl: 'https://emailsignaturegenerator.ai/u/abcdef0123456789/photo.jpg',
  };

  for (const [id, template] of templates) {
    for (const iconStyle of iconStyles) {
      const html = core.buildSignatureHtml({
        template, data: rich,
        style: core.createStyle({ iconStyle, ctaText: 'Book a Meeting', ctaUrl: 'https://example.com' }),
        compliance: null,
      });
      assert(!/src="data:/i.test(html),
        `${id} (${iconStyle}) emits an inline data: image, which Gmail and Outlook strip`);
      assert(!/src="[^"]*\.svg"/i.test(html),
        `${id} (${iconStyle}) references an SVG, which Outlook cannot render`);
      assert(!/<table(?![^>]*\brole="presentation")[\s>]/i.test(html),
        `${id} (${iconStyle}) has a layout table without role="presentation"`);
    }
  }

  // Icons must be absolute URLs on the live origin, or they break outside the site.
  const withIcons = core.buildSignatureHtml({
    template: TEMPLATES.classic, data: rich,
    style: core.createStyle({ iconStyle: 'mono' }), compliance: null,
  });
  const iconUrls = (withIcons.match(/https:\/\/[^"]*\/i\/[a-z]+-[0-9a-f]{6}\.png/g) || []);
  assert(iconUrls.length >= 4, `expected hosted icon URLs, found ${iconUrls.length}`);
  assert(iconUrls.every((u) => u.startsWith(facts.origin)), 'icon URLs must point at the live origin');

  // The colour style must actually track the customer's brand colour.
  const tinted = core.buildSignatureHtml({
    template: TEMPLATES.classic, data: rich,
    style: core.createStyle({ iconStyle: 'color', primaryColor: '#EA580C' }), compliance: null,
  });
  assert(tinted.includes('-ea580c.png'), 'colour icon style must tint with the primary colour');

  // Every icon style on offer must change the signature. 'rounded' and 'square'
  // shipped for a while producing output byte-identical to 'mono', so the picker
  // had two options that silently did nothing.
  assert(iconStyles.length > 0, 'generator.html must offer at least one icon style');
  const renderedByStyle = new Map();
  for (const iconStyle of iconStyles) {
    const html = core.buildSignatureHtml({
      template: TEMPLATES.classic, data: rich,
      style: core.createStyle({ iconStyle, primaryColor: '#EA580C' }), compliance: null,
    });
    const twin = renderedByStyle.get(html);
    assert(!twin, `icon styles "${twin}" and "${iconStyle}" produce identical output; remove one`);
    renderedByStyle.set(html, iconStyle);
  }
}

// Preview-only images must never survive into an exported signature.
{
  const dataUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  const hosted = 'https://emailsignaturegenerator.ai/u/abcdef0123456789/photo.jpg';
  assert(
    core.previewOnlyImageSlots({ photoUrl: dataUri, logoUrl: dataUri }).join(',') === 'photo,logo',
    'previewOnlyImageSlots must flag both inline image slots'
  );
  assert(
    core.previewOnlyImageSlots({ photoUrl: hosted, logoUrl: '' }).length === 0,
    'previewOnlyImageSlots must not flag hosted URLs'
  );
  const cleaned = core.withoutPreviewOnlyImages({ photoUrl: dataUri, logoUrl: hosted, fullName: 'Jane' });
  assert(cleaned.photoUrl === '', 'withoutPreviewOnlyImages must strip inline photos');
  assert(cleaned.logoUrl === hosted, 'withoutPreviewOnlyImages must keep hosted logos');
  assert(cleaned.fullName === 'Jane', 'withoutPreviewOnlyImages must preserve non-image fields');

  const exported = core.buildSignatureHtml({
    template: TEMPLATES.classic,
    data: cleaned,
    style: core.previewStyle,
    isPro: true,
    compliance: null,
  });
  assert(!exported.includes('data:image'), 'Exported signature must contain no inline data: images');
}

const sampleData = {
  fullName: 'Jane Smith',
  title: 'Marketing Manager',
  company: 'Acme Corp',
  phone: '0400 000 000',
  email: 'jane@example.com',
  website: 'https://example.com',
  linkedin: 'https://linkedin.com/in/jane',
};

for (const [id, template] of templates) {
  const html = core.buildSignatureHtml({
    template,
    data: sampleData,
    style: core.defaultStyle,
    compliance: null,
  });
  assert(html.includes(sampleData.fullName) || html.includes(sampleData.fullName.toUpperCase()), `${id} output missing fullName`);
  assert(html.includes('mailto:'), `${id} output missing mailto link`);
  assert(!html.includes('undefined') && !html.includes('null'), `${id} output leaks undefined/null`);
  // No branding footer on any signature, paid or not. Checks the footer's own
  // wording rather than the domain, which now legitimately appears in icon URLs.
  assert(!/Made with/i.test(html), `${id} output must not carry a branding footer`);
}

// Saved "get a link" signatures are shareable, so their style JSON is attacker
// controlled. Templates put style values raw into style="…" attributes, so every
// value must be one the builder could have produced, on restore and on render.
{
  const payload = '"><img src=x onerror=alert(1)>';
  const hostileStyle = {
    primaryColor: 'red;"' + payload, secondaryColor: '#fff' + payload, textColor: 'expression(alert(1))',
    fontFamily: "Arial;'" + payload, dividerStyle: payload, photoShape: payload, iconStyle: payload,
    ctaText: payload, ctaUrl: 'java\tscript:alert(1)', extra: payload,
  };
  const clean = core.sanitizeStyle(hostileStyle);
  assert(JSON.stringify(clean) === JSON.stringify({ ...core.defaultStyle, ctaText: payload, ctaUrl: 'java\tscript:alert(1)' }),
    'sanitizeStyle must reset every invalid style value to its default: ' + JSON.stringify(clean));
  assert(core.sanitizeStyle({ iconStyle: 'rounded' }).iconStyle === 'mono', 'removed icon styles must map to mono');
  const longCtaUrl = 'https://example.com/book?' + 'q'.repeat(600);
  assert(core.sanitizeStyle({ ctaUrl: longCtaUrl }).ctaUrl === longCtaUrl, 'sanitizeStyle must not truncate CTA URLs');
  assert(core.sanitizeStyle(null).fontFamily === core.defaultStyle.fontFamily, 'sanitizeStyle must accept a missing style');
  assert(core.sanitizeStyle({ primaryColor: '#ea580c' }).primaryColor === '#ea580c', 'valid hex colours must survive sanitizeStyle');

  const fontOptions = [...read('generator.html').matchAll(/<option value="([^"]*)">/g)]
    .map((m) => m[1].replace(/&#39;/g, "'"))
    .filter((v) => core.fontFamilies.includes(v) || /serif|monospace/.test(v));
  assert(JSON.stringify(fontOptions) === JSON.stringify([...core.fontFamilies]),
    'generator.html font options must match SignatureGeneratorCore.fontFamilies');
  for (const font of core.fontFamilies) {
    assert(core.sanitizeStyle({ fontFamily: font }).fontFamily === font, `font option ${font} must survive sanitizeStyle`);
  }

  const hostileData = { ...sampleData, website: 'java\tscript:alert(1)', linkedin: ' \njavascript:alert(1)' };
  for (const [id, template] of templates) {
    const html = core.buildSignatureHtml({
      template, data: hostileData, style: hostileStyle,
      compliance: { fields: [{ label: 'Licence', value: '123' }], disclaimer: 'Confidential.' },
    });
    // ctaText is user copy and is escaped as text, so only live markup counts.
    assert(!html.includes('<img src=x') && !/"\s*onerror|\sonerror=/.test(html.replace(/&lt;img src=x onerror=/g, '')), `${id} rendered a hostile style value as markup`);
    assert(!/expression\(|red;/.test(html), `${id} rendered a hostile colour`);
    assert(!/java\s*script:/i.test(html), `${id} rendered a javascript: URL`);
  }
}

const app = read('js/app.js');
assert(app.includes('/api/upload-image'), 'Client must upload through /api/upload-image');
assert(!app.includes("fetch('/api/upload'"), 'Client still uploads through legacy /api/upload');
assert(!app.includes('no charge if you already paid'), 'Expired migration flow still promises a no-charge checkout');
assert(!app.includes('legacyProStorageKey'), 'Expired local-only Pro migration fallback still exists');
assert(app.includes("uploadImageBlob(blob, 'logo')"), 'Logo uploads must be hosted, not preview-only data URIs');
assert(app.includes('CORE.previewOnlyImageSlots'), 'Copy path must guard against preview-only data: URIs');
assert(!/range\.selectNodeContents\(preview\)/.test(app), 'Clipboard fallback must not copy from the live preview');

const coreSource = read('js/generator-core.js');
assert(coreSource.includes('previewOnlyImageSlots'), 'generator-core must expose preview-only image detection');

// Motion must stay progressive enhancement: content is only ever hidden behind the
// .js-motion class that motion.js sets, so a script failure cannot blank the page.
{
  const motionCss = read('css/motion.css');
  const motionJs = read('js/motion.js');

  const hidingRules = motionCss.match(/^[^{}]*\[data-reveal\][^{}]*\{[^}]*opacity:\s*0[^}]*\}/gm) || [];
  hidingRules.forEach((rule) => {
    assert(rule.includes('.js-motion'), `Reveal hiding rule must be scoped to .js-motion:\n${rule}`);
  });
  assert(hidingRules.length > 0, 'motion.css should hide reveal targets behind .js-motion');

  assert(motionJs.includes("classList.add('js-motion')"), 'motion.js must opt in to the hiding rules itself');
  assert(motionJs.includes('prefers-reduced-motion'), 'motion.js must honour reduced-motion');
  // The sweep is what stops jumped-past content from staying invisible forever.
  assert(/function sweep\(/.test(motionJs), 'motion.js needs the scroll sweep safety net');
  assert(motionJs.includes('rect.bottom < 0'), 'sweep must reveal content the reader has scrolled past');
  // Stagger must be per-row, not per-index. Indexing across a single-column mobile
  // stack leaves the last card waiting the full delay before it starts to fade in.
  assert(motionJs.includes('offsetTop'), 'stagger must be computed from layout rows, not item index');
  assert(!/items\.forEach\(function\([a-z]+, index\)/.test(motionJs), 'stagger must not be assigned by flat item index');
  assert(motionJs.includes('assignStagger();') && /addEventListener\('resize'/.test(motionJs),
    'stagger must be recomputed on resize so breakpoint changes do not leave stale delays');
  // Touch targets on the compact upload controls.
  assert(/\.btn-sm\s*\{[^}]*min-height:\s*44px/.test(motionCss.replace(/\s+/g, ' ')),
    'btn-sm must reach a 44px touch target on small screens');

  for (const page of ['index.html', 'generator.html']) {
    const html = read(page);
    if (!html.includes('data-reveal')) continue;
    assert(html.includes('js/motion.js'), `${page} uses data-reveal but never loads motion.js`);
    assert(html.includes('css/motion.css'), `${page} uses data-reveal but never loads motion.css`);
  }
}

const worker = read('_worker.js');
assert(worker.includes("url.pathname === '/api/upload-image'"), 'Worker missing /api/upload-image');
assert(!worker.includes('STRIPE_SECRET_KEY'), 'Worker must not require a broad Stripe API key');
assert(!worker.includes('api.stripe.com'), 'Worker must rely on signed Stripe events, not broad API access');
assert(worker.includes("url.pathname === '/api/stripe-webhook'"), 'Worker missing Stripe entitlement webhook');
assert(worker.includes('legacy_upload_removed'), 'Worker must explicitly reject legacy upload writes');
assert(worker.includes('publicUploadId'), 'Worker must use opaque public upload ids');
const wrangler = read('wrangler.toml');
assert(/^binding\s*=\s*["']ASSETS["']$/m.test(wrangler), 'Static asset binding must be explicitly configured');
assert(/^run_worker_first\s*=\s*true$/m.test(wrangler), 'Worker security policy must run before static assets');
assert(/^\[\[ratelimits\]\]$/m.test(wrangler), 'Native rate limiting binding must be configured');
assert(/^name\s*=\s*["']RATE_LIMIT["']$/m.test(wrangler), 'Native rate limiter must bind as RATE_LIMIT');
assert(/^namespace_id\s*=\s*["']1001["']$/m.test(wrangler), 'Native rate limiter namespace must be configured');
assert(/^\[ratelimits\.simple\]$/m.test(wrangler), 'Native rate limiter simple configuration is missing');
assert(/^limit\s*=\s*25$/m.test(wrangler) && /^period\s*=\s*60$/m.test(wrangler),
  'Native rate limiter must allow 25 uploads per minute');
// A team offer the Worker cannot redeem would take payments with no access.
if (facts.teamPaymentLink) {
  assert(/^https:\/\/buy\.stripe\.com\/[A-Za-z0-9]+$/.test(facts.teamPaymentLink), 'teamPaymentLink must be a live buy.stripe.com link');
  assert(/^STRIPE_TEAM_PAYMENT_LINK_ID\s*=\s*"plink_[A-Za-z0-9]+"$/m.test(wrangler), 'wrangler.toml must set STRIPE_TEAM_PAYMENT_LINK_ID once the team pack is on sale');
}
const sandboxWrangler = read('wrangler.sandbox.toml');
assert(/^name\s*=\s*["']emailsignaturegenerator-sandbox["']$/m.test(sandboxWrangler),
  'Sandbox Worker must stay isolated from the production Worker');
assert(/^bucket_name\s*=\s*["']email-sig-photos-sandbox["']$/m.test(sandboxWrangler),
  'Sandbox Worker must not write to the production R2 bucket');
assert(/^SANDBOX_MODE\s*=\s*["']true["']$/m.test(sandboxWrangler),
  'Sandbox Worker must emit noindex headers');
const assetsIgnore = read('.assetsignore');
for (const privateAsset of ['datasets/competitors.json', 'datasets/templates.json', 'datasets/professions.json', 'datasets/generators.json', '.dev.vars*', 'wrangler*.toml', 'tests/**', 'js/png-encoder.js', 'js/icon-masks.js', 'js/brand-extract.js', 'js/oauth.js', 'docs', 'docs/**']) {
  assert(assetsIgnore.split(/\r?\n/).includes(privateAsset), `.assetsignore must exclude ${privateAsset}`);
}
checkWorkerBehavior();

const contentFiles = [
  'index.html',
  'generator.html',
  'email-signature-examples.html',
  'generate-pages.js',
  'llms.txt',
  'assets/og-image.svg',
  'health-check.html',
  ...fs.readdirSync(fromRoot('blog')).filter(f => f.endsWith('.html')).map(f => `blog/${f}`),
  ...fs.readdirSync(fromRoot('seo')).filter(f => f.endsWith('.html')).map(f => `seo/${f}`),
  ...fs.readdirSync(fromRoot('email-signature-templates')).filter(f => f.endsWith('.html')).map(f => `email-signature-templates/${f}`),
  'email-signature-templates.html',
  'brand-extractor.html',
  'js/brand-tool.js',
];

const stalePatterns = [
  /info@strata-reports\.ai/,
  /6oUeVc0ET92yauBf1sf7i00/,
  /\$5 one-time/i,
  /6 free templates/i,
  /6 signature templates/i,
  // There is one paid plan. Nothing may advertise a free tier or a branding footer.
  /\b8 free templates/i,
  /\b8 templates free/i,
  /free plan/i,
  /free forever/i,
  /Made with emailsignaturegenerator\.ai/i,
  /18 professional email signature templates/i,
  /18 signature templates across/i,
  /\b18 templates\b/i,
  /numberOfItems": 18/,
  /<td>18\+<\/td>/i,
  /All 18/i,
];

for (const file of contentFiles) {
  const text = read(file);
  for (const pattern of stalePatterns) {
    assert(!pattern.test(text), `${file} contains stale fact: ${pattern}`);
  }
}

const internalLinkFiles = [
  ...fs.readdirSync(root).filter(f => f.endsWith('.html')),
  'generate-pages.js',
  ...fs.readdirSync(fromRoot('blog')).filter(f => f.endsWith('.html')).map(f => `blog/${f}`),
  ...fs.readdirSync(fromRoot('seo')).filter(f => f.endsWith('.html')).map(f => `seo/${f}`),
  ...fs.readdirSync(fromRoot('email-signature-templates')).filter(f => f.endsWith('.html')).map(f => `email-signature-templates/${f}`),
];

for (const file of internalLinkFiles) {
  const text = read(file);
  assert(!/href=["'][^"']*generator\.html(?:[?#][^"']*)?["']/i.test(text),
    `${file} links to the redirecting generator.html URL instead of /generator`);
  assert(!/href=["'][^"']*how-to-add-email-signature-in-outlook\.html(?:[?#][^"']*)?["']/i.test(text),
    `${file} links to the redirecting Outlook .html URL instead of its canonical path`);
}

// Every template has a gallery page, every page links back to a real template,
// and every page on the site carries the same main navigation.
{
  const galleryFiles = fs.readdirSync(fromRoot('email-signature-templates')).filter(f => f.endsWith('.html'));
  assert(galleryFiles.length === facts.templateCount, `email-signature-templates/ has ${galleryFiles.length} pages but site-facts has ${facts.templateCount} templates`);
  for (const [id] of templates) {
    assert(galleryFiles.includes(`${id}.html`), `email-signature-templates/${id}.html is missing; run npm run generate`);
    assert(read(`email-signature-templates/${id}.html`).includes(`href="/generator?template=${id}"`), `email-signature-templates/${id}.html must open its own template`);
  }
  const hub = read('email-signature-templates.html');
  for (const [id] of templates) assert(hub.includes(`href="/email-signature-templates/${id}"`), `Template gallery must link ${id}`);
  assert(hub.includes('/assets/sample-headshot.jpg'), 'Template gallery specimens must retain their sample headshot');
  assert(read('email-signature-templates/branded.html').includes('/assets/sample-logo.svg'), 'Branded template specimen must retain its sample logo');

  const navFiles = [
    ...fs.readdirSync(root).filter(f => f.endsWith('.html') && !/^(?:test|googlee[0-9a-f]+)\.html$/.test(f)),
    ...fs.readdirSync(fromRoot('blog')).filter(f => f.endsWith('.html')).map(f => `blog/${f}`),
    ...fs.readdirSync(fromRoot('seo')).filter(f => f.endsWith('.html')).map(f => `seo/${f}`),
    ...galleryFiles.map(f => `email-signature-templates/${f}`),
  ];
  for (const file of navFiles) {
    const text = read(file);
    assert(text.includes('<a href="/email-signature-templates">Templates</a>'), `${file} main navigation must link Templates to /email-signature-templates`);
    assert(!/href="\/?#templates">Templates</.test(text), `${file} still links Templates to the homepage carousel`);
    // The team and bulk offer must be reachable from every page's header and footer.
    const nav = text.match(/<nav class="site-nav"[\s\S]*?<\/nav>/)?.[0] || '';
    assert(/<a href="\/bulk"[^>]*>/.test(nav), `${file} main navigation must link /bulk`);
    const footer = text.match(/<footer class="site-footer"[\s\S]*?<\/footer>/)?.[0];
    if (footer) assert(footer.includes('<a href="/bulk">'), `${file} footer must link /bulk`);
    // Prices are tax-inclusive in Stripe; nothing may say tax is added on top.
    assert(!/tax (?:is |will be )?added|applicable tax|plus tax|excl(?:uding|\.)? tax/i.test(text), `${file} implies tax is added at checkout; prices are tax included`);
  }
}

// /bulk is a public landing page: it belongs in the sitemap.
assert(read('sitemap.xml').includes(`<loc>${facts.origin}/bulk</loc>`), 'sitemap.xml must list /bulk; run npm run sitemap');

// Every homepage buy point carries the same reassurance, and the FAQ answers
// the tax and other-device questions in both the visible list and FAQPage data.
{
  assert(landingHtml.includes('Secure checkout by Stripe. One-time payment, no subscription. Prices in USD, tax included.'), 'Homepage pricing must carry the Stripe/one-time/tax-included reassurance line');
  assert(landingHtml.includes(`within 14 days of purchase.</p>`) && landingHtml.includes('Refunds are handled case by case: email <a href="mailto:' + facts.contactEmail + '"'), 'Homepage pricing must carry the refund line with the canonical contact email');
  assert(/<summary>Is tax included\?<\/summary>/.test(landingHtml) && landingHtml.includes('"name": "Is tax included?"'), 'Homepage FAQ and FAQPage data must both answer "Is tax included?"');
  assert(landingHtml.includes('id="teamOffer"') && homeJs.includes('facts.teamPaymentLink') && homeJs.includes('teamOffer.hidden = true'), 'Homepage team card must stay gated in sandbox when SiteFacts.teamPaymentLink is empty');
  assert((landingHtml.match(/copy your access link in the builder/g) || []).length >= 2, 'Homepage account FAQ must explain the access link in both the visible list and FAQPage data');
  assert(!/purchase (?:confirmation )?email|we(?:'ll| will) email you/i.test(landingHtml + llmsText), 'Do not promise a purchase email until it is switched on');
}

// llms.txt quotes the team pack in plain text; keep it on the canonical facts.
for (const claim of [
  `${facts.teamPrice.displayWithCurrency}, one-time`,
  `${facts.teamSeats} editing seats`,
  `up to ${facts.bulkMaxRows} signatures per batch`,
  `up to ${facts.bulkIndividualMaxRows} signatures per batch`,
  `${facts.bulkIndividualMaxRows + 1} or more signatures`,
  'Prices are in USD, tax included.',
]) {
  assert(llmsText.includes(claim), `llms.txt must say "${claim}" (from js/site-facts.js)`);
}

// AI crawlers must be able to read the site: no blanket Disallow for the
// answer-engine and training crawlers we rely on for visibility.
{
  const robots = read('robots.txt');
  for (const agent of ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'PerplexityBot', 'Google-Extended']) {
    const group = robots.split(/\n(?=User-agent:)/).find(block => new RegExp(`^User-agent: ${agent}\\s*$`, 'm').test(block));
    assert(group && /^Allow: \/$/m.test(group) && !/^Disallow: \/\s*$/m.test(group), `robots.txt must allow ${agent}`);
  }
}

if (!process.exitCode) {
  console.log('Validation passed');
}
