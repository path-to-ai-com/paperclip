import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { authUsers, companies, companyMemberships, companySkillSources, createDb, instanceUserRoles, projects, projectWorkspaces, type SkillPackageRestoreRecipe } from '@paperclipai/db';
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from './helpers/embedded-postgres.js';
import { githubFixture } from './helpers/github-skills.js';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), snapshot: vi.fn() }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const execFile = (file: string, ...rest: unknown[]) => file === 'gh' ? mocks.execFile(file, ...rest) : (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest);
  return { ...actual, default: { ...actual, execFile }, execFile };
});
vi.mock('../services/skill-source-git-snapshot.js', () => ({ openGitSkillSnapshot: mocks.snapshot }));
import { gitHubRepositoryName, hostGitHubToken, hostLoginRepositories, mayUseHostLogin } from '../services/skill-source-host-login.js';
import { enqueueProjectSkillSource } from '../services/project-skill-source-bindings.js';
import { withSkillActor } from '../services/skill-access.js';
import { skillPackageRecoveryReader } from '../services/skill-package-recovery.js';
import { skillSourceService, type SkillSourceContext } from '../services/skill-sources.js';
import { skillSourceSyncService } from '../services/skill-source-sync.js';

const answerGh = (error: Error | null, stdout: string) => mocks.execFile.mockImplementation((_file, _args, _options, done) => done(error, stdout, 'sensitive gh text'));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe('GitHub login of the server', () => {
  it('accepts exact repositories only', () => {
    expect([...hostLoginRepositories('Acme/Internal, acme/shop\n acme/* acme https://github.com/acme/x')]).toEqual(['acme/internal', 'acme/shop']);
    expect(hostLoginRepositories('').size).toBe(0);
    expect(gitHubRepositoryName('/repos/Acme/Internal/commits/main')).toBe('acme/internal');
    expect(gitHubRepositoryName('https://github.com/acme/internal.git')).toBe('acme/internal');
    expect(gitHubRepositoryName('/repos/acme/internal/../other')).toBe('acme/other');
    expect(gitHubRepositoryName('https://evil.test/acme/internal')).toBeNull();
    expect(gitHubRepositoryName('/repos/../user')).toBeNull();
  });
  it('is open to an unrestricted instance admin only', () => {
    const allowed = (actor: Record<string, unknown>) => mayUseHostLogin(actor as Parameters<typeof mayUseHostLogin>[0]);
    expect(allowed({ type: 'board', userId: 'admin', source: 'session', isInstanceAdmin: true })).toBe(true);
    expect(allowed({ type: 'board', userId: 'admin', source: 'board_key', isInstanceAdmin: false })).toBe(false);
    expect(allowed({ type: 'board', userId: 'member', source: 'session' })).toBe(false);
    expect(allowed({ type: 'agent', agentId: 'agent', companyId: 'company', isInstanceAdmin: true })).toBe(false);
    expect(allowed({ type: 'none' })).toBe(false);
  });
  it('asks gh for its stored login without passing on other tokens, and hides its output on failure', async () => {
    vi.stubEnv('GH_TOKEN', 'run-token'); vi.stubEnv('GITHUB_TOKEN', 'other-token');
    answerGh(null, 'stored-token\n');
    expect(await hostGitHubToken()).toBe('stored-token');
    expect(Object.keys(mocks.execFile.mock.calls[0]![2].env).sort()).toEqual(['GH_CONFIG_DIR', 'HOME', 'PATH', 'XDG_CONFIG_HOME']);
    answerGh(new Error('sensitive gh text'), '');
    await expect(hostGitHubToken()).rejects.toThrow('The GitHub login of the server is unavailable. Installed skills were kept.');
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)('skill sources with the GitHub login of the server', () => {
  let testDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>, home: string;
  const oldHome = process.env.PAPERCLIP_HOME;
  const files = { 'one/SKILL.md': '---\nname: one\ndescription: Test workflow\n---\nFollow the workflow.\n' };
  const seed: SkillSourceContext = { actor: { type: 'system' }, setup: { userId: null, localTrusted: true }, read: () => githubFixture(files), authorize: async () => {}, audit: async () => {} };
  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase('paperclip-host-login-');
    db = createDb(testDb.connectionString, { maxConnections: 4 });
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'paperclip-host-login-'));
    process.env.PAPERCLIP_HOME = home;
  }, 120_000);
  afterAll(async () => {
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    await db?.$client.end(); await testDb?.cleanup(); await fs.rm(home, { recursive: true, force: true });
  });

  async function person(companyId: string, admin = false) {
    const id = randomUUID();
    await db.insert(authUsers).values({ id, name: 'Person', email: `${id}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalType: 'user', principalId: id, status: 'active', membershipRole: 'owner' });
    if (admin) await db.insert(instanceUserRoles).values({ userId: id, role: 'instance_admin' });
    return id;
  }
  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: 'Host login', issuePrefix: `H${id.slice(0, 4).toUpperCase()}` });
    return id;
  }
  /** A source whose saved connection no longer exists, as after an expired personal grant. */
  async function dueSource(companyId: string) {
    const created = await skillSourceService(db).create(companyId, { repositoryUrl: 'https://github.com/acme/skills', trackingRef: 'main', commitSha: 'a'.repeat(40), selectedPaths: ['one/SKILL.md'] }, seed);
    await db.update(companySkillSources).set({ connectionId: randomUUID(), refreshGrantId: randomUUID(), refreshUserId: await person(companyId), refreshLocalTrusted: false, automaticUpdates: true, nextSyncAt: new Date(0) })
      .where(eq(companySkillSources.id, created.source.id));
    return created.source.id;
  }
  const saved = async (id: string) => (await db.select().from(companySkillSources).where(eq(companySkillSources.id, id)))[0]!;
  function stubGitHub(content = files, commit = 'a'.repeat(40)) {
    const fixture = githubFixture(content, {}, commit);
    const fetch = vi.fn(async (url: string, _init: RequestInit) => Response.json(await fixture(new URL(url).pathname)));
    vi.stubGlobal('fetch', fetch); mocks.snapshot.mockImplementation(fixture.openSnapshot); answerGh(null, 'stored-token');
    return fetch;
  }

  it('refreshes a listed source without its expired connection and leaves other sources untouched', async () => {
    const companyId = await company(), id = await dueSource(companyId), fetch = stubGitHub();
    await skillSourceSyncService(db).tick();
    expect((await saved(id)).lastError).toMatch(/connection/i);
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv('PAPERCLIP_SKILL_SOURCE_HOST_REPOS', 'acme/skills');
    await db.update(companySkillSources).set({ nextSyncAt: new Date(0) }).where(eq(companySkillSources.id, id));
    const { connectionId } = await saved(id);
    await skillSourceSyncService(db).tick();
    expect(await saved(id)).toMatchObject({ lastError: null, failureCount: 0, connectionId });
    expect(fetch.mock.calls.every(call => new Headers(call[1].headers).get('authorization') === 'Bearer stored-token')).toBe(true);
    await db.update(companies).set({ status: 'archived' }).where(eq(companies.id, companyId));
  });

  it('refreshes in the background with its own identity, not that of the request that triggered it', async () => {
    const companyId = await company(), id = await dueSource(companyId);
    // Only a new commit reaches the part of a refresh that checks who may read the source.
    stubGitHub({ 'one/SKILL.md': files['one/SKILL.md'].replace('Follow', 'Always follow') }, 'b'.repeat(40));
    vi.stubEnv('PAPERCLIP_SKILL_SOURCE_HOST_REPOS', 'acme/skills');
    await withSkillActor({ type: 'agent', agentId: randomUUID(), companyId: randomUUID(), source: 'agent_jwt' }, () => skillSourceSyncService(db).tick());
    expect(await saved(id)).toMatchObject({ lastError: null, lastScanCommit: 'b'.repeat(40) });
    await db.update(companies).set({ status: 'archived' }).where(eq(companies.id, companyId));
  });

  it('restores a stored package of an existing source without its expired connection', async () => {
    const companyId = await company(), source = await saved(await dueSource(companyId)), fetch = stubGitHub();
    const recipe = { version: 1, sourceId: source.id, repositoryId: source.repositoryId, repositoryUrl: source.repositoryUrl } as SkillPackageRestoreRecipe;
    const fullName = `/repos/${source.fullName}`;
    await expect((await skillPackageRecoveryReader(db, companyId, recipe))(fullName)).rejects.toThrow(/connection/i);
    vi.stubEnv('PAPERCLIP_SKILL_SOURCE_HOST_REPOS', 'acme/skills');
    expect(await (await skillPackageRecoveryReader(db, companyId, recipe))(fullName)).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
    await db.update(companies).set({ status: 'archived' }).where(eq(companies.id, companyId));
  });

  it('never imports a new project repository with it, not even for an instance admin', async () => {
    // A binding stores only the person. A restricted key of an admin would otherwise gain full access.
    vi.stubEnv('PAPERCLIP_SKILL_SOURCE_HOST_REPOS', 'acme/skills');
    const companyId = await company(), fetch = stubGitHub(), admin = await person(companyId, true);
    const [project] = await db.insert(projects).values({ companyId, name: 'Project' }).returning();
    const [workspace] = await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: 'Repository', repoUrl: 'https://github.com/acme/skills', defaultRef: 'main' }).returning();
    await enqueueProjectSkillSource(db, workspace!, { refreshUserId: admin, refreshAgentId: null, refreshLocalTrusted: false, connectionId: null, refreshGrantId: null });
    await skillSourceSyncService(db).tick();
    expect(fetch).toHaveBeenCalled();
    expect(fetch.mock.calls.every(call => !new Headers(call[1].headers).has('authorization'))).toBe(true);
    expect(mocks.execFile).not.toHaveBeenCalled();
  });
});
