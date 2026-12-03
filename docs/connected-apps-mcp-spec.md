# Google Connected Apps Platform (MCP + OAuth 2.1) Integration Spec

**Status:** Draft spec & preview application (do not merge OAuth routes to `main` until preview acceptance and T3 security review).
**Target product:** `emailsignaturegenerator.ai` (Email Signature Generator, Brighter Day Software Pty Ltd).
**Reference specs (verified Dec 2, 2026):**
- [Connected Apps Platform](https://developers.google.com/connected-apps)
- [MCP Server Developer Guide](https://developers.google.com/connected-apps/mcp)
- [OAuth 2.1 Implementation Guide](https://developers.google.com/connected-apps/mcp/oauth)
- [Google Connected Console Prerequisites](https://developers.google.com/connected-apps/gpc/prerequisites)

---

## 1. Why build this

On December 1, 2026, Google's Search Central guidance (*How to be heard within the AI search conversation*) highlighted **Connected Apps Platform** as the path for tools and apps to run directly inside **Google Search** and the **Gemini app** ("enable once and run Google-wide").

`emailsignaturegenerator.ai` already implements ~80% of the server stack:
- Live Streamable HTTP MCP endpoint at `POST /mcp` (`js/bulk-mcp.js`, protocol revisions `2025-03-26`, `2025-06-18`, `2025-11-25`) with explicit `instructions`, typed JSON schemas, and safety annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).
- Existing `list_templates` and `generate_signatures` MCP tools backed by `js/templates.js` and `js/bulk-core.js`.
- Existing public brand extraction endpoint `POST /api/brand` (`js/brand-extract.js`) with SSRF protection and IP rate limiting.
- Existing scoped agent key signing domain (`signature-bulk-api-v1:${PRO_SIGNING_SECRET}` in `js/bulk-access.js`) and R2 grant persistence (`js/agent-registration.js`).

What is missing for Google Connected Apps Platform is **OAuth 2.1 + PKCE (`S256`) + discovery metadata**, **Google Connected Console domain verification**, an optional `extract_brand` MCP tool, and the preview application.

---

## 2. Gap analysis vs. current implementation

| Requirement (Google Connected Apps) | Current state in repo | Required work |
| --- | --- | --- |
| Public HTTPS Streamable HTTP MCP endpoint | Live at `https://emailsignaturegenerator.ai/mcp` (`_worker.js:1519`) | Keep `/mcp`; confirm `Accept` header handling matches Google's MCP client (`application/json` with or without `text/event-stream`, verify in Gemini Developer Mode). |
| Explicit `serverInfo`, `instructions`, typed tool schemas, annotations | Implemented in `js/bulk-mcp.js:36-78,140-145` | Add `extract_brand` tool (read-only, wraps `js/brand-extract.js` with existing SSRF + rate-limit guards) and optional MCP Apps UI resource (`meta.ui.resourceUri`) for live signature preview. |
| Domain verification file | Not present | Serve JSON challenge token with `HTTP 200 OK` (no redirect) at `/.well-known/google-connected-apps` via `_worker.js` + Wrangler secret/var once issued by Connected Console. |
| OAuth 2.1 Discovery (RFC 8414) | Not present (`js/agent-discovery.js` explicitly says no OAuth yet) | Add `GET /.well-known/oauth-authorization-server` returning HTTP 200 JSON (Gemini uses the *first* well-known URL that returns any response, including errors). |
| Authorization Code + PKCE (`S256`) | Device-code-style flow in `js/agent-registration.js` only | Implement `/oauth/authorize` (browser consent backed by existing Pro/Team purchase token in `localStorage.sig_pro_token`), `/oauth/token`, `/oauth/revoke`, and `/oauth/register` (RFC 7591 DCR) or static Client ID/Secret in Connected Console. |
| Google Redirect URI allowlist | N/A | Strictly allowlist only Google's 6 documented redirect URI prefixes (see Section 3.3). |
| Persistent Linking (non-rotating refresh token) | N/A | On `grant_type=refresh_token`, validate token in R2, extend expiry, and **return the exact same refresh token** (do not rotate). |
| Google outbound IP reachability | Cloudflare Workers public edge (no IP allowlist blocks) | Verify Cloudflare WAF/Bot rules do not challenge Google's published `user-triggered-fetchers-google.json` / `user-triggered-agents.json` IP ranges. |
| Brand assets | `assets/logo-512.png` (15.9 KB, 512x512 PNG) exists; `favicon.svg` exists | Ready for Connected Console 512x512 PNG icon. Export a 500x500 circular SVG at `/assets/oauth-logo.svg` for Google Account Linking consent screens. |

---

## 3. OAuth 2.1 & MCP Architecture (T3 Auth Boundary)

### 3.1 Discovery endpoint (`GET /.well-known/oauth-authorization-server`)

Return `HTTP 200`, `Content-Type: application/json; charset=utf-8`, `Cache-Control: public, max-age=3600`:

```json
{
  "issuer": "https://emailsignaturegenerator.ai",
  "authorization_endpoint": "https://emailsignaturegenerator.ai/oauth/authorize",
  "token_endpoint": "https://emailsignaturegenerator.ai/oauth/token",
  "revocation_endpoint": "https://emailsignaturegenerator.ai/oauth/revoke",
  "registration_endpoint": "https://emailsignaturegenerator.ai/oauth/register",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["client_secret_post", "client_secret_basic", "none"],
  "scopes_supported": ["templates:read", "brand:extract", "signatures:generate"]
}
```

Notes from Google's OAuth 2.1 guide:
- `response_types_supported` **must** contain `"code"`.
- `registration_endpoint` is checked by Google Connected Console's automated discovery even if manual Client ID/Secret is also supported; implement bounded RFC 7591 registration (strictly restricted to Google's allowlisted redirect URIs and rate-limited by IP) or confirm static Client ID/Secret mode during preview onboarding.

### 3.2 Scopes (least privilege)

- `templates:read` — `list_templates`
- `brand:extract` — `extract_brand` (wraps `js/brand-extract.js` with existing SSRF + IP rate limits)
- `signatures:generate` — `generate_signatures` (enforces buyer's `pro` = 19 rows or `team` = 250 rows cap)

An OAuth access token **must never** be accepted by browser Pro endpoints (`/api/upload-image`, `/api/signature`, `/api/team`, `/api/v1/access-key`). Keep it in a separate signing domain (`signature-oauth-access-v1:${PRO_SIGNING_SECRET}`) or reuse `signature-bulk-api-v1` strictly for generation-only scopes while keeping key-management purchase tokens isolated.

### 3.3 Strict Redirect URI Allowlist

Accept **only** HTTPS redirect URIs matching Google's official Connected Apps prefixes (no open redirects, no path traversal, no `http://`):
- `https://oauth-redirect.googleusercontent.com/r/*`
- `https://oauth-redirect-sandbox.googleusercontent.com/r/*`
- `https://oauth-redirect-test.googleusercontent.com/r/*`
- `https://oauth-redirect.googleusercontent.com/a/*`
- `https://oauth-redirect-sandbox.googleusercontent.com/a/*`
- `https://oauth-redirect-test.googleusercontent.com/a/*`

### 3.4 Endpoint flow & R2 persistence

All OAuth state lives under a dedicated R2 prefix in `email-sig-photos`:
- `oauth/clients/{clientId}.json` — registered client metadata (hashed secret if confidential, allowed redirect URIs).
- `oauth/codes/{sha256(code)}.json` — single-use authorization code (5-minute TTL, deleted/marked exchanged via conditional ETag `put` on first redemption): stores `{ entitlementId, nonce, clientId, redirectUri, codeChallenge, scope, expiresAt }`.
- `oauth/grants/{sha256(refreshToken)}.json` — active refresh grant: stores `{ status: 'active' | 'revoked', entitlementId, nonce, clientId, scope, issuedAt, expiresAt }`.

Add R2 lifecycle expiry rules when enabling in production:
- `oauth/codes/` — expire after 1 day.
- `oauth/grants/` — no short-TTL auto-delete (controlled by explicit expiry + `/oauth/revoke` + Stripe refund/dispute entitlement revocation check on every request).

Flow:
1. **`GET /oauth/authorize`**: Validates `client_id`, `redirect_uri` (exact match against registered + Google allowlist), `response_type=code`, `code_challenge`, `code_challenge_method=S256`, `state`, and `scope`. Renders a consent page (`/oauth-consent.html` or Worker HTML) that reads the buyer's existing purchase token from `localStorage.sig_pro_token` (or lets the buyer paste their recovery link / buy Pro/Team first). Never puts the purchase token in any URL or redirect.
2. **`POST /oauth/authorize`** (same-origin CSRF-checked, `Authorization: Bearer <pro_token>`): Verifies the buyer is a non-revoked `pro` or `team` purchase owner (`bulkAccess.purchase`), ensures an active bulk nonce (`bulk-api/access/{id}.json`), writes a single-use 256-bit code hash to `oauth/codes/...` (5-min expiry), and returns `{ redirectUrl }` pointing back to Google's `redirect_uri?code=...&state=...`.
3. **`POST /oauth/token`**:
   - `grant_type=authorization_code`: Validates `client_id` (+ `client_secret` if confidential), exact `redirect_uri`, `code`, and PKCE (`base64url(SHA-256(code_verifier)) === code_challenge`, constant-time compare). Marks code consumed atomically via R2 `onlyIf: { etagMatches }`, checks entitlement is not refunded/revoked, issues a short-lived signed access token (`3600s` or `86400s`) and a 256-bit opaque refresh token persisted at `oauth/grants/{sha256(refreshToken)}.json` (90-day sliding expiry).
   - `grant_type=refresh_token`: Looks up `oauth/grants/{sha256(refreshToken)}.json`, verifies `status === 'active'`, matching `client_id`, valid expiry, non-revoked entitlement (`isEntitlementRevoked` + `entitlements/active/{sub}.json`), and matching bulk nonce (`bulk-api/access/{id}.json`). Extends `expiresAt` in R2 and **returns the exact same `refresh_token`** (Google Persistent Linking requirement) plus a fresh `access_token`.
4. **`POST /oauth/revoke`**: Validates client credentials, hashes supplied token, and marks `oauth/grants/{sha256(token)}.json` as `status: 'revoked'` permanently (always returns HTTP 200 per RFC 7009). Also ensure Stripe full refunds, charge disputes, and bulk key rotation/revocation immediately invalidate OAuth access/refresh tokens via the shared entitlement + `bkv` nonce checks.

### 3.5 MCP endpoint enhancements (`js/bulk-mcp.js`)

1. Accept OAuth access tokens (`Authorization: Bearer esg_oauth_...`) alongside existing `esg_bulk_...` keys in `authorize`.
2. Add `extract_brand` tool:
   - Inputs: `{ url: string }`
   - Annotations: `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }`
   - Reuses `extractBrandFromWebsite` (`js/brand-extract.js`) with existing SSRF blocks, body caps, and per-user/IP rate limits.
   - Note: strip raw base64 logo blobs if payload exceeds compact response thresholds or return dimensions/source + hosted guidance.
3. Optional Phase 2: Add MCP Apps UI resource (`meta: { ui: { resourceUri: "ui://signature-preview" } }`) so Gemini/Search renders a sandboxed live preview card of the generated HTML signature with a one-click copy/open-in-builder link.

### 3.6 T3 acceptance checklist (required before production merge)

- [x] PKCE `S256` verification rejects missing, mismatched, or `plain` verifiers (unit + integration tests in `tests/oauth.test.mjs`).
- [x] Authorization code replay fails closed (`400 invalid_grant` on concurrent, interleaved-window, and sequential replay via R2 ETag conditional writes + tombstone revocation).
- [x] Non-allowlisted `redirect_uri` (including subdomain tricks, `http://`, query injection, or path traversal) is rejected before rendering consent.
- [x] Full Stripe refund, dispute, or bulk-key rotation/revocation immediately rejects both existing OAuth access tokens and refresh tokens.
- [x] `/oauth/revoke` permanently invalidates the grant (both refresh tokens and existing access tokens).
- [x] `grant_type=refresh_token` returns the same refresh token (Persistent Linking) and extends expiry (confidential clients only per OAuth 2.1 §4.3.1).
- [x] OAuth access tokens (and their unprefixed inner JWTs) are rejected by `/api/upload-image`, `/api/signature`, `/api/card`, `/api/team`, `/api/v1/access-key`, `/api/v1/agent/*`, `/api/v1/*`, `/a2a/*`, `/api/verify-token`, and `POST /oauth/authorize`.
- [ ] Local validation via `npx @modelcontextprotocol/inspector` and live staging validation in Gemini Developer Mode pass (after Google preview acceptance + staging deploy).
- [x] `[observability.logs] invocation_logs = false` remains enforced; OAuth error logs never emit codes, verifiers, tokens, or Stripe IDs.

---

## 4. Draft Preview Application & Google Connected Console Listing

Apply at: `https://connected.google.com/console/help/?apply` (first question asks whether you have an existing Google Play Developer account — check under Brighter Day Software Pty Ltd).

### Ready-to-paste Connected App Metadata (matches Google Connected Console prerequisites)

- **Connected app name:** `Email Signature Generator`
- **Description (24 words — under Google's 30-word single-sentence limit):**
  > Extract your company's logo, brand colours, and contact links from your website and generate portable HTML email signatures for individuals or entire teams.
- **Icon (512x512 PNG, <=1 MB):** `assets/logo-512.png` (15.9 KB, ready)
- **OAuth Account Linking Logo (500x500 circular SVG):** Create `assets/oauth-logo.svg` from `favicon.svg` before Console submission.
- **MCP Server Endpoint (HTTPS Streamable HTTP):** `https://emailsignaturegenerator.ai/mcp`
- **Website URL:** `https://emailsignaturegenerator.ai`
- **Privacy Policy URL:** `https://emailsignaturegenerator.ai/privacy`
- **Terms of Service URL:** `https://emailsignaturegenerator.ai/privacy`
- **Support Email:** `info@emailsignaturegenerator.ai`
- **Company / Legal Entity:** `Brighter Day Software Pty Ltd` (ABN `85 682 366 034`, NSW, Australia)

### Capabilities (unnumbered, >=3 high-value tasks per Google spec)

- Extract your company's logo, brand colours, phone number, and social links from any public website
- Browse 28 email-safe signature templates across Professional, Creative, Minimal, Social-First, Sales/CTA, and Industry styles
- Generate Gmail, Outlook, and Apple Mail compatible HTML and plain-text email signatures for an individual or a whole team

### Example Prompts (unnumbered, >=3 queries, >=2 starting with app name, >=1 natural mention per Google spec)

- Email Signature Generator extract our brand colours and logo from acme.com and suggest a minimal signature template
- Email Signature Generator create table-safe HTML email signatures for three new hires using our Classic template
- Build a dark-mode-safe Outlook and Gmail signature for my consulting firm using Email Signature Generator

### Short Use-Case Summary (for the preview interest form)

> Email Signature Generator (`emailsignaturegenerator.ai`) is a live web utility and existing Streamable HTTP MCP server (`2025-11-25`) built by Brighter Day Software Pty Ltd. Users already connect via MCP to list our 28 email-client-safe templates and generate portable HTML/plain-text signatures for individuals and teams (up to 250 employees per batch), plus extract logos and brand colours from any company website. Integrating with Google's Connected Apps Platform lets Gemini and Search users go straight from asking "make an email signature for my company" to extracting their website branding and receiving a ready-to-paste signature without switching tools or paying recurring subscriptions.
