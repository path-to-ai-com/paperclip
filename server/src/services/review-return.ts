import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { issueService } from "./issues.js";

// Lokaler Patch: In Progress heißt, dass gerade ein Agent am Ticket arbeitet. Der
// Laufbeginn holt es dafür aus der Prüfung (shouldAutoCheckoutIssueForWake). Legt
// der Agent bis zum Laufende keinen Status fest, etwa weil er nur nachgesehen hat,
// ob eine Antwort da ist, geht das Ticket zurück in die Prüfung, sofern dort noch
// etwas wartet (Karte, Freigabe, Wiedervorlage). Wartet nichts mehr, bleibt es auf
// in_progress und Paperclip fragt den Agent wie sonst nach dem nächsten Schritt.
export const CHECKED_OUT_FROM_REVIEW_KEY = "paperclipCheckedOutFromReview";

const FINISHED_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

/**
 * Hält am Lauf fest, woher er das Ticket geholt hat, sofort gespeichert, damit es
 * auch einen Abbruch in der Vorbereitung übersteht. Stand das Ticket schon auf
 * in_progress, gilt weiter, was der Lauf davor festgehalten hat.
 */
export async function recordCheckoutOrigin(
  db: Db, runId: string, context: Record<string, unknown>, statusBefore: string,
) {
  if (statusBefore === "in_progress") return;
  const fromReview = statusBefore === "in_review";
  context[CHECKED_OUT_FROM_REVIEW_KEY] = fromReview;
  await db.update(heartbeatRuns).set({
    contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)
      || jsonb_build_object(${CHECKED_OUT_FROM_REVIEW_KEY}::text, ${fromReview}::boolean)`,
  }).where(eq(heartbeatRuns.id, runId));
}

/**
 * Läuft vor jeder Freigabe eines Laufs, egal ob er fertig wurde, scheiterte oder
 * gestoppt wurde. Nur solange der Lauf das Ticket noch hält, ist sicher, dass
 * niemand anderes den Status gesetzt hat; eine geplante Wiederholung hat es schon
 * übernommen und behält in_progress.
 */
export async function returnIssueToReviewAfterRun(
  db: Db, runRef: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId">,
): Promise<boolean> {
  const [run] = await db.select({
    id: heartbeatRuns.id,
    agentId: heartbeatRuns.agentId,
    status: heartbeatRuns.status,
    runtimeMode: heartbeatRuns.runtimeMode,
    issueId: sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`,
  }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runRef.id), eq(heartbeatRuns.companyId, runRef.companyId)));
  // Native Läufe legen den Status in ihrem eigenen Abschluss fest.
  if (!run?.issueId || run.runtimeMode === "native" || !FINISHED_STATUSES.has(run.status)) return false;

  const publications: ActivityPublication[] = [];
  const returned = await db.transaction(async (tx) => {
    const [issue] = await tx.select().from(issues)
      .where(and(sql`${issues.id}::text = ${run.issueId}`, eq(issues.companyId, runRef.companyId),
        eq(issues.status, "in_progress"), eq(issues.executionRunId, run.id),
        eq(issues.assigneeAgentId, run.agentId)))
      .for("update");
    if (!issue || issue.conversationAgentId) return false;

    const [origin] = await tx.select({
      fromReview: sql<boolean>`(${heartbeatRuns.contextSnapshot}->>${CHECKED_OUT_FROM_REVIEW_KEY}::text) = 'true'`,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId),
      sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issue.id}::text`,
      sql`${heartbeatRuns.contextSnapshot} ? ${CHECKED_OUT_FROM_REVIEW_KEY}::text`,
    )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    if (!origin?.fromReview) return false;

    const [successor] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.retryOfRunId, run.id),
      inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
    )).limit(1);
    if (successor) return false;

    const service = issueService(tx as unknown as Db);
    // Die Zeile wird mitgegeben: gespeichert steht das Ticket noch auf in_progress.
    const asReview = { ...issue, status: "in_review", externalConversationState: null };
    const attention = await service.listReviewAttention(
      issue.companyId, [asReview], tx, { preloaded: { reviewIssues: [asReview] } },
    );
    if (attention.get(issue.id)?.state !== "covered") return false;

    const updated = await service.update(issue.id, { status: "in_review" }, tx, publications);
    if (!updated) return false;
    const { publication } = await persistActivity(tx as unknown as Db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "heartbeat",
      agentId: run.agentId,
      runId: run.id,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      issueId: issue.id,
      details: {
        status: "in_review",
        source: "heartbeat.review_return",
        _previous: { status: "in_progress" },
      },
    });
    publications.push(publication);
    return true;
  });
  for (const publication of publications) publishActivity(publication);
  return returned;
}
