import type { ToolAccessMutationDb } from "../types.js";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { connectionGrants, toolConnections } from "@paperclipai/db";
import type { ToolConnection } from "@paperclipai/shared";
import { RAILWAY_SSH_SECRET_PATH } from "../../railway-ssh.js";
import { isRailwayConnection } from "../../railway.js";
import { withoutOAuthGrantRefreshLease } from "../oauth/refresh-leases.js";

/**
 * True once a shared connection holds the company's own OAuth sign-in. Agents then run on the
 * organization grant alone, so an earlier personal sign-in on the same connection, active or
 * revoked, must not be checked, finalized, or delegated in its place. GitHub is the exception:
 * its identity selection prefers a person's own grant whatever the connection's policy says.
 */
export function usesCompanySignIn(
  connection: Pick<ToolConnection, "authKind" | "credentialPolicy" | "credentialSecretRefs" | "config" | "transportConfig">,
): boolean {
  return connection.authKind === "oauth" && connection.credentialPolicy === "shared"
    && connection.config?.sourceTemplateKey !== "github" && connection.transportConfig?.sourceTemplateKey !== "github"
    && connection.credentialSecretRefs.some((ref) => ref.configPath === "oauth.access_token");
}

export function createOrganizationGrantStore(db: Db) {
  async function ensureDefaultOrganizationGrant(
    connection: typeof toolConnections.$inferSelect,
    dbClient: ToolAccessMutationDb = db,
    onMutation?: (mutation: {
      previous: typeof connectionGrants.$inferSelect | null;
      current: typeof connectionGrants.$inferSelect;
    }) => void,
    /**
     * Scope provenance from the authorization that just completed, for the callers that have
     * one. The default organization grant is created before OAuth has issued any credentials,
     * so without this the grants API reads back a shared identity whose scope has no source
     * and no over-grant warning — while the connection record carries both.
     *
     * Scope provenance includes its consent timestamp. The shared grant takes its credential lifecycle from the
     * connection, and writing `accessTokenExpiresAt` here would make an expired connection
     * look fresh to the refresh-due check and skip the reconnect prompt. The expiry and the
     * refresh lease an earlier renewal left on the grant describe the replaced tokens, so a
     * completed authorization drops both.
     */
    oauthProvenance?: {
      scopes: string[];
      scopeSource: "provider" | "requested_fallback";
      unrequestedScopes: string[];
      requestedScopes: string[];
    },
  ) {
    const providerTenantWithOauth = (
      current: (typeof connectionGrants.$inferSelect)["providerTenant"],
    ) => {
      if (!oauthProvenance) return current;
      const { accessTokenExpiresAt: _replacedExpiry, ...retainedOauth } =
        withoutOAuthGrantRefreshLease({ ...current?.oauth });
      return {
        ...(current ?? {}),
        oauth: {
          ...retainedOauth,
          scopes: oauthProvenance.scopes,
          scopeSource: oauthProvenance.scopeSource,
          unrequestedScopes: oauthProvenance.unrequestedScopes,
          requestedScopes: oauthProvenance.requestedScopes,
          consentedAt: new Date().toISOString(),
        },
      };
    };
    const [existing] = await dbClient
      .select()
      .from(connectionGrants)
      .where(
        and(
          eq(connectionGrants.companyId, connection.companyId),
          eq(connectionGrants.connectionId, connection.id),
          eq(connectionGrants.kind, "organization"),
          eq(connectionGrants.isDefault, true),
        ),
      )
      .limit(1);
    if (existing) {
      // OAuth connections create their organization grant before the browser
      // callback has issued any credentials. Reconnects can rotate those
      // credentials later as well. Keep the execution grant synchronized with
      // the connection so the gateway projects the current secrets instead of
      // sending an unauthenticated request after an apparently successful
      // setup. Reconnecting is also the explicit recovery path for a revoked
      // shared identity, so it is correct to reactivate that default grant here.
      const [updated] = await dbClient
        .update(connectionGrants)
        .set({
          credentialSecretRefs: isRailwayConnection(connection)
            ? [...connection.credentialSecretRefs, ...existing.credentialSecretRefs.filter((ref) => ref.configPath === RAILWAY_SSH_SECRET_PATH && !connection.credentialSecretRefs.some((candidate) => candidate.configPath === ref.configPath))]
            : connection.credentialSecretRefs,
          ...(oauthProvenance
            ? { providerTenant: providerTenantWithOauth(existing.providerTenant) }
            : {}),
          status: "active",
          revokedAt: null,
          revokedByAgentId: null,
          revokedByUserId: null,
          updatedAt: new Date(),
        })
        .where(eq(connectionGrants.id, existing.id))
        .returning();
      if (!updated)
        throw new Error("Failed to update default connection grant");
      onMutation?.({ previous: existing, current: updated });
      return updated;
    }
    const [created] = await dbClient
      .insert(connectionGrants)
      .values({
        companyId: connection.companyId,
        connectionId: connection.id,
        kind: "organization",
        credentialSecretRefs: connection.credentialSecretRefs,
        ...(oauthProvenance
          ? { providerTenant: providerTenantWithOauth(null) }
          : {}),
        status: "active",
        isDefault: true,
      })
      .returning();
    if (!created) throw new Error("Failed to create default connection grant");
    onMutation?.({ previous: null, current: created });
    return created;
  }
  return ensureDefaultOrganizationGrant;
}
