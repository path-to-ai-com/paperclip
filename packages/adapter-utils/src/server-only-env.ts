/**
 * Zugangsdaten, die nur der Paperclip-Server selbst braucht: seine Datenbank und
 * der Schlüssel, mit dem er Anmeldungen und Run-Token signiert.
 */
export const SERVER_ONLY_ENV_KEYS = [
  "DATABASE_URL",
  "DATABASE_MIGRATION_URL",
  "POSTGRES_PASSWORD",
  "BETTER_AUTH_SECRET",
  "PAPERCLIP_AGENT_JWT_SECRET",
] as const;

/**
 * Entfernt die geerbten Server-Zugangsdaten aus der Umgebung eines Agent-Prozesses.
 * Verglichen wird der Wert: Eine eigene DATABASE_URL aus der Konfiguration eines
 * Agents bleibt erhalten, der Wert des Servers fällt weg, egal auf welchem Weg er
 * hineinkam.
 */
export function stripServerOnlyEnv<T extends NodeJS.ProcessEnv>(
  env: T,
  serverEnv: NodeJS.ProcessEnv = process.env,
): T {
  const stripped = { ...env };
  for (const key of SERVER_ONLY_ENV_KEYS) {
    if (stripped[key] !== undefined && stripped[key] === serverEnv[key]) {
      delete stripped[key];
    }
  }
  return stripped;
}
