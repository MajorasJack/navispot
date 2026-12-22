import 'server-only';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { NavidromeApiClient } from '@/lib/navidrome/client';
import type { SelfHostedConfig } from './config';
import { isAbortError } from './errors';
import { createLidarrClient, type LidarrClient } from './lidarr/client';
import { createRequestTick } from './lidarr/request-tick';
import { createWaitTick } from './lidarr/wait-tick';
import { createReconciler, RECONCILER_INTERVAL_MS, type Reconciler } from './reconciler';
import { redactSecrets, selfHostedSecrets } from './redact';
import { DATABASE_FILE_NAME, openDatabase } from './store/database';
import { createSyncTick } from './sync/reconcile';

export interface SelfHostedRuntime {
  config: Extract<SelfHostedConfig, { enabled: true }>;
  database: DatabaseSync | null;
  storeError: string | null;
  reconciler: Reconciler | null;
  navidrome: NavidromeApiClient | null;
  lidarr: LidarrClient | null;
}

const RUNTIME_KEY: unique symbol = Symbol.for('navispot.selfHostedRuntime') as never;

type RuntimeHolder = typeof globalThis & { [RUNTIME_KEY]?: SelfHostedRuntime };

const runtimeHolder = globalThis as RuntimeHolder;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const reportTickError =
  (config: SelfHostedRuntime['config']) =>
  (error: unknown): void =>
    console.error(`NaviSpot reconciler tick failed: ${redactSecrets(describeError(error), selfHostedSecrets(config))}`);

/**
 * Runs each tick in turn on the same signal. A failing tick is reported and the next one still
 * runs; an abort stops the run and is rethrown.
 */
const runTicksInTurn =
  (ticks: ((signal: AbortSignal) => Promise<void>)[], reportError: (error: unknown) => void) =>
  async (signal: AbortSignal): Promise<void> => {
    for (const tick of ticks) {
      try {
        await tick(signal);
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error;
        reportError(error);
      }
    }
  };

const openStore = (config: SelfHostedRuntime['config']): Pick<SelfHostedRuntime, 'database' | 'storeError'> => {
  try {
    return { database: openDatabase(path.join(config.dataDir, DATABASE_FILE_NAME)), storeError: null };
  } catch (error) {
    return { database: null, storeError: redactSecrets(describeError(error), selfHostedSecrets(config)) };
  }
};

/**
 * Returns the running self-hosted runtime, or null when it has not been started.
 */
export const getSelfHostedRuntime = (): SelfHostedRuntime | null => runtimeHolder[RUNTIME_KEY] ?? null;

/**
 * Starts the self-hosted runtime once per process: opens the store, builds the server's Navidrome
 * client (which logs in on its first request) and, when Lidarr is configured, its Lidarr client,
 * then starts the reconciler and wakes it to run a first tick. Each tick runs the playlist sync,
 * then the Lidarr request tick, then the MusicBrainz wait tick; a failure in one is logged and does not
 * skip the others.
 *
 * Returns null when self-hosted mode is off. When the store cannot be opened the runtime still
 * starts, with no database, Navidrome or Lidarr client or reconciler, and the reason in `storeError`.
 */
export const startSelfHostedRuntime = (config: SelfHostedConfig): SelfHostedRuntime | null => {
  if (!config.enabled) return null;

  const existingRuntime = getSelfHostedRuntime();
  if (existingRuntime) return existingRuntime;

  const { database, storeError } = openStore(config);
  const navidrome = database
    ? new NavidromeApiClient(config.navidrome.url, config.navidrome.username, config.navidrome.password)
    : null;
  const lidarr = database && config.lidarr ? createLidarrClient(config.lidarr) : null;
  const secrets = selfHostedSecrets(config);
  const reconciler =
    database && navidrome
      ? createReconciler({
          intervalMs: RECONCILER_INTERVAL_MS,
          runTick: runTicksInTurn(
            [
              createSyncTick({ database, navidrome, secrets }),
              ...(config.lidarr
                ? [
                    createRequestTick({ database, lidarr, preferences: config.lidarr.preferences, secrets }),
                    createWaitTick({ database, lidarr, secrets }),
                  ]
                : []),
            ],
            reportTickError(config),
          ),
          onError: reportTickError(config),
        })
      : null;
  reconciler?.start();
  reconciler?.wake();

  runtimeHolder[RUNTIME_KEY] = { config, database, storeError, reconciler, navidrome, lidarr };
  return runtimeHolder[RUNTIME_KEY];
};
