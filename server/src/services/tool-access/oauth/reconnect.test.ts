import { describe, expect, it } from "vitest";
import type { toolConnections } from "@paperclipai/db";
import { oauthClientForReconnect } from "./reconnect.js";

type Connection = typeof toolConnections.$inferSelect;

const NOW = new Date("2026-12-25T12:00:00Z");
const secretRef = { secretId: "secret-1", versionSelector: "latest" as const, configPath: "oauth.client_secret" };
const publicClient = {
  clientId: "client-1", clientRegistrationSource: "dcr", clientTokenEndpointAuthMethod: "none",
  clientRedirectUri: "https://paperclip.example.test/callback", clientIssuer: "https://auth.example.test",
  clientResource: "https://mcp.example.test/mcp", clientCompanyId: "company-1",
};
const confidentialClient = { ...publicClient, clientTokenEndpointAuthMethod: "client_secret_basic" };

function connection(oauth: Record<string, unknown>, row: Partial<Connection> = {}): Connection {
  return {
    id: "connection-1", companyId: "company-1", status: "active", authKind: "oauth",
    config: { url: "https://mcp.example.test/mcp", oauth }, credentialSecretRefs: [], ...row,
  } as unknown as Connection;
}

describe("OAuth client of a reconnected custom server", () => {
  it("keeps the client but not the endpoints it was discovered with", () => {
    const oauth = { ...publicClient, authorizationUrl: "https://auth.example.test/authorize", tokenUrl: "https://auth.example.test/token", scopes: ["read"] };
    expect(oauthClientForReconnect(connection(oauth), {}, [], NOW)).toEqual({ settings: publicClient, connectionSecretRef: null });
  });

  it("binds a client stored before bindings were recorded to the server it was used with", () => {
    const { clientIssuer, clientResource, ...unbound } = publicClient;
    expect(oauthClientForReconnect(connection({ ...unbound, issuer: clientIssuer, resource: clientResource }), {}, [], NOW)?.settings)
      .toEqual(publicClient);
  });

  it("carries the secret of a confidential client where it is stored", () => {
    expect(oauthClientForReconnect(connection(confidentialClient, { credentialSecretRefs: [secretRef] }), {}, [], NOW)?.connectionSecretRef).toEqual(secretRef);
    expect(oauthClientForReconnect(connection(confidentialClient), {}, [secretRef], NOW)).toEqual({ settings: confidentialClient, connectionSecretRef: null });
  });

  it("lets a public client the operator confirmed again move to another server", () => {
    const manual = { ...publicClient, clientRegistrationSource: "manual" };
    expect(oauthClientForReconnect(connection(manual), { oauthClient: { clientId: "client-1" } }, [], NOW)?.settings)
      .toEqual({ clientId: "client-1", clientRegistrationSource: "manual", clientCompanyId: "company-1" });
  });

  it.each([
    ["another way to authenticate", connection(publicClient), { authMode: "bearer" as const }],
    ["new header credentials", connection(publicClient), { credentialValues: { "headers.X-Key": "value" } }],
    ["another client ID", connection(publicClient), { oauthClient: { clientId: "client-2" } }],
    ["a new client secret", connection(publicClient), { oauthClient: { clientId: "client-1", clientSecret: "new" } }],
    ["a machine sign-in", connection({ ...publicClient, grantType: "client_credentials" }), {}],
    ["a lost client secret", connection(confidentialClient), {}],
    ["a removed connection whose client may have had a secret", connection({ clientId: "client-1" }, { status: "archived" }), {}],
    ["an expired client secret", connection({ ...confidentialClient, clientSecretExpiresAt: NOW.getTime() / 1000 }, { credentialSecretRefs: [secretRef] }), {}],
  ])("does not keep the client for %s", (_case, saved, input) => {
    expect(oauthClientForReconnect(saved, input, [], NOW)).toBeNull();
  });
});
