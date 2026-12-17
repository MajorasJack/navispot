import { hasValidAccessCode } from '@/lib/self-hosted/access-guard';
import { readSelfHostedConfig } from '@/lib/self-hosted/config';
import { checkLidarr, checkNavidrome } from '@/lib/self-hosted/connection-checks';
import { getSelfHostedRuntime, type SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import type { SelfHostedStatus } from '@/lib/self-hosted/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const disabledStatus = (): SelfHostedStatus => {
  const config = readSelfHostedConfig(process.env);
  return config.enabled ? { enabled: false } : { enabled: false, problem: config.problem };
};

const runChecks = async (selfHostedRuntime: SelfHostedRuntime): Promise<SelfHostedStatus> => {
  const { config, storeError } = selfHostedRuntime;
  const [navidrome, lidarr] = await Promise.all([
    checkNavidrome(config.navidrome),
    config.lidarr ? checkLidarr(config.lidarr) : Promise.resolve(null),
  ]);

  return {
    enabled: true,
    checks: {
      navidrome,
      lidarr,
      store: storeError === null ? { ok: true } : { ok: false, error: storeError },
    },
  };
};

/**
 * Reports whether self-hosted mode is on and, for a request with a valid access code,
 * the results of the Navidrome, Lidarr and store checks.
 *
 * Always answers 200: `{ enabled: false, problem? }` when the mode is off, `{ enabled: true }`
 * when the access code is missing or wrong, and `{ enabled: true, checks }` otherwise.
 */
export const GET = async (request: Request): Promise<Response> => {
  const selfHostedRuntime = getSelfHostedRuntime();

  if (!selfHostedRuntime) return Response.json(disabledStatus());

  if (!hasValidAccessCode(request, selfHostedRuntime.config.accessCode)) {
    return Response.json({ enabled: true } satisfies SelfHostedStatus);
  }

  return Response.json(await runChecks(selfHostedRuntime));
};
