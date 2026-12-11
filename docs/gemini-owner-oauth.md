# Google owner approval for the Gemini MCP connector

This branch keeps Auvrynt as the MCP OAuth issuer. Google optionally authenticates the one configured owner; it does not issue bearer tokens accepted by Auvrynt. The feature is off by default.

## Why the two OAuth redirects differ

- **Auvrynt to Google Accounts** is an authorization *request*. It sends only client_id, redirect_uri, response_type, scope, state, nonce, code_challenge, and code_challenge_method. Do not add the RFC 9207 iss response field here. The explicit 303 protects this internal redirect from the mounted authorization-response decorator.
- **Auvrynt back to Gemini** is an authorization *response*. When RFC 9207 is enabled, the exact registered Gemini callback still gets the Auvrynt issuer and the original state; success also gets an Auvrynt code. Discovery advertises the same issuer and RFC 9207 feature.
- The current Microsoft Windows integration fixed the upstream Google 400. An approved Auvrynt visit did not itself establish a Gemini connection: Gemini must still call Auvrynt's token endpoint and initialize MCP. Do not conflate the redirect with token redemption.

## Configuration

Keep the Gemini draft pointed at the Auvrynt /mcp, /authorize and /token endpoints, with the existing confidential Auvrynt OAuth client and S256 PKCE. Register the Gemini callback documented by Google, https://vertexaisearch.cloud.google.com/oauth-redirect, for that Auvrynt client. Do not use the Google web client's secret in the Gemini draft.

Optionally configure a separate Google OAuth web client with the exact HTTPS callback at /oauth/owner/google/callback on the Auvrynt public origin. Leave other clients and existing redirects untouched. Use these process settings from a protected local source, never a committed .env:

- AUVRYNT_OAUTH_GOOGLE_OWNER_ENABLED=1
- AUVRYNT_OAUTH_GOOGLE_OWNER_FOR_CLIENT: the designated existing confidential Gemini Auvrynt client ID
- AUVRYNT_OAUTH_GOOGLE_OWNER_CLIENT_ID and AUVRYNT_OAUTH_GOOGLE_OWNER_CLIENT_SECRET: the Google web-client credentials
- AUVRYNT_OAUTH_GOOGLE_OWNER_SUBJECT: independently verified immutable Google subject
- AUVRYNT_OAUTH_GOOGLE_OWNER_SCOPES: explicit cap; start with auvrynt:read

The owner must still approve the Auvrynt scope prompt. Google claims are checked for issuer, signature, audience, nonce, expiry, immutable subject and browser-bound one-time state; no Google bearer is accepted at /mcp. Auvrynt-issued Google-owner grants are pinned to approved scopes through restart and refresh.

## Reproduce locally

With the repository's locked dependencies available, compile using npm run build, then run node scripts/verify-gemini-owner-oauth.mjs. The checks use signed synthetic Google identity, a disposable loopback Auvrynt state directory and the actual compiled mounted OAuth routes. They compare only redirect parameter names; they never contact Google or Gemini. All credentials in the fixture are synthetic and process-local.
