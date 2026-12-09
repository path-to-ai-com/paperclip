import { agentWakeupRequests, type Db } from '@paperclipai/db';
import { and, desc, eq, isNotNull, ne, or, inArray, sql } from 'drizzle-orm';

type WakeIdentity = {
  pluginId: string; companyId: string; issueId: string; agentId: string;
  idempotencyKey?: string | null; expectedAssigneeAgentId?: string | null;
};

/** Ein verlorener RPC-Beleg darf denselben Plugin-Auftrag nicht erneut wecken. */
export async function deliverPluginIssueWakeup(
  db: Db, identity: WakeIdentity, dispatch: () => Promise<{ id: string } | null>,
): Promise<{ id: string } | null> {
  if (identity.expectedAssigneeAgentId && identity.expectedAssigneeAgentId !== identity.agentId) throw new Error('plugin_wakeup_assignee_changed');
  if (!identity.idempotencyKey) return dispatch();
  return db.transaction(async tx => {
    // Der Lock lebt bis zum Ende des nativen Dispatch. Parallele Aufrufe und
    // ein Neustart lesen danach denselben bereits festgeschriebenen Beleg.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`plugin-wakeup:${identity.pluginId}:${identity.companyId}:${identity.idempotencyKey}`},0))`);
    const [prior] = await tx.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, identity.companyId),
      eq(agentWakeupRequests.requestedByActorType, 'system'),
      eq(agentWakeupRequests.requestedByActorId, identity.pluginId),
      eq(agentWakeupRequests.source, 'assignment'),
      eq(agentWakeupRequests.idempotencyKey, identity.idempotencyKey!),
      or(isNotNull(agentWakeupRequests.runId), inArray(agentWakeupRequests.status, ['deferred_issue_execution', 'queued'])),
      ...(identity.expectedAssigneeAgentId ? [ne(agentWakeupRequests.status, 'coalesced')] : []),
    )).orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
    if (prior) {
      if (prior.agentId !== identity.agentId || prior.payload?.issueId !== identity.issueId) {
        throw new Error('plugin_wakeup_request_conflict');
      }
      // Ein nativ zurückgestellter Auftrag besitzt noch keinen Run. Er bleibt
      // derselbe dauerhafte Auftrag; nicht erneut dispatchen oder quittieren.
      return prior.runId ? { id: prior.runId } : null;
    }
    return dispatch();
  });
}
