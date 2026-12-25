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

const SECRET_ENV_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)$/i;

/**
 * Geheime Werte aus der Umgebung des Servers, für die Schwärzung der Ausgabe eines
 * Laufs. Ein Agent erbt einen Teil davon (etwa OPENROUTER_API_KEY); die Werte aus
 * SERVER_ONLY_ENV_KEYS bekommt er nicht, kann sie aber auf dem Server finden.
 */
export function serverEnvSecretValues(serverEnv: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const [key, value] of Object.entries(serverEnv)) {
    if (!value) continue;
    if (!(SERVER_ONLY_ENV_KEYS as readonly string[]).includes(key) && !SECRET_ENV_NAME.test(key)) continue;
    values.add(value);
    try {
      const { password } = new URL(value);
      if (password) values.add(password).add(decodeURIComponent(password));
    } catch {
      // Kein URL-Wert, also kein eingebettetes Passwort.
    }
  }
  return [...values];
}
