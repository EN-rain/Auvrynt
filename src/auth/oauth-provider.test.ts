import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryOAuthClientsStore, SingleUserOAuthProvider } from "./oauth-provider.js";

function client(redirectUri: string) {
  return {
    redirect_uris: [redirectUri],
    client_name: "Test client",
    token_endpoint_auth_method: "none" as const,
    grant_types: ["authorization_code", "refresh_token"] as const,
    response_types: ["code"] as const,
  };
}

const store = new InMemoryOAuthClientsStore(["example.com"]);

assert.throws(
  () => store.registerClient(client("http://example.com/callback") as any),
  /redirect_uri is not allowed/i,
);
assert.doesNotThrow(
  () => store.registerClient(client("https://example.com/callback") as any),
);
assert.doesNotThrow(
  () => store.registerClient(client("http://127.0.0.1:9911/callback") as any),
);
assert.doesNotThrow(
  () => store.registerClient(client("http://localhost:9911/callback") as any),
);
assert.throws(
  () => store.registerClient(client("javascript:alert(1)") as any),
  /redirect_uri is not allowed/i,
);

let protectedClientId = "";
const capacityStore = new InMemoryOAuthClientsStore(
  ["example.com"],
  [],
  undefined,
  (clientId) => clientId === protectedClientId,
);
const capacityClientIds: string[] = [];
for (let index = 0; index < 1024; index++) {
  capacityClientIds.push(
    capacityStore.registerClient(client(`https://example.com/callback/${index}`) as any).client_id,
  );
}
protectedClientId = capacityClientIds[0];
const replacementClient = capacityStore.registerClient(client("https://example.com/callback/replacement") as any);
assert.ok(capacityStore.getClient(protectedClientId));
assert.equal(capacityStore.getClient(capacityClientIds[1]), undefined);
assert.ok(capacityStore.getClient(replacementClient.client_id));
assert.equal(capacityStore.allClients().length, 1024);

const stateDir = await mkdtemp(join(tmpdir(), "auvrynt-oauth-"));
try {
  const stateFile = join(stateDir, "oauth-state.json");
  const resource = new URL("https://stable.example.com/mcp");
  const config = {
    ownerToken: "test-owner-token",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 3600,
    scopes: ["auvrynt:read", "auvrynt:web"],
    allowedRedirectHosts: ["localhost"],
  };
  const first = new SingleUserOAuthProvider(config, resource, stateFile);
  const registered = (first.clientsStore as InMemoryOAuthClientsStore).registerClient(
    client("http://localhost:43119/callback") as any,
  );
  let redirect = "";
  await first.authorize(registered, {
    redirectUri: "http://localhost:43119/callback",
    codeChallenge: "test-challenge",
    scopes: ["auvrynt:read"],
    state: "test-state",
  }, {
    req: { method: "POST", body: { owner_token: config.ownerToken } },
    redirect: (_status: number, location: string) => {
      redirect = location;
    },
  } as any);
  const code = new URL(redirect).searchParams.get("code");
  assert.ok(code);
  const tokens = await first.exchangeAuthorizationCode(registered, code);

  const restarted = new SingleUserOAuthProvider(config, resource, stateFile);
  const restoredClient = await restarted.clientsStore.getClient(registered.client_id);
  assert.ok(restoredClient);
  const authInfo = await restarted.verifyAccessToken(tokens.access_token);
  assert.equal(authInfo.clientId, registered.client_id);
  assert.deepEqual(authInfo.scopes, ["auvrynt:read"]);

  assert.equal(restarted.grantScopesToExistingTokens(["auvrynt:web", "not-configured"]), 2);
  const expandedAuthInfo = await restarted.verifyAccessToken(tokens.access_token);
  assert.deepEqual(expandedAuthInfo.scopes, ["auvrynt:read", "auvrynt:web"]);
  assert.ok(tokens.refresh_token);
  const refreshed = await restarted.exchangeRefreshToken(restoredClient, tokens.refresh_token);
  assert.match(refreshed.scope ?? "", /auvrynt:web/);

  // Header-only clients (Clusy): Owner token works as Bearer without /authorize.
  const ownerBearer = await restarted.verifyAccessToken(config.ownerToken);
  assert.equal(ownerBearer.clientId, "auvrynt-owner-bearer");
  assert.deepEqual(ownerBearer.scopes, ["auvrynt:read", "auvrynt:web"]);
  await assert.rejects(() => restarted.verifyAccessToken("wrong-owner-token"));

  // Empty scopes test: clients (like Gemini) may omit scopes or submit empty string, which should fall back to configured scopes without error
  let emptyScopeRedirect = "";
  await first.authorize(registered, {
    redirectUri: "http://localhost:43119/callback",
    codeChallenge: "test-challenge-empty",
    scopes: [""],
    state: "test-state-empty",
  }, {
    req: { method: "POST", body: { owner_token: config.ownerToken } },
    redirect: (_status: number, location: string) => {
      emptyScopeRedirect = location;
    },
  } as any);
  const emptyScopeCode = new URL(emptyScopeRedirect).searchParams.get("code");
  assert.ok(emptyScopeCode);
  const emptyScopeTokens = await first.exchangeAuthorizationCode(registered, emptyScopeCode);
  const emptyScopeAuthInfo = await first.verifyAccessToken(emptyScopeTokens.access_token);
  assert.deepEqual(emptyScopeAuthInfo.scopes, config.scopes);

  // Gemini compatibility test: dynamic registration and static client with exact user redirect URI
  const geminiStore = new InMemoryOAuthClientsStore(["googleusercontent.com", "google.com"]);
  const geminiRegistered = geminiStore.registerClient(
    client("https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-109752885578851795204-mcp_auvrynt_dpdns_org") as any,
  );
  assert.ok(geminiRegistered.client_id);
  assert.deepEqual(geminiRegistered.redirect_uris, [
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-109752885578851795204-mcp_auvrynt_dpdns_org",
  ]);

  const geminiConfig = {
    ...config,
    allowedRedirectHosts: ["googleusercontent.com", "google.com", "localhost"],
    staticClients: [
      {
        clientId: "static-gemini-client",
        clientSecret: "gemini-secret-123",
        redirectUris: [
          "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-109752885578851795204-mcp_auvrynt_dpdns_org",
        ],
      },
    ],
  };
  const geminiProvider = new SingleUserOAuthProvider(geminiConfig, resource);
  const staticGemini = await geminiProvider.clientsStore.getClient("static-gemini-client");
  assert.ok(staticGemini);
  assert.equal(staticGemini.client_id, "static-gemini-client");
  assert.equal(staticGemini.client_secret, "gemini-secret-123");

  // Test JSON response on successful authorization (used by web UI for direct top-level redirect)
  let jsonResponseStatus = 0;
  let jsonResponseBody: any = null;
  await geminiProvider.authorize(staticGemini, {
    redirectUri: "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-109752885578851795204-mcp_auvrynt_dpdns_org",
    codeChallenge: "test-challenge-gemini",
    scopes: ["auvrynt:read"],
    state: "test-state-gemini",
  }, {
    req: {
      method: "POST",
      headers: { accept: "application/json" },
      body: { owner_token: config.ownerToken },
    },
    status: (s: number) => {
      jsonResponseStatus = s;
      return {
        json: (b: any) => { jsonResponseBody = b; },
      };
    },
  } as any);
  assert.equal(jsonResponseStatus, 200);
  assert.ok(jsonResponseBody?.redirect_url);
  assert.match(jsonResponseBody.redirect_url, /oauth-redirect\.googleusercontent\.com/);
  assert.match(jsonResponseBody.redirect_url, /code=/);

  // Test JSON response on invalid owner token
  let errorResponseStatus = 0;
  let errorResponseBody: any = null;
  await geminiProvider.authorize(staticGemini, {
    redirectUri: "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-109752885578851795204-mcp_auvrynt_dpdns_org",
    codeChallenge: "test-challenge-gemini-bad",
    scopes: ["auvrynt:read"],
    state: "test-state-gemini-bad",
  }, {
    req: {
      method: "POST",
      headers: { accept: "application/json" },
      body: { owner_token: "wrong-owner-token" },
    },
    status: (s: number) => {
      errorResponseStatus = s;
      return {
        json: (b: any) => { errorResponseBody = b; },
      };
    },
  } as any);
  assert.equal(errorResponseStatus, 401);
  assert.deepEqual(errorResponseBody, { error: "The owner token was not accepted." });
} finally {
  await rm(stateDir, { recursive: true, force: true });
}
