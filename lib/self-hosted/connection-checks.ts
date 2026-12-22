import 'server-only';
import type { LidarrConnection, NavidromeConnection } from './config';
import { CHECK_TIMEOUT_MS, type ConnectionCheck, type LidarrCheck, type NavidromeCheck } from './types';

const NAVIDROME_UNREACHABLE: NavidromeCheck = {
  reachable: false,
  authenticated: false,
  admin: false,
  error: 'Navidrome could not be reached',
};

const NAVIDROME_REJECTED: NavidromeCheck = {
  reachable: true,
  authenticated: false,
  admin: false,
  error: 'Navidrome rejected the username or password',
};

const LIDARR_UNREACHABLE: LidarrCheck = {
  reachable: false,
  authorised: false,
  error: 'Lidarr could not be reached',
};

const LIDARR_REJECTED: LidarrCheck = {
  reachable: true,
  authorised: false,
  error: "Lidarr rejected NaviSpot's API key",
};

const navidromeAnsweredWithError = (status: number): NavidromeCheck => ({
  reachable: true,
  authenticated: false,
  admin: false,
  error: `Navidrome answered with an error (HTTP ${status})`,
});

const lidarrAnsweredWithError = (status: number): LidarrCheck => ({
  reachable: true,
  authorised: false,
  error: `Lidarr answered with an error (HTTP ${status})`,
});

const INVALID_BODY: unique symbol = Symbol('invalid body');

const isRejection = (response: Response): boolean => [401, 403].includes(response.status);

const readJsonBody = (response: Response): Promise<unknown> =>
  response.json().catch((): typeof INVALID_BODY => INVALID_BODY);

/**
 * Signs in to Navidrome with the configured account and reports whether the server answered,
 * whether it accepted the credentials, and whether the account is an admin. An error status or
 * a body that is not JSON counts as reachable but not authenticated.
 *
 * Calls `POST <url>/auth/login` directly, because `NavidromeApiClient.login` folds network
 * failures and rejected credentials into one error string. Upstream bodies are never returned.
 */
export const checkNavidrome = async (
  connection: NavidromeConnection,
  timeoutMs: number = CHECK_TIMEOUT_MS,
): Promise<NavidromeCheck> => {
  const response = await fetch(`${connection.url}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: connection.username, password: connection.password }),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((): null => null);

  if (!response) return NAVIDROME_UNREACHABLE;
  if (isRejection(response)) return NAVIDROME_REJECTED;
  if (!response.ok) return navidromeAnsweredWithError(response.status);

  const body = await readJsonBody(response);
  if (body === INVALID_BODY) return navidromeAnsweredWithError(response.status);

  const admin = typeof body === 'object' && body !== null && (body as { isAdmin?: unknown }).isAdmin === true;

  return { reachable: true, authenticated: true, admin };
};

/**
 * Reads Lidarr's system status with the configured API key and reports whether the server
 * answered, whether it accepted the key, and its version. An error status or a body that is not
 * JSON counts as reachable but not authorised. Upstream bodies are never returned.
 */
export const checkLidarr = async (
  connection: LidarrConnection,
  timeoutMs: number = CHECK_TIMEOUT_MS,
): Promise<LidarrCheck> => {
  const response = await fetch(`${connection.url}/api/v1/system/status`, {
    headers: { 'X-Api-Key': connection.apiKey },
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((): null => null);

  if (!response) return LIDARR_UNREACHABLE;
  if (isRejection(response)) return LIDARR_REJECTED;
  if (!response.ok) return lidarrAnsweredWithError(response.status);

  const body = await readJsonBody(response);
  if (body === INVALID_BODY) return lidarrAnsweredWithError(response.status);

  const version = typeof body === 'object' && body !== null ? (body as { version?: unknown }).version : undefined;

  return typeof version === 'string'
    ? { reachable: true, authorised: true, version }
    : { reachable: true, authorised: true };
};

/**
 * Fetches Harmony's home page and reports whether it answered with a success or a redirect.
 * Redirects are not followed. A network failure, timeout or error status counts as unreachable.
 * Upstream bodies are never returned.
 */
export const checkHarmony = async (
  harmonyUrl: string,
  signal: AbortSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS),
): Promise<ConnectionCheck> => {
  const response = await fetch(`${harmonyUrl}/`, { method: 'GET', redirect: 'manual', signal }).catch((): null => null);

  if (!response) return { reachable: false, error: 'Harmony could not be reached' };
  if (response.status >= 200 && response.status < 400) return { reachable: true };

  return { reachable: false, error: `Harmony answered with an error (HTTP ${response.status})` };
};
