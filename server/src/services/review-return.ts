import { and, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { activityLog, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { persistActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { issueService } from "./issues.js";

// Lokaler Patch: In Progress heißt, dass gerade ein Agent am Ticket arbeitet. Der
// Laufbeginn holt es dafür aus der Prüfung (shouldAutoCheckoutIssueForWake). Legt
// der Agent bis zum Laufende keinen Status fest, etwa weil er nur nachgesehen hat,
// ob eine Antwort da ist, geht das Ticket dorthin zurück. Prüft es dort niemand mehr,
// fragt Paperclip den Agent wie sonst (issue_review_path_lost). Ausnahme: Hat jemand
// das Ticket seitdem ausdrücklich auf in_progress gesetzt und ist eine Wiedervorlage
// geplant, wartet es auf die Marke oder einen Termin und bleibt „Monitoring“.
export const CHECKED_OUT_FROM_REVIEW_KEY = "paperclipCheckedOutFromReview";

const FINISHED_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];

// Ein eingeplanter oder laufender Lauf ist kein Warten: dort geht die Arbeit weiter.
const WORK_PATHS = new Set(["active_run", "queued_wake", "recovery"]);

/**
 * Hält am Lauf fest, woher er das Ticket geholt hat, sofort gespeichert, damit es
 * auch einen Abbruch in der Vorbereitung übersteht. Stand das Ticket schon auf
 * in_progress, gilt weiter, was der Lauf davor festgehalten hat.
 */
export async function recordCheckoutOrigin(
  db: Db, runId: string, context: Record<string, unknown>, statusBefore: string,
  answeredInteraction = false,
) {
  if (statusBefore === "in_progress") return;
  // Eine beantwortete Karte ist der Auftrag weiterzuarbeiten, kein Nachsehen.
  const fromReview = statusBefore === "in_review" && !answeredInteraction;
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
  const heldByRun = and(
    eq(issues.companyId, runRef.companyId),
    eq(issues.executionRunId, runRef.id),
    eq(issues.status, "in_progress"),
    eq(issues.assigneeAgentId, heartbeatRuns.agentId),
    isNull(issues.conversationAgentId),
    inArray(heartbeatRuns.status, FINISHED_STATUSES),
    // Native Läufe legen den Status in ihrem eigenen Abschluss fest.
    ne(heartbeatRuns.runtimeMode, "native"),
  );
  const [candidate] = await db.select({
    issue: { id: issues.id, companyId: issues.companyId },
    run: { id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status },
  }).from(issues).innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issues.executionRunId)).where(heldByRun);
  if (!candidate) return false;
  const { issue: { id: issueId, companyId }, run } = candidate;

  const [origin] = await db.select({
    since: sql<Date>`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt})`
      .mapWith(heartbeatRuns.createdAt),
    fromReview: sql<boolean>`(${heartbeatRuns.contextSnapshot}->>${CHECKED_OUT_FROM_REVIEW_KEY}::text) = 'true'`,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId}::text`,
    sql`${heartbeatRuns.contextSnapshot} ? ${CHECKED_OUT_FROM_REVIEW_KEY}::text`,
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(1);
  if (!origin?.fromReview) return false;

  const [successor] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.retryOfRunId, run.id),
    inArray(heartbeatRuns.status, ["scheduled_retry", "queued", "running"]),
  )).limit(1);
  if (successor) return false;

  // Auch ohne Statuswechsel protokolliert: Der Lauf fand in_progress schon vor.
  const [placed] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.updated"),
    gte(activityLog.createdAt, origin.since),
    sql`${activityLog.details}->>'status' = 'in_progress'`,
  )).limit(1);

  const publications: ActivityPublication[] = [];
  const returned = await db.transaction(async (tx) => {
    const [held] = await tx.select({ issue: issues })
      .from(issues).innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issues.executionRunId))
      .where(heldByRun).for("update", { of: issues });
    if (!held) return false;
    const { issue } = held;

    const service = issueService(tx as unknown as Db);
    const monitoring = Boolean(placed && issue.monitorNextCheckAt);
    if (monitoring || run.status !== "succeeded") {
      // Abgebrochene Arbeit wird aus in_progress nachgeholt. Zurück in die Prüfung
      // geht sie nur, wenn dort noch etwas wartet (Karte, Freigabe, Wiedervorlage).
      // Ein Ticket in Monitoring geht nur zurück, wenn dort ein Mensch gefragt ist.
      // Die Zeile wird mitgegeben: gespeichert steht das Ticket noch auf in_progress.
      const asReview = { ...issue, status: "in_review", externalConversationState: null };
      const attention = await service.listReviewAttention(
        issue.companyId, [asReview], tx, { preloaded: { reviewIssues: [asReview] } },
      );
      if (!attention.get(issue.id)?.paths.some((path) =>
        !WORK_PATHS.has(path.kind) && !(monitoring && path.kind === "monitor"))) return false;
    }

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
