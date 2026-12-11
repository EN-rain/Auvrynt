import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { loadConfig } from "../dist/infrastructure/config.js";
import { createServer } from "../dist/server.js";

const localFetch = globalThis.fetch;
const origin = "https://owner-id-test.example";
const resource = origin + "/mcp";
const vertex = "https://vertexaisearch.cloud.google.com/oauth-redirect";
const vendorToken = "https://oauth2.googleapis.com/token";
const vendorJwks = "https://www.googleapis.com/oauth2/v3/certs";
const route = "/oauth/owner/google";
const aud = "rehearsal-test-only.apps.googleusercontent.com";
const sub = "synthetic-google-owner-allowed";
const codeProof = randomBytes(32).toString("base64url");
const localOwner = randomBytes(32).toString("base64url");
const upstreamSecret = randomBytes(32).toString("base64url");
const digest = (str) => createHash("sha256").update(str).digest("base64url");
const stateDir = await mkdtemp(join(tmpdir(), "auvrynt-synthetic-owner-oidc-"));
const env = {
  AUVRYNT_CONFIG_DIR: stateDir, AUVRYNT_STATE_DIR: stateDir, AUVRYNT_ALLOWED_ROOTS: stateDir,
  AUVRYNT_OAUTH_OWNER_TOKEN: localOwner, AUVRYNT_PUBLIC_BASE_URL: origin + "/",
  AUVRYNT_OAUTH_RFC9207: "1", AUVRYNT_OAUTH_SCOPES: "auvrynt:read,auvrynt:write,auvrynt:process",
  AUVRYNT_LOG_REQUESTS: "0", AUVRYNT_JOBS_ENABLED: "0", AUVRYNT_SERENA_ENABLED: "0",
  AUVRYNT_GODOT_GDSCRIPT_ENABLED: "0", AUVRYNT_GODOT_CSHARP_ENABLED: "0",
  AUVRYNT_BLENDER_ENABLED: "0", AUVRYNT_PLAYWRIGHT_ENABLED: "0",
};
const goEnv = {
  AUVRYNT_OAUTH_GOOGLE_OWNER_ENABLED: "1",
  AUVRYNT_OAUTH_GOOGLE_OWNER_CLIENT_ID: aud,
  AUVRYNT_OAUTH_GOOGLE_OWNER_CLIENT_SECRET: upstreamSecret,
  AUVRYNT_OAUTH_GOOGLE_OWNER_SUBJECT: sub,
  AUVRYNT_OAUTH_GOOGLE_OWNER_SCOPES: "auvrynt:read",
};
const realKey = await generateKeyPair("RS256", { extractable: true });
const otherKey = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(realKey.publicKey), kid: "fixture-key", alg: "RS256", use: "sig" };
const exchanges = new Map();
let lastIdToken;
globalThis.fetch = async (input, options) => {
  const target = String(input);
  if (target === vendorJwks) {
    assert.equal(options.redirect, "error");
    return Response.json({ keys: [jwk] });
  }
  if (target !== vendorToken) throw new Error("Fixture attempted unexpected outbound fetch");
  assert.equal(options.redirect, "error");
  const d = new URLSearchParams(options.body);
  assert.equal(d.get("redirect_uri"), origin + route + "/callback");
  assert.equal(d.get("client_secret"), upstreamSecret);
  assert.equal(d.get("client_id"), aud);
  assert.equal(d.get("grant_type"), "authorization_code");
  const pending = exchanges.get(d.get("code"));
  assert.ok(pending);
  exchanges.delete(d.get("code"));
  assert.equal(digest(d.get("code_verifier")), pending.pkce);
  lastIdToken = await new SignJWT({
    nonce: pending.nonce, email: "same-address-does-not-grant@example.invalid", email_verified: true, ...pending.options?.claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "fixture-key" })
    .setIssuedAt(pending.options?.iat ?? Math.floor(Date.now() / 1000))
    .setExpirationTime(pending.options?.exp ?? "5m")
    .setIssuer(pending.options?.iss ?? "https://accounts.google.com")
    .setAudience(pending.options?.aud ?? aud)
    .setSubject(pending.options?.sub ?? sub)
    .sign(pending.options?.wrongSignature ? otherKey.privateKey : realKey.privateKey);
  return Response.json({ id_token: lastIdToken, access_token: "mock-not-for-auvrynt" });
};
let running, listener, base;
const track = [];
const check = (name) => track.push(name);
const launch = async (extra = {}) => {
  const cfg = loadConfig({ ...env, ...extra });
  running = createServer(cfg);
  listener = running.app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { listener.once("listening", resolve); listener.once("error", reject); });
  base = "http://127.0.0.1:" + listener.address().port;
};
const halt = async () => {
  if (!listener) return;
  listener.closeAllConnections();
  await new Promise((resolve) => listener.close(resolve));
  await running.close();
  listener = null;
};
const req = (path, opt = {}) => localFetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(5000), ...opt });
const form = (path, fields, options = {}) => req(path, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...options },
  body: new URLSearchParams(fields),
});
const cookieFrom = (resp) => resp.headers.getSetCookie().at(-1)?.split(";")[0];
const status = async (promise, expected) => { const r = await promise; assert.equal(r.status, expected); return r; };
const toQuery = (fields) => "?" + new URLSearchParams(fields);
const snapshot = async () => JSON.parse(await readFile(join(stateDir, "oauth-state.json"), "utf8"));
const register = async (method, redirect) => (await status(req("/register", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "rehearsal connector", token_endpoint_auth_method: method,
    redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
}), 201)).json();

try {
  await launch();
  const dedicated = await register("client_secret_post", vertex);
  const legacy = await register("client_secret_post", "http://127.0.0.1:18212/client-callback");
  const publicClient = await register("none", vertex);
  const params = {
    client_id: dedicated.client_id, redirect_uri: vertex, response_type: "code", scope: "auvrynt:read", state: "opaque exact +& values",
    code_challenge: digest(codeProof), code_challenge_method: "S256", resource,
  };
  let r = await status(req("/authorize" + toQuery(params)), 200);
  assert.doesNotMatch(await r.text(), /Sign in with Google/);
  assert.equal(r.headers.get("referrer-policy"),"no-referrer");
  await status(req(route + "/review"), 404);
  check("disabled by default: no button or callback");
  const opt = { ...goEnv, AUVRYNT_OAUTH_GOOGLE_OWNER_FOR_CLIENT: dedicated.client_id };
  assert.throws(() => loadConfig({ ...env, ...opt, AUVRYNT_OAUTH_GOOGLE_OWNER_SUBJECT: "" }), /requires HTTPS/);
  assert.throws(() => loadConfig({ ...env, ...opt, AUVRYNT_OAUTH_GOOGLE_OWNER_SCOPES: "auvrynt:desktop" }), /explicitly enabled/);
  check("configuration fails closed without subject or enabled explicit scopes");
  await halt();
  Object.assign(process.env, opt);
  await launch(opt);
  assert.equal(Object.keys(opt).some(key => Object.hasOwn(process.env, key)), false);
  const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(Object.keys(process.env).filter(k=>k.startsWith('AUVRYNT_OAUTH_GOOGLE_OWNER_')).length))"]);
  assert.equal(child.status, 0);
  assert.equal(String(child.stdout), "0");
  check("one-shot launch configuration removed from all tool-child environment");
  r = await status(req("/authorize" + toQuery(params)), 200);
  const html = await r.text();
  assert.equal(r.headers.get("referrer-policy"),"origin");
  assert.equal(r.headers.get("content-security-policy").split("; ").find(field=>field.startsWith("form-action ")),
    "form-action 'self' https://accounts.google.com https://vertexaisearch.cloud.google.com");
  assert.match(html, /Sign in with Google/); assert.match(html, /Local owner token/);
  for (const variant of [{ client_id: publicClient.client_id }, { scope: "auvrynt:write" }, { scope: "" }, { state: "" }]) {
    const candidate = await status(req("/authorize" + toQuery({ ...params, ...variant })), 200);
    assert.doesNotMatch(await candidate.text(), /Sign in with Google/);
  }
  await status(form("/authorize", { ...params, google_owner_start: 1 }, { Origin: "https://not-owner.example" }), 403);
  await status(form("/authorize", { ...params, google_owner_start: 1, owner_token: "" }, { Origin: origin }), 403);
  const unregistered = await status(form("/authorize", { ...params, redirect_uri: "https://different.example/unregistered",
    google_owner_start: 1 }, { Origin: origin }), 400);
  assert.equal(unregistered.headers.get("location"), null);
  check("only exact confidential connector with explicit capped requested scope; cross-site/mixed submission rejected");

  const upstreamStart = async () => {
    const redirect = await status(form("/authorize", { ...params,
      iss: "https://synthetic-other-authorization-server.invalid",
      issuer: "synthetic-issuer-literal", login_hint: "synthetic-unforwarded-hint",
      google_owner_start: 1 }, { Origin: origin }), 303);
    const cookie = cookieFrom(redirect);
    assert.match(redirect.headers.getSetCookie().at(-1), /Secure;.*HttpOnly|HttpOnly;.*Secure/i);
    assert.match(redirect.headers.getSetCookie().at(-1), /SameSite=Lax/);
    assert.match(redirect.headers.getSetCookie().at(-1), /Path=\//);
    assert.equal(redirect.headers.get("referrer-policy"), "no-referrer");
    const url = new URL(redirect.headers.get("location"));
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.deepEqual([...url.searchParams.keys()].sort(), ["client_id","redirect_uri","response_type","scope","state","nonce","code_challenge","code_challenge_method"].sort());
    assert.equal(url.searchParams.get("client_id"),aud);
    assert.equal(url.searchParams.has("iss"),false);
    assert.equal(url.searchParams.has("issuer"),false);
    assert.equal(url.searchParams.has("resource"),false);
    assert.equal(url.searchParams.get("redirect_uri"), origin + route + "/callback");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("scope"), "openid email");
    assert.equal(url.searchParams.has("access_type"), false);
    return { cookie, state: url.searchParams.get("state"), nonce: url.searchParams.get("nonce"), pkce: url.searchParams.get("code_challenge") };
  };
  const cb = (pending, options, select = {}) => {
    const code = "fixture-code-" + randomBytes(8).toString("hex");
    exchanges.set(code, { ...pending, options });
    return req(route + "/callback" + toQuery({ code, state: select.state ?? pending.state }),
      { headers: { Cookie: select.cookie ?? pending.cookie } });
  };
  const pending = await upstreamStart();
  await status(cb(pending, {}, { state: randomBytes(32).toString("base64url") }), 403);
  await status(cb(pending, {}, { cookie: "" }), 403);
  assert.equal((await snapshot()).codes.length, 0);
  check("state and browser-cookie binding; mismatch did not issue any grant");
  let response = await status(cb(pending, { iat: Math.floor(Date.now()/1000) + 2 }), 303);
  assert.equal(response.headers.get("location"), route + "/review");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const receipt = cookieFrom(response);
  assert.notEqual(receipt, pending.cookie);
  await status(cb(pending), 403);
  assert.equal((await snapshot()).codes.length, 0);
  check("Google identity accepted once; no Auvrynt grant before separate consent");
  await status(req(route + "/review", { headers: { Cookie: pending.cookie } }), 403);
  response = await status(req(route + "/review", { headers: { Cookie: receipt } }), 200);
  const review = await response.text();
  assert.equal(response.headers.get("referrer-policy"),"origin");
  assert.equal(response.headers.get("content-security-policy").split("; ").find(field=>field.startsWith("form-action ")),
    "form-action 'self' https://vertexaisearch.cloud.google.com");
  assert.match(review, /Approve connection/);
  assert.match(review, /auvrynt:read/);
  assert.doesNotMatch(review, /Local owner token|auvrynt:write|fixture-code|mock-not-for-auvrynt/);
  const consent = (cookie, intent, o = origin, extra = {}) =>
    form(route + "/review", { intent, ...extra }, { Origin: o, Cookie: cookie });
  await status(consent(receipt, "approve", "https://different.example"), 403);
  await status(consent(receipt, ""), 403);
  assert.equal((await snapshot()).codes.length, 0);
  check("review shows only requested scope and requires same-origin explicit approve");
  const allowed = await status(consent(receipt, "approve", origin, { scope: "auvrynt:write", resource: "https://different.example" }), 303);
  const result = new URL(allowed.headers.get("location"));
  assert.equal(result.origin + result.pathname, vertex);
  assert.deepEqual([...result.searchParams.keys()].sort(),["code","iss","state"]);
  console.log(JSON.stringify({syntheticGoogleAuthorizeKeyNames:["client_id","code_challenge","code_challenge_method","nonce","redirect_uri","response_type","scope","state"],syntheticGeminiCallbackKeyNames:[...result.searchParams.keys()].sort(),googleIssuerNotForwarded:true,networkCallsToGoogle:0}));
  assert.equal(result.searchParams.get("state"), params.state);
  assert.equal(result.searchParams.get("iss"), origin + "/");
  assert.ok(result.searchParams.get("code"));
  await status(consent(receipt, "approve"), 403);
  check("scope/form tampering ignored; one-use browser receipt; original state/issuer preserved");
  const exchange = (client, fields) => form("/token", { client_id: client.client_id, client_secret: client.client_secret, ...fields });
  const redemption = { grant_type: "authorization_code", redirect_uri: vertex, code: result.searchParams.get("code"),
    code_verifier: codeProof, resource };
  const issued = await (await status(exchange(dedicated, redemption), 200)).json();
  assert.ok(issued.access_token && issued.refresh_token);
  assert.equal(issued.scope, "auvrynt:read");
  await status(exchange(dedicated, redemption), 400);
  const init = token => req("/mcp", { method: "POST", headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "isolated-oidc-fixture", version: "1.0" },
    } }),
  });
  await status(init(lastIdToken), 401);
  await status(init("mock-not-for-auvrynt"), 401);
  response = await status(init(issued.access_token), 200);
  await response.body?.cancel();
  assert.equal((await snapshot()).accessTokens[0][1].resource, resource);
  check("Auvrynt token/refresh and actual MCP initialize; Google ID and API tokens rejected");
  assert.equal((await snapshot()).accessTokens[0][1].scopePinned, true);
  const legacyParams = { ...params, client_id: legacy.client_id, redirect_uri: legacy.redirect_uris[0] };
  r = await status(form("/authorize", { ...legacyParams, owner_token: localOwner }, { accept: "application/json" }), 200);
  const legacyResult = new URL((await r.json()).redirect_url);
  assert.equal(legacyResult.origin + legacyResult.pathname, legacy.redirect_uris[0]);
  assert.equal(legacyResult.searchParams.get("iss"), origin + "/");
  const legacyGrant = await (await status(exchange(legacy, { ...redemption, code: legacyResult.searchParams.get("code"),
    redirect_uri: legacyParams.redirect_uri }), 200)).json();
  assert.ok(legacyGrant.access_token);
  await halt(); await launch(opt); // independent negative matrix with its own real route rate-limit window.
  const rejectedClaims = [
    { sub: "other-same-email-owner" }, { aud: "wrong.apps.googleusercontent.com" },
    { iss: "https://wrong.example" }, { claims: { nonce: "wrong" } },
    { exp: Math.floor(Date.now() / 1000) - 1 }, { wrongSignature: true },
    { iat: Math.floor(Date.now() / 1000) + 8 }, { iat: Math.floor(Date.now() / 1000) - 301 },
    { claims: { nbf: Math.floor(Date.now() / 1000) + 2 } },
    { claims: { azp: "wrong.apps.googleusercontent.com" } },
  ];
  for (const options of rejectedClaims) await status(cb(await upstreamStart(), options), 403);
  check("wrong Google subject (even same email), audience, issuer, nonce, expiry, signer, or authorized party rejected");
  response = await status(cb(await upstreamStart()), 303);
  response = await status(consent(cookieFrom(response), "deny"), 303);
  const denied = new URL(response.headers.get("location"));
  assert.equal(denied.origin + denied.pathname, vertex);
  assert.equal(denied.searchParams.get("error"), "access_denied");
  assert.equal(denied.searchParams.get("iss"), origin + "/");
  assert.equal(denied.searchParams.get("state"), params.state);
  assert.deepEqual([...denied.searchParams.keys()].sort(), ["error","iss","state"]);
  check("explicit deny returns OAuth error with no code");
  await halt();
  await launch();  // feature disabled again; scope pin remains in persisted per-grant records
  let state = await snapshot();
  const pinned = state.accessTokens.find(([, t]) => t.clientId === dedicated.client_id)?.[1];
  assert.deepEqual(pinned.scopes, ["auvrynt:read"]);
  const old = state.accessTokens.find(([, t]) => t.clientId === legacy.client_id)?.[1];
  assert.ok(old.scopes.includes("auvrynt:write")); // existing policy unchanged
  const refresh = (scope) => exchange(dedicated, { grant_type: "refresh_token", refresh_token: issued.refresh_token, scope, resource });
  const blocked = await status(refresh("auvrynt:write"), 400); assert.equal((await blocked.json()).error, "access_denied");
  const renewed = await (await status(refresh("auvrynt:read"), 200)).json();
  assert.equal(renewed.scope, "auvrynt:read");
  assert.ok(renewed.refresh_token);
  assert.ok((await snapshot()).refreshTokens.find(([, t]) => t.clientId === dedicated.client_id)?.[1].scopePinned);
  check("scope pin persists through restart, opt-out and refresh; legacy profile expansion unchanged");
  console.log(JSON.stringify({ pass: track.length, groups: track }));
} finally {
  await halt();
  globalThis.fetch = localFetch;
}
