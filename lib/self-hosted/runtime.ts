import 'server-only';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { NavidromeApiClient } from '@/lib/navidrome/client';
import type { SelfHostedConfig } from './config';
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
}

const RUNTIME_KEY: unique symbol = Symbol.for('navispot.selfHostedRuntime') as never;

type RuntimeHolder = typeof globalThis & { [RUNTIME_KEY]?: SelfHostedRuntime };

const runtimeHolder = globalThis as RuntimeHolder;

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const reportTickError =
  (config: SelfHostedRuntime['config']) =>
  (error: unknown): void =>
    console.error(`NaviSpot reconciler tick failed: ${redactSecrets(describeError(error), selfHostedSecrets(config))}`);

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
 * client (which logs in on its first request), starts the reconciler and wakes it to run a first tick.
 *
 * Returns null when self-hosted mode is off. When the store cannot be opened the runtime still
 * starts, with no database, Navidrome client or reconciler, and the reason in `storeError`.
 */
export const startSelfHostedRuntime = (config: SelfHostedConfig): SelfHostedRuntime | null => {
  if (!config.enabled) return null;

  const existingRuntime = getSelfHostedRuntime();
  if (existingRuntime) return existingRuntime;

  const { database, storeError } = openStore(config);
  const navidrome = database
    ? new NavidromeApiClient(config.navidrome.url, config.navidrome.username, config.navidrome.password)
    : null;
  const reconciler =
    database && navidrome
      ? createReconciler({
          intervalMs: RECONCILER_INTERVAL_MS,
          runTick: createSyncTick({ database, navidrome, secrets: selfHostedSecrets(config) }),
          onError: reportTickError(config),
        })
      : null;
  reconciler?.start();
  reconciler?.wake();

  runtimeHolder[RUNTIME_KEY] = { config, database, storeError, reconciler, navidrome };
  return runtimeHolder[RUNTIME_KEY];
};
