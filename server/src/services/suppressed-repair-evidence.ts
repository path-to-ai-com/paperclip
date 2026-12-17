import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";

export const SUPPRESSED_REPAIR_ERROR_CODE = "legacy_disposition_repair_suppressed";

/** Ein Reparaturlauf, den das Dispatch-Gate in heartbeat.ts abbricht, hat nie
 * einen Provider erreicht. Der Abbruch schreibt dafür keinen eigenen Beleg,
 * deshalb gilt er nur dann als abgeschlossen, wenn jede gespeicherte Spur das
 * bestätigt: keine Prozess- oder Sitzungskennung, keine native Finalisierung,
 * nur lokale Umgebungen ohne offene oder gescheiterte Aufräumarbeit und kein
 * Ereignis eines Ausführungsstarts. Jede andere Spur behält die Sperre.
 *
 * Eine lokale Umgebung darf dabei noch nicht freigegeben sein: Das Gate bricht
 * nach der Zuteilung ab, und der Abschluss des Laufs prüft diesen Beleg, bevor
 * der finally-Block in heartbeat.ts die Umgebung freigibt. Mit der früheren
 * Bedingung „freigegeben“ fiel jeder unterdrückte Reparaturlauf live durch,
 * blockierte das Ticket und ließ zurückgestellte Weckrufe liegen (JUS-534,
 * 17.12.2026). Eine lokale Zuteilung ohne Prozess ist nur Buchführung.
 * Geprüft wird in SQL, damit Aufrufer mit gekürzten Spaltenauswahlen dieselbe
 * Antwort bekommen und Altfälle ohne neuen Beleg erfasst sind. */
export async function isSuppressedRepairNeverDispatched(
  db: Db,
  run: { id: string; companyId: string },
): Promise<boolean> {
  const [row] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
    eq(heartbeatRuns.runtimeMode, "legacy"), eq(heartbeatRuns.status, "cancelled"),
    eq(heartbeatRuns.errorCode, SUPPRESSED_REPAIR_ERROR_CODE),
    sql`coalesce(${heartbeatRuns.error}, '') like 'Disposition repair suppressed:%'`,
    sql`${heartbeatRuns.contextSnapshot}->'legacyDispositionEpisode'->>'id' is not null`,
    isNotNull(heartbeatRuns.finishedAt),
    isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId), isNull(heartbeatRuns.processStartedAt),
    isNull(heartbeatRuns.nativeIssueId), isNull(heartbeatRuns.nativeSessionId), isNull(heartbeatRuns.sessionIdAfter),
    sql`not (coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb) ?| array[
      'nativeExecutionInput', 'nativeWorkspaceSync', 'remoteWorkspace', 'nativeWorkspaceFinalizationOwner', 'sessionCheckpoint'])`,
    sql`not exists (select 1 from ${nativeRunFinalizations}
      where ${nativeRunFinalizations.companyId} = ${heartbeatRuns.companyId} and ${nativeRunFinalizations.runId} = ${heartbeatRuns.id})`,
    sql`not exists (select 1 from ${environmentLeases}
      where ${environmentLeases.companyId} = ${heartbeatRuns.companyId} and ${environmentLeases.heartbeatRunId} = ${heartbeatRuns.id}
        and (${environmentLeases.provider} <> 'local'
          or ${environmentLeases.status} = 'pending_cleanup' or ${environmentLeases.cleanupStatus} = 'failed'))`,
    sql`not exists (select 1 from ${heartbeatRunEvents}
      where ${and(eq(heartbeatRunEvents.companyId, heartbeatRuns.companyId),
        eq(heartbeatRunEvents.runId, heartbeatRuns.id), executionStartedEventPredicate())})`,
  )).limit(1);
  return Boolean(row);
}
