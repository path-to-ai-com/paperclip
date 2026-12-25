import type { toolConnections } from "@paperclipai/db";
import type { ConnectToolApp, ToolCredentialSecretRef } from "@paperclipai/shared";
import { MCP_PROTOCOL_VERSION, mcpHttpRequestInit } from "../../mcp-http.js";
import { normalizeOauthScopes, oauthConfig, sameOAuthIssuer } from "./metadata.js";
import type { OAuthConnectionSettings, OAuthProviderEndpoints } from "./types.js";

type ConnectionRow = typeof toolConnections.$inferSelect;

const CLIENT_SECRET_PATH = "oauth.client_secret";

/**
 * The settings that make up a registered client. The discovered endpoints next
 * to them in `config.oauth` are left out on purpose: carried over, they would
 * stand in for discovery and hide that the server moved to another issuer.
 */
const OAUTH_CLIENT_SETTINGS = [
  "clientId", "clientRegistrationSource", "clientTokenEndpointAuthMethod", "clientRedirectUri",
  "clientIssuer", "clientResource", "clientCompanyId", "clientIdIssuedAt", "clientSecretExpiresAt",
] as const;

export type ReconnectOAuthClient = {
  settings: Record<string, unknown>;
  /** Set when the connection row, not a personal grant, holds the client secret. */
  connectionSecretRef: ToolCredentialSecretRef | null;
};

/**
 * The OAuth client a pasted-URL connection keeps when it is set up again at the
 * same address, or null when it needs a new one. An authorization server may
 * have granted access to exactly this client, so registering another one can
 * leave the operator unable to sign in.
 *
 * Only the client is decided here. `ensureOAuthClient` still compares its
 * issuer, resource and callback with a fresh discovery and registers again when
 * one of them moved.
 */
export function oauthClientForReconnect(
  connection: ConnectionRow,
  input: Pick<ConnectToolApp, "authMode" | "credentialValues" | "oauthClient">,
  grantSecretRefs: ToolCredentialSecretRef[],
  now: Date,
): ReconnectOAuthClient | null {
  const oauth = oauthConfig(connection);
  const clientId = typeof oauth.clientId === "string" ? oauth.clientId.trim() : "";
  if (!clientId || connection.authKind !== "oauth" || oauth.grantType === "client_credentials") return null;
  if (input.authMode && input.authMode !== "auto" && input.authMode !== "oauth") return null;
  if (Object.keys(input.credentialValues ?? {}).length > 0) return null;
  // Setup forms never receive the stored secret, so the same client ID without
  // a secret means "keep it". Anything else is a different client.
  if (input.oauthClient && (input.oauthClient.clientSecret || input.oauthClient.clientId.trim() !== clientId)) return null;

  const isSecretRef = (ref: ToolCredentialSecretRef) => ref.configPath === CLIENT_SECRET_PATH;
  const connectionSecretRef = connection.credentialSecretRefs.find(isSecretRef) ?? null;
  const hasSecret = Boolean(connectionSecretRef) || grantSecretRefs.some(isSecretRef);
  const method = oauth.clientTokenEndpointAuthMethod;
  // Removing a connection deletes its secrets. A confidential client is useless without its own.
  const lostSecret = !hasSecret && (
    method === "client_secret_basic" || method === "client_secret_post"
    || (connection.status === "archived" && method !== "none")
  );
  // RFC 7591: seconds since the epoch, 0 for a secret that never expires.
  const expiresAt = oauth.clientSecretExpiresAt;
  const expiredSecret = typeof expiresAt === "number" && expiresAt > 0 && expiresAt * 1000 <= now.getTime();
  if (lostSecret || expiredSecret) return null;

  const paperclipRegistered = oauth.clientRegistrationSource === "dcr" || oauth.clientRegistrationSource === "cimd";
  if (input.oauthClient && !hasSecret && !paperclipRegistered) {
    // The operator confirmed a public client by hand. There is no secret to
    // protect, so it may be used with whatever server discovery finds now.
    return {
      settings: { clientId, clientRegistrationSource: "manual", clientCompanyId: connection.companyId },
      connectionSecretRef: null,
    };
  }
  const settings = Object.fromEntries(
    OAUTH_CLIENT_SETTINGS.filter((key) => oauth[key] !== undefined).map((key) => [key, oauth[key]]),
  );
  // Clients stored before the binding was recorded belong to the server they were used with.
  settings.clientIssuer ??= oauth.issuer ?? null;
  settings.clientResource ??= oauth.resource ?? null;
  return { settings, connectionSecretRef };
}

type SignInCheckDependencies = {
  assertRemoteEndpointAllowed: (config: Record<string, unknown>) => Promise<string>;
  requestRemoteHttpEndpoint: (url: URL, init: RequestInit) => Promise<Response>;
  discoverOAuthEndpoints: (connection: OAuthConnectionSettings, challenge?: string | null) => Promise<OAuthProviderEndpoints | null>;
};

export function createUnchangedSignInCheck({ assertRemoteEndpointAllowed, requestRemoteHttpEndpoint, discoverOAuthEndpoints }: SignInCheckDependencies) {
  /**
   * Ask the server, without credentials and without writing anything, where it
   * wants Paperclip to sign in. Returns those endpoints when they are the ones
   * this connection already uses, so a new sign-in can run beside the working
   * credentials. Returns null for everything else, including a server that
   * cannot be reached: the normal setup then runs and reports the problem.
   */
  return async function unchangedSignInEndpoints(connection: ConnectionRow): Promise<OAuthProviderEndpoints | null> {
    const saved = oauthConfig(connection);
    let current: OAuthProviderEndpoints | null;
    try {
      const url = await assertRemoteEndpointAllowed(connection.config);
      const response = await requestRemoteHttpEndpoint(new URL(url), mcpHttpRequestInit(
        { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION },
        { id: "paperclip-sign-in-check", method: "tools/list", params: {} },
      ));
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 401) return null;
      current = await discoverOAuthEndpoints(
        { companyId: connection.companyId, transport: connection.transport, ownership: connection.ownership, config: { url } },
        response.headers.get("www-authenticate"),
      );
    } catch {
      return null;
    }
    if (!current) return null;
    // Paperclip adds `offline_access` itself; it is not part of what the server asks for.
    const requestedScopes = (value: unknown) =>
      [...new Set(normalizeOauthScopes(value))].filter((scope) => scope !== "offline_access").sort().join(" ");
    const unchanged = current.authorizationUrl === saved.authorizationUrl
      && current.tokenUrl === saved.tokenUrl
      && (current.issuer ? sameOAuthIssuer(current.issuer, saved.issuer as string | null | undefined) : !saved.issuer)
      && (current.resource ?? null) === (saved.resource ?? null)
      && requestedScopes(current.scopes) === requestedScopes(saved.scopes);
    return unchanged ? current : null;
  };
}
