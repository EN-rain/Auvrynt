import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import type { AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";

export const GOOGLE_OWNER_ROUTE = "/oauth/owner/google";
export const GEMINI_CALLBACK = "https://vertexaisearch.cloud.google.com/oauth-redirect";
const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const COOKIE = "__Host-auvrynt-google-owner";
const TTL = 5 * 60 * 1000;
const MAX_ACTIVE = 32;
const opaque = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("base64url");

export interface GoogleOwnerLoginConfig {
  clientId: string;
  googleClientId: string;
  googleClientSecret: string;
  googleSubject: string;
  origin: string;
  scopes: readonly string[];
}

export type GoogleOwnerApproval = { clientId: string; params: AuthorizationParams };
type Pending = {
  approval: GoogleOwnerApproval;
  cookieHash: string;
  nonce: string;
  verifier: string;
  expires: number;
};
type Review = { approval: GoogleOwnerApproval; expires: number };

export class GoogleOwnerLogin {
  private readonly pending = new Map<string, Pending>();
  private readonly reviews = new Map<string, Review>();

  constructor(
    readonly config: GoogleOwnerLoginConfig,
    private readonly request: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  accepts(params: AuthorizationParams): boolean {
    return params.redirectUri === GEMINI_CALLBACK &&
      typeof params.state === "string" && params.state.length > 0 && params.state.length <= 512 &&
      /^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge) &&
      Boolean(params.resource) &&
      Boolean(params.scopes?.length) &&
      params.scopes!.every((scope) => this.config.scopes.includes(scope));
  }

  private trim(): void {
    for (const map of [this.pending, this.reviews]) {
      for (const [key, record] of map) if (record.expires <= this.clock()) map.delete(key);
    }
  }

  private readCookie(req: Request): string | undefined {
    const found = (req.headers.cookie ?? "").split(";").map((item) => item.trim())
      .filter((item) => item.startsWith(COOKIE + "="));
    if (found.length !== 1) return undefined;
    const value = found[0].slice(COOKIE.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  private writeCookie(res: Response, value?: string, maxAge = 300): void {
    res.cookie(COOKIE, value ?? "", { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: (value ? maxAge : 0) * 1000 });
  }

  sameOrigin(req: Request): boolean {
    return req.get("origin") === this.config.origin;
  }

  start(approval: GoogleOwnerApproval, res: Response): void {
    this.trim();
    if (this.pending.size + this.reviews.size >= MAX_ACTIVE) throw new Error("unavailable");
    const state = opaque();
    const cookie = opaque();
    const nonce = opaque();
    const verifier = opaque();
    this.pending.set(hash(state), {
      approval: { ...approval, params: { ...approval.params, scopes: [...approval.params.scopes!] } },
      cookieHash: hash(cookie), nonce, verifier, expires: this.clock() + TTL,
    });
    this.writeCookie(res, cookie);
    const url = new URL(GOOGLE_AUTHORIZE);
    url.search = new URLSearchParams({
      client_id: this.config.googleClientId,
      redirect_uri: this.config.origin + GOOGLE_OWNER_ROUTE + "/callback",
      response_type: "code", scope: "openid email", state, nonce,
      code_challenge: hash(verifier), code_challenge_method: "S256",
    }).toString();
    // This is an outbound OAuth authorization request to Google, not an
    // Auvrynt authorization response to the MCP client. The mounted RFC 9207
    // redirect decorator belongs to the latter only. The caller already
    // applies the same no-store / no-referrer response headers.
    res.status(303).location(url.href).end();
  }

  async finish(req: Request, res: Response): Promise<void> {
    this.trim();
    const state = req.query.state;
    const cookie = this.readCookie(req);
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state) || !cookie) throw new Error("invalid state");
    const key = hash(state);
    const pending = this.pending.get(key);
    if (!pending || hash(cookie) !== pending.cookieHash) throw new Error("invalid state");
    // Only a browser-bound callback can consume state; consume before awaiting any network.
    this.pending.delete(key);
    const code = req.query.code;
    if (req.query.error !== undefined || typeof code !== "string" || !code || code.length > 2048) {
      throw new Error("identity not verified");
    }

    const response = await this.request(GOOGLE_TOKEN, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        code, code_verifier: pending.verifier, grant_type: "authorization_code",
        redirect_uri: this.config.origin + GOOGLE_OWNER_ROUTE + "/callback",
        client_id: this.config.googleClientId, client_secret: this.config.googleClientSecret,
      }),
    });
    if (!response.ok) throw new Error("identity not verified");
    const result = await response.json() as { id_token?: unknown };
    if (typeof result.id_token !== "string" || result.id_token.length > 8192) throw new Error("identity not verified");
    const keys = await this.request(GOOGLE_JWKS, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!keys.ok) throw new Error("identity not verified");
    const verifyAt = new Date(this.clock());
    const { payload } = await jwtVerify(result.id_token, createLocalJWKSet(await keys.json() as JSONWebKeySet), {
      algorithms: ["RS256"], issuer: GOOGLE_ISSUERS, audience: this.config.googleClientId,
      requiredClaims: ["sub", "nonce", "iat", "exp"], currentDate: verifyAt,
    });
    // Only Google-issued iat gets five seconds of bounded skew. JOSE still
    // validates exp/nbf with zero tolerance and no session lifetime changes.
    const nowSec = Math.floor(verifyAt.getTime() / 1000);
    if (typeof payload.iat !== "number" || !Number.isSafeInteger(payload.iat) ||
        payload.iat > nowSec + 5 || payload.iat < nowSec - 300) throw new Error("identity not verified");
    // Reject multi-audience tokens, other authorized parties, and even a matching email with another subject.
    if (payload.aud !== this.config.googleClientId || payload.sub !== this.config.googleSubject ||
        payload.nonce !== pending.nonce || (payload.azp !== undefined && payload.azp !== this.config.googleClientId) ||
        this.clock() >= pending.expires || this.pending.size + this.reviews.size >= MAX_ACTIVE) {
      throw new Error("identity not verified");
    }
    const receipt = opaque();
    const maxAge = Math.floor((pending.expires - this.clock()) / 1000);
    if (maxAge <= 0) throw new Error("identity not verified");
    this.reviews.set(hash(receipt), { approval: pending.approval, expires: pending.expires });
    this.writeCookie(res, receipt, maxAge);
    // ID token, Google API tokens, code and Google state never enter HTML/storage/logs.
    res.redirect(303, GOOGLE_OWNER_ROUTE + "/review");
  }

  review(req: Request, res: Response, take: boolean): GoogleOwnerApproval | undefined {
    this.trim();
    const cookie = this.readCookie(req);
    if (!cookie) return undefined;
    const key = hash(cookie);
    const result = this.reviews.get(key);
    if (!result) return undefined;
    if (take) {
      this.reviews.delete(key);
      this.writeCookie(res);
    }
    return result.approval;
  }
}
