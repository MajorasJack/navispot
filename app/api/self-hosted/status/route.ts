import { readSelfHostedConfig } from '@/lib/self-hosted/config';
import { checkHarmony, checkLidarr, checkNavidrome } from '@/lib/self-hosted/connection-checks';
import { secondsUntilAccessCodeUnlock, verifyAccessCode } from '@/lib/self-hosted/route-auth';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import type { SelfHostedStatus } from '@/lib/self-hosted/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NOT_STARTED_PROBLEM = 'Self-hosted mode is configured but was not started by the server; check the server logs.';

const disabledStatus = (): SelfHostedStatus => {
  const config = readSelfHostedConfig(process.env);
  return { enabled: false, problem: config.enabled ? NOT_STARTED_PROBLEM : config.problem };
};

const runChecks = async (selfHostedRuntime: SelfHostedRuntime): Promise<SelfHostedStatus> => {
  const { config, storeError } = selfHostedRuntime;
  const [navidrome, lidarr, harmony] = await Promise.all([
    checkNavidrome(config.navidrome),
    config.lidarr ? checkLidarr(config.lidarr) : Promise.resolve(null),
    checkHarmony(config.harmonyUrl),
  ]);

  return {
    enabled: true,
    checks: {
      navidrome,
      lidarr,
      harmony,
      store: storeError === null ? { ok: true } : { ok: false, error: storeError },
    },
    lidarrUrl: config.lidarr?.url ?? null,
    harmonyUrl: config.harmonyUrl,
  };
};

/**
 * Reports whether self-hosted mode is on and, for a request with a valid access code,
 * the results of the Navidrome, Lidarr, Harmony and store checks plus the Lidarr and Harmony base URLs
 * (never the Lidarr API key).
 *
 * Always answers 200: `{ enabled: false, problem? }` when the mode is off or was configured but
 * not started by the server, `{ enabled: true, locked: true, retryAfterSeconds }` while the client is locked
 * out after too many wrong codes (whatever code it sent, the right one included), `{ enabled: true }` when the
 * access code is missing or wrong, and `{ enabled: true, checks }` otherwise. The lockout is what the sync
 * routes already tell a locked client with 429 and `Retry-After`, so reporting it reveals nothing more.
 */
export const GET = async (request: Request): Promise<Response> => {
  const { getSelfHostedRuntime } = await import('@/lib/self-hosted/runtime');
  const selfHostedRuntime = getSelfHostedRuntime();

  if (!selfHostedRuntime) return Response.json(disabledStatus());

  const verdict = verifyAccessCode(request, selfHostedRuntime.config);
  if (verdict === 'locked') {
    return Response.json({
      enabled: true,
      locked: true,
      retryAfterSeconds: secondsUntilAccessCodeUnlock(request, selfHostedRuntime.config.trustProxy),
    } satisfies SelfHostedStatus);
  }
  if (verdict === 'invalid') return Response.json({ enabled: true } satisfies SelfHostedStatus);

  return Response.json(await runChecks(selfHostedRuntime));
};
