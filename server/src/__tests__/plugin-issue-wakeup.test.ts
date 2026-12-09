import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentWakeupRequests, agents, companies, createDb, applyPendingMigrations, closeRegisteredClients, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from '@paperclipai/db';
import { deliverPluginIssueWakeup } from '../services/plugin-issue-wakeup.js';
const external = process.env.PLUGIN_WAKEUP_TEST_DATABASE_URL;
if (external) {
  const target = new URL(external);
  if (target.hostname !== '127.0.0.1' || target.port !== '25437' || target.pathname !== '/cockpit_continuation_test') throw Error('Dedicated local test database required');
}
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
suite('durable plugin issue wakeup', () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string; let agentId: string;
  beforeAll(async () => {
    if (external) {
      await applyPendingMigrations(external);
      temp = { connectionString: external, cleanup: () => closeRegisteredClients(external) } as typeof temp;
    } else temp = await startEmbeddedPostgresTestDatabase('cockpit-continuation-test-');
    db = createDb(temp.connectionString);
    companyId = (await db.insert(companies).values({ name: 'Synthetic continuation test', issuePrefix: `C${randomUUID().slice(0,5).toUpperCase()}` }).returning())[0]!.id;
    agentId = (await db.insert(agents).values({ companyId, name: 'Synthetic agent', role: 'engineer', adapterType: 'process' }).returning())[0]!.id;
  }, 30_000);
  afterAll(async () => {
    if (db && companyId) {
      await db.delete(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
      await db.delete(agents).where(eq(agents.companyId, companyId));
      await db.delete(companies).where(eq(companies.id, companyId));
    }
    await temp?.cleanup();
  });
  function fixture() {
    const identity = { pluginId: randomUUID(), companyId, agentId, issueId: randomUUID(), idempotencyKey: `cockpit:${randomUUID()}:1` };
    let effects = 0;
    const dispatch = async () => {
      effects++; const id = randomUUID();
      await db.insert(agentWakeupRequests).values({ companyId, agentId, source: 'assignment', status: 'queued', requestedByActorType: 'system', requestedByActorId: identity.pluginId, idempotencyKey: identity.idempotencyKey, payload: { issueId: identity.issueId }, runId: id });
      return { id };
    };
    return { identity, dispatch, effects: () => effects };
  }
  it('serializes concurrent retries against the actual Postgres receipt', async () => {
    const f = fixture();
    const runs = await Promise.all(Array.from({ length: 6 }, () => deliverPluginIssueWakeup(db, f.identity, f.dispatch)));
    expect(f.effects()).toBe(1); expect(new Set(runs.map(run => run?.id)).size).toBe(1);
  });
  it('recovers a lost response with a fresh database connection after restart', async () => {
    const f = fixture(); const original = await deliverPluginIssueWakeup(db, f.identity, f.dispatch);
    const afterRestart = createDb(temp.connectionString);
    expect(await deliverPluginIssueWakeup(afterRestart, f.identity, f.dispatch)).toEqual(original); expect(f.effects()).toBe(1);
  });
  it('holds a committed dispatch even if its response was lost before the lock transaction committed', async () => {
    const f = fixture();
    await expect(deliverPluginIssueWakeup(db, f.identity, async () => { await f.dispatch(); throw Error('response_lost'); })).rejects.toThrow('response_lost');
    expect((await deliverPluginIssueWakeup(db, f.identity, f.dispatch))?.id).toBeTruthy(); expect(f.effects()).toBe(1);
  });
  it('does not reuse one request for another issue or agent', async () => {
    const f = fixture(); await deliverPluginIssueWakeup(db, f.identity, f.dispatch);
    await expect(deliverPluginIssueWakeup(db, { ...f.identity, issueId: randomUUID() }, f.dispatch)).rejects.toThrow('plugin_wakeup_request_conflict');
    await expect(deliverPluginIssueWakeup(db, { ...f.identity, agentId: randomUUID() }, f.dispatch)).rejects.toThrow('plugin_wakeup_request_conflict'); expect(f.effects()).toBe(1);
  });
  it('does not wake a newly assigned agent outside the registered binding', async () => {
    const f = fixture();
    await expect(deliverPluginIssueWakeup(db, { ...f.identity, expectedAssigneeAgentId: randomUUID() }, f.dispatch)).rejects.toThrow('plugin_wakeup_assignee_changed');
    expect(f.effects()).toBe(0);
  });
  it('keeps different plugins independent', async () => {
    const f = fixture(); await deliverPluginIssueWakeup(db, f.identity, f.dispatch);
    let dispatched = false;
    await deliverPluginIssueWakeup(db, { ...f.identity, pluginId: randomUUID() }, async () => { dispatched = true; return { id: randomUUID() }; });
    expect(dispatched).toBe(true);
  });
  it('retries a request that failed before producing a durable effect', async () => {
    const f = fixture();
    await expect(deliverPluginIssueWakeup(db, f.identity, async () => { throw Error('not_admitted'); })).rejects.toThrow('not_admitted');
    expect((await deliverPluginIssueWakeup(db, f.identity, f.dispatch))?.id).toBeTruthy(); expect(f.effects()).toBe(1);
  });
});
