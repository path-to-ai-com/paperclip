import { execFile } from 'node:child_process';
import type { Request } from 'express';
import { unprocessable } from '../errors.js';

/**
 * Repositories whose skills are read with the GitHub login of the server instead of a
 * person's connection. A personal grant can expire or be revoked, and then a whole
 * company stops receiving skill updates.
 *
 * Exact `owner/name` entries, separated by commas or whitespace. Empty turns this off.
 */
export function hostLoginRepositories(value = process.env.PAPERCLIP_SKILL_SOURCE_HOST_REPOS): Set<string> {
  return new Set((value ?? '').split(/[\s,]+/).map(entry => entry.toLowerCase()).filter(entry => /^[\w.-]+\/[\w.-]+$/.test(entry)));
}

/** `owner/name` of an API path (`/repos/owner/name/...`) or a repository URL, after resolving `..`. */
export function gitHubRepositoryName(location: string): string | null {
  const api = location.startsWith('/repos/');
  if (!api && !/^https:\/\/github\.com\//i.test(location)) return null;
  const segments = new URL(location, 'https://api.github.com').pathname.split('/').slice(1);
  if (api && segments.shift() !== 'repos') return null;
  const [owner, name] = segments;
  return owner && name ? `${owner}/${name.replace(/\.git$/i, '')}`.toLowerCase() : null;
}

export function usesHostLogin(location: string): boolean {
  const name = gitHubRepositoryName(location);
  return name !== null && hostLoginRepositories().has(name);
}

/**
 * Members read private repositories with their own connection only; otherwise anyone in a
 * company could open the repositories the server login reaches. Restricted keys of an
 * instance admin arrive here without `isInstanceAdmin`.
 */
export function mayUseHostLogin(actor: Request['actor']): boolean {
  return actor.type === 'board' && actor.isInstanceAdmin === true;
}

/** Token of `gh auth login` on the server. Never logged; provider output is not passed on. */
export async function hostGitHubToken(): Promise<string> {
  const token = await new Promise<string>(resolve => {
    // Without GH_TOKEN and GITHUB_TOKEN, gh answers from its stored login only.
    const { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
    execFile('gh', ['auth', 'token', '--hostname', 'github.com'], { env: { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME }, timeout: 10_000 },
      (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
  if (!/^\S+$/.test(token)) throw unprocessable('The GitHub login of the server is unavailable. Installed skills were kept.');
  return token;
}
