import { createOAuthMetadata, mcpAuthRouter, type AuthRouterOptions } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { Express } from "express";

/**
 * Serve OAuth discovery metadata at the well-known URLs MCP clients probe.
 *
 * Some clients (notably Gemini) request the root RFC 9728 protected-resource
 * document and the OpenID discovery document even though the resource is
 * mounted at `/mcp`. Rewrite those root paths to the documents the SDK router
 * already publishes. This only advertises metadata; `/mcp` still requires a
 * bearer token.
 *
 * The rewrite runs at the app level (not inside a mounted middleware) so
 * Express keeps the rewritten URL for the metadata router.
 */
export function mountMcpOAuthRoutes(app: Express, options: AuthRouterOptions, responseIssuer?: string): void {
  const metadata = responseIssuer ? createOAuthMetadata(options) : undefined;
  if (metadata && responseIssuer !== metadata.issuer) {
    throw new Error("RFC 9207 issuer must match OAuth discovery");
  }
  const authPath = metadata && new URL(metadata.authorization_endpoint).pathname.toLowerCase();
  app.use((req, res, next) => {
    if (req.path === "/.well-known/openid-configuration") {
      req.url = "/.well-known/oauth-authorization-server";
    } else if (req.path === "/.well-known/oauth-protected-resource") {
      req.url = "/.well-known/oauth-protected-resource/mcp";
    }
    const path = req.path.toLowerCase().replace(/\/$/, "");
    if (responseIssuer && path === "/.well-known/oauth-authorization-server") {
      const json = res.json.bind(res);
      res.json = (body) => json(
        body?.issuer === responseIssuer ? { ...body, authorization_response_iss_parameter_supported: true } : body,
      );
    }
    if (responseIssuer && authPath && path === authPath.replace(/\/$/, "")) {
      // The SDK only redirects after its existing client and callback validation.
      // Decorate its response, never redirect a request ourselves.
      const redirect = res.redirect.bind(res);
      res.redirect = ((statusOrUrl: number | string, location?: string) => {
        const url = new URL(typeof statusOrUrl === "string" ? statusOrUrl : location!);
        url.searchParams.set("iss", responseIssuer);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        redirect(req.method === "POST" ? 303 : typeof statusOrUrl === "number" ? statusOrUrl : 302, url.href);
      }) as typeof res.redirect;
    }
    next();
  });
  app.use(mcpAuthRouter(options));
}
