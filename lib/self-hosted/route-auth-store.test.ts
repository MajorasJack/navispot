// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authoriseSelfHostedRequest } from './route-auth';
import { getSelfHostedRuntime, startSelfHostedRuntime } from './runtime';
import { ACCESS_CODE_HEADER } from './types';

const RUNTIME_KEY = Symbol.for('navispot.selfHostedRuntime');
const LIMITER_KEY = Symbol.for('navispot.accessCodeLimiter');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

describe('authoriseSelfHostedRequest with an unavailable store', () => {
  let temporaryDirectory: string;

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'navispot-route-auth-'));
  });

  afterEach(async () => {
    await getSelfHostedRuntime()?.reconciler?.stop();
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_KEY];
    delete (globalThis as Record<symbol, unknown>)[LIMITER_KEY];
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  });

  it('redacts secrets in the 503 detail', async () => {
    const regularFile = path.join(temporaryDirectory, 'not-a-directory');
    fs.writeFileSync(regularFile, '');
    const password = randomText('password');
    const accessCode = randomText('access-code');
    startSelfHostedRuntime({
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password },
      lidarr: null,
      harmonyUrl: 'https://harmony.test',
      accessCode,
      dataDir: path.join(regularFile, password),
      trustProxy: false,
    });

    const result = await authoriseSelfHostedRequest(
      new Request('http://localhost/api/self-hosted/sync', { headers: { [ACCESS_CODE_HEADER]: accessCode } }),
    );
    if (!(result instanceof Response)) throw new Error('Expected a response');
    const body = await result.json();

    expect(result.status).toBe(503);
    expect(body.detail).toContain('[redacted]');
    expect(body.detail).not.toContain(password);
  });
});
