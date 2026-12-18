// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SelfHostedConfig } from './config';
import { getSelfHostedRuntime, startSelfHostedRuntime } from './runtime';
import { DATABASE_FILE_NAME } from './store/database';

const RUNTIME_KEY = Symbol.for('navispot.selfHostedRuntime');

const enabledConfig = (dataDir: string): SelfHostedConfig => ({
  enabled: true,
  navidrome: {
    url: 'http://navidrome.test',
    username: `user-${Math.random().toString(36).slice(2)}`,
    password: Math.random().toString(36),
  },
  lidarr: null,
  accessCode: `code-${Math.random().toString(36).slice(2)}-access`,
  dataDir,
});

describe('startSelfHostedRuntime', () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'navispot-runtime-'));
  });

  afterEach(async () => {
    const runtime = getSelfHostedRuntime();
    await runtime?.reconciler?.stop();
    if (runtime?.database?.isOpen) runtime.database.close();
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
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
});
