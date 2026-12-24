import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { recordCheckoutOrigin, returnIssueToReviewAfterRun } from "../services/review-return.js";
import { startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("returnIssueToReviewAfterRun", () => {
  let db: Db;
  let tempDb: EmbeddedPostgresTestDatabase | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-review-return-");
    db = createDb(tempDb.connectionString);
  }, 120_000);
  afterAll(async () => { await tempDb?.cleanup(); });

  async function finishedRun(overrides: {
    run?: Partial<typeof heartbeatRuns.$inferInsert>; from?: "in_review" | "todo"; waiting?: boolean;
  } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Test", issuePrefix: `T${companyId.slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", adapterType: "claude_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Ticket", status: overrides.from ?? "in_review", assigneeAgentId: agentId });
    if (overrides.waiting !== false) {
      await db.insert(issueThreadInteractions).values({ companyId, issueId, createdByAgentId: agentId,
        kind: "request_confirmation", status: "pending", title: "Freigabe", payload: { version: 1, prompt: "Senden?" } });
    }
    const [run] = await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running",
      contextSnapshot: { issueId },
      ...overrides.run,
    }).returning();
    await issueService(db).checkout(issueId, agentId, ["in_review", "todo"], runId);
    await recordCheckoutOrigin(db, runId, {}, overrides.from ?? "in_review");
    const status = () => db.select().from(issues).where(eq(issues.id, issueId)).then(rows => rows[0]!.status);
    expect(await status()).toBe("in_progress");
    const [finished] = await db.update(heartbeatRuns)
      .set({ status: overrides.run?.status ?? "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run!.id)).returning();
    return { run: finished!, issueId, agentId, companyId, status };
  }

  it("returns the issue to review and records the change", async () => {
    const f = await finishedRun();
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, f.issueId));
    expect(rows.some(row => row.action === "issue.updated" && row.details?.source === "heartbeat.review_return")).toBe(true);
  });

  it("returns it when nothing waits there either, so the review recovery can ask", async () => {
    const f = await finishedRun({ waiting: false });
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  it("stays in progress after a run that continued from an answered card", async () => {
    const f = await finishedRun();
    await recordCheckoutOrigin(db, f.run.id, {}, "in_review", true);
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });

  it.each(["failed", "cancelled", "timed_out"])("returns it as well after a %s run", async status => {
    const f = await finishedRun({ run: { status } });
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  it("stays in progress while a retry of the run is scheduled", async () => {
    const f = await finishedRun({ run: { status: "failed" } });
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status: "scheduled_retry",
      retryOfRunId: f.run.id, contextSnapshot: { issueId: f.issueId } });
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });

  it("knows the origin in a follow-up run that found the issue in progress", async () => {
    const f = await finishedRun({ run: { status: "failed" } });
    const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", contextSnapshot: { issueId: f.issueId } }).returning();
    await recordCheckoutOrigin(db, next!.id, {}, "in_progress");
    await db.update(issues).set({ executionRunId: next!.id, checkoutRunId: next!.id }).where(eq(issues.id, f.issueId));
    expect(await returnIssueToReviewAfterRun(db, next!)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  // Wie die Route nach einem PATCH mit status in_progress, auch wenn er nichts ändert.
  async function placeInProgress(f: Awaited<ReturnType<typeof finishedRun>>, createdAt = new Date(), monitor = true) {
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.agentId,
      action: "issue.updated", entityType: "issue", entityId: f.issueId, details: { status: "in_progress" }, createdAt });
    if (monitor) {
      await db.update(issues).set({ monitorNextCheckAt: new Date(Date.now() + 86_400_000) }).where(eq(issues.id, f.issueId));
    }
  }

  it.each(["succeeded", "failed"])("keeps monitoring that was set during a %s run", async status => {
    const f = await finishedRun({ waiting: false, run: { status } });
    await placeInProgress(f);
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });

  it("keeps monitoring after a later run that only looked again", async () => {
    const f = await finishedRun({ waiting: false });
    await placeInProgress(f);
    const [next] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "succeeded", contextSnapshot: { issueId: f.issueId } }).returning();
    await db.update(issues).set({ executionRunId: next!.id, checkoutRunId: next!.id }).where(eq(issues.id, f.issueId));
    expect(await returnIssueToReviewAfterRun(db, next!)).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });

  it("returns it to review while a card is open, even with a monitor", async () => {
    const f = await finishedRun();
    await placeInProgress(f);
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  it("returns it when in_progress was set without a monitor", async () => {
    const f = await finishedRun({ waiting: false });
    await placeInProgress(f, new Date(), false);
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  it("returns it when in_progress was set before it went to review", async () => {
    const f = await finishedRun({ waiting: false });
    await placeInProgress(f, new Date(Date.now() - 3_600_000));
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(true);
    expect(await f.status()).toBe("in_review");
  });

  it.each(["done", "blocked", "todo", "in_review"] as const)("keeps the status %s set during the run", async status => {
    const f = await finishedRun();
    await db.update(issues).set({ status }).where(eq(issues.id, f.issueId));
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(false);
    expect(await f.status()).toBe(status);
  });

  it("leaves an issue another run has taken over", async () => {
    const f = await finishedRun();
    expect(await returnIssueToReviewAfterRun(db, { ...f.run, id: randomUUID() })).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });

  it.each([
    { name: "a native run", overrides: { run: { runtimeMode: "native" } } },
    { name: "a run that did not start from review", overrides: { from: "todo" as const } },
    { name: "a failed run with nothing waiting in review", overrides: { waiting: false, run: { status: "failed" } } },
  ])("does not touch the issue after $name", async ({ overrides }) => {
    const f = await finishedRun(overrides);
    expect(await returnIssueToReviewAfterRun(db, f.run)).toBe(false);
    expect(await f.status()).toBe("in_progress");
  });
});
