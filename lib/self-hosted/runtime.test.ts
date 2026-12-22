// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavidromeApiClient } from '@/lib/navidrome/client';
import type { SelfHostedConfig } from './config';
import { createRequestTick } from './lidarr/request-tick';
import { createWaitTick } from './lidarr/wait-tick';
import { createReconciler, type ReconcilerOptions } from './reconciler';
import { getSelfHostedRuntime, startSelfHostedRuntime } from './runtime';
import { DATABASE_FILE_NAME } from './store/database';
import { createSyncTick } from './sync/reconcile';

vi.mock('./reconciler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reconciler')>();
  return {
    ...actual,
    createReconciler: vi.fn((options: ReconcilerOptions) => {
      const reconciler = actual.createReconciler(options);
      return { start: vi.fn(reconciler.start), wake: vi.fn(reconciler.wake), stop: vi.fn(reconciler.stop) };
    }),
  };
});

vi.mock('./sync/reconcile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sync/reconcile')>();
  return { ...actual, createSyncTick: vi.fn(actual.createSyncTick) };
});

vi.mock('./lidarr/request-tick', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lidarr/request-tick')>();
  return { ...actual, createRequestTick: vi.fn(actual.createRequestTick) };
});

vi.mock('./lidarr/wait-tick', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lidarr/wait-tick')>();
  return { ...actual, createWaitTick: vi.fn(actual.createWaitTick) };
});

const RUNTIME_KEY = Symbol.for('navispot.selfHostedRuntime');

const enabledConfig = (dataDir: string): SelfHostedConfig => ({
  enabled: true,
  navidrome: {
    url: 'http://navidrome.test',
    username: `user-${Math.random().toString(36).slice(2)}`,
    password: Math.random().toString(36),
  },
  lidarr: null,
  harmonyUrl: 'https://harmony.test',
  accessCode: `code-${Math.random().toString(36).slice(2)}-access`,
  dataDir,
  trustProxy: false,
});

describe('startSelfHostedRuntime', () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'navispot-runtime-'));
    vi.mocked(createReconciler).mockClear();
    vi.mocked(createSyncTick).mockClear();
    vi.mocked(createRequestTick).mockClear();
    vi.mocked(createWaitTick).mockClear();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Navidrome is unreachable in tests')));
  });

  afterEach(async () => {
    const runtime = getSelfHostedRuntime();
    await runtime?.reconciler?.stop();
    if (runtime?.database?.isOpen) runtime.database.close();
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns null when self-hosted mode is off', () => {
    expect(startSelfHostedRuntime({ enabled: false })).toBeNull();
  });

  it('returns the same runtime when started twice', () => {
    const config = enabledConfig(path.join(temporaryDirectory, 'data'));

    const firstRuntime = startSelfHostedRuntime(config);
    const secondRuntime = startSelfHostedRuntime(config);

    expect(secondRuntime).not.toBeNull();
    expect(secondRuntime).toBe(firstRuntime);
  });

  it('reports a store error instead of throwing when the data directory cannot be created', () => {
    const regularFile = path.join(temporaryDirectory, 'not-a-directory');
    fs.writeFileSync(regularFile, '');

    const runtime = startSelfHostedRuntime(enabledConfig(path.join(regularFile, 'data')));

    expect(runtime).toMatchObject({
      database: null,
      reconciler: null,
      navidrome: null,
      storeError: expect.stringMatching(/ENOTDIR|EEXIST|not a directory/i),
    });
  });

  it('redacts secrets in the store error', () => {
    const regularFile = path.join(temporaryDirectory, 'not-a-directory');
    fs.writeFileSync(regularFile, '');
    const config = enabledConfig(temporaryDirectory);
    if (!config.enabled) throw new Error('Expected an enabled config');
    config.dataDir = path.join(regularFile, config.navidrome.password);

    const runtime = startSelfHostedRuntime(config);

    expect(runtime?.storeError).toContain('[redacted]');
    expect(runtime?.storeError).not.toContain(config.navidrome.password);
  });

  it('opens the database in the data directory', () => {
    const dataDir = path.join(temporaryDirectory, 'data');

    const runtime = startSelfHostedRuntime(enabledConfig(dataDir));

    expect(runtime?.database?.isOpen).toBe(true);
    expect(runtime?.storeError).toBeNull();
    expect(runtime?.reconciler).not.toBeNull();
    expect(fs.existsSync(path.join(dataDir, DATABASE_FILE_NAME))).toBe(true);
  });

  it('builds a Navidrome client when the store opens', () => {
    const runtime = startSelfHostedRuntime(enabledConfig(path.join(temporaryDirectory, 'data')));

    expect(runtime?.navidrome).toBeInstanceOf(NavidromeApiClient);
  });

  it('wakes the reconciler once, after starting it', () => {
    const runtime = startSelfHostedRuntime(enabledConfig(path.join(temporaryDirectory, 'data')));

    const start = vi.mocked(runtime?.reconciler?.start);
    const wake = vi.mocked(runtime?.reconciler?.wake);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(start?.mock.invocationCallOrder[0]).toBeLessThan(wake?.mock.invocationCallOrder[0] ?? 0);
  });

  it('logs a failing tick with the secrets redacted', () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const config = enabledConfig(path.join(temporaryDirectory, 'data'));
    if (!config.enabled) throw new Error('Expected an enabled config');
    startSelfHostedRuntime(config);
    const { onError } = vi.mocked(createReconciler).mock.calls[0][0];

    onError(new Error(`login rejected for ${config.navidrome.password}`));

    expect(errorLog).toHaveBeenCalledWith('NaviSpot reconciler tick failed: login rejected for [redacted]');
  });

  const lidarrConfig = (dataDir: string): SelfHostedConfig => {
    const config = enabledConfig(dataDir);
    if (!config.enabled) throw new Error('Expected an enabled config');
    return {
      ...config,
      lidarr: {
        url: 'http://lidarr.test',
        apiKey: Math.random().toString(36),
        preferences: { rootFolder: null, qualityProfile: null, metadataProfile: null },
      },
    };
  };

  it('builds a Lidarr client when Lidarr is configured', () => {
    const runtime = startSelfHostedRuntime(lidarrConfig(path.join(temporaryDirectory, 'data')));

    expect(runtime?.lidarr).toEqual(expect.objectContaining({ getQueue: expect.any(Function) }));
  });

  it('has no Lidarr client when Lidarr is not configured', () => {
    const runtime = startSelfHostedRuntime(enabledConfig(path.join(temporaryDirectory, 'data')));

    expect(runtime?.lidarr).toBeNull();
  });

  it('still runs the request tick and reports the error when the sync tick throws', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const requestTick = vi.fn(async (): Promise<void> => undefined);
    vi.mocked(createSyncTick).mockReturnValueOnce(async (): Promise<void> => {
      throw new Error('Navidrome is down');
    });
    vi.mocked(createRequestTick).mockReturnValueOnce(requestTick);

    startSelfHostedRuntime(lidarrConfig(path.join(temporaryDirectory, 'data')));

    await vi.waitFor(() => expect(requestTick).toHaveBeenCalledTimes(1));
    expect(errorLog).toHaveBeenCalledWith('NaviSpot reconciler tick failed: Navidrome is down');
  });

  it('rethrows an abort from the sync tick without running the request tick', async () => {
    const requestTick = vi.fn(async (): Promise<void> => undefined);
    vi.mocked(createSyncTick).mockReturnValueOnce(async (): Promise<void> => {
      throw new DOMException('The tick was aborted', 'AbortError');
    });
    vi.mocked(createRequestTick).mockReturnValueOnce(requestTick);
    startSelfHostedRuntime(lidarrConfig(path.join(temporaryDirectory, 'data')));
    const { runTick } = vi.mocked(createReconciler).mock.calls[0][0];

    await expect(runTick(new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(requestTick).not.toHaveBeenCalled();
  });

  it('runs the wait tick after the request tick, even when the request tick throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tickOrder: string[] = [];
    vi.mocked(createSyncTick).mockReturnValueOnce(async (): Promise<void> => undefined);
    vi.mocked(createRequestTick).mockReturnValueOnce(async (): Promise<void> => {
      tickOrder.push('request');
      throw new Error('Lidarr is down');
    });
    vi.mocked(createWaitTick).mockReturnValueOnce(async (): Promise<void> => {
      tickOrder.push('wait');
    });

    startSelfHostedRuntime(lidarrConfig(path.join(temporaryDirectory, 'data')));

    await vi.waitFor(() => expect(tickOrder).toEqual(['request', 'wait']));
  });

  it('does not create the wait tick when Lidarr is not configured', () => {
    startSelfHostedRuntime(enabledConfig(path.join(temporaryDirectory, 'data')));

    expect(createWaitTick).not.toHaveBeenCalled();
  });
});
