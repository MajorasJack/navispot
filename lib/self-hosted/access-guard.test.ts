// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ACCESS_CODE_HEADER, guardSelfHostedRoute, hasValidAccessCode } from './access-guard';
import type { SelfHostedConfig } from './config';

const accessCode = 'correct-horse-battery';

const enabledConfig: SelfHostedConfig = {
  enabled: true,
  navidrome: { url: 'http://navidrome.local', username: 'user', password: 'secret-password' },
  lidarr: null,
  harmonyUrl: 'https://harmony.test',
  accessCode,
  dataDir: '/tmp/data',
  trustProxy: false,
};

const requestWith = (code?: string): Request =>
  new Request('http://localhost/api/self-hosted', {
    headers: code === undefined ? {} : { [ACCESS_CODE_HEADER]: code },
  });

describe('access guard', () => {
  it('allows a matching access code', () => {
    expect(hasValidAccessCode(requestWith(accessCode), accessCode)).toBe(true);
    expect(guardSelfHostedRoute(requestWith(accessCode), enabledConfig)).toBeNull();
  });

  it('rejects a missing header with 401', async () => {
    const response = guardSelfHostedRoute(requestWith(), enabledConfig);

    expect(response?.status).toBe(401);
    expect(await response?.json()).toEqual({ error: 'Access code required' });
  });

  it('rejects a wrong code of the same length with 401', () => {
    const wrongCode = 'x'.repeat(accessCode.length);

    expect(guardSelfHostedRoute(requestWith(wrongCode), enabledConfig)?.status).toBe(401);
  });

  it('rejects a code of a different length with 401', () => {
    expect(guardSelfHostedRoute(requestWith('short'), enabledConfig)?.status).toBe(401);
    expect(guardSelfHostedRoute(requestWith(`${accessCode}-extra`), enabledConfig)?.status).toBe(401);
  });

  it('rejects every request when the configured access code is empty', () => {
    expect(hasValidAccessCode(requestWith(), '')).toBe(false);
    expect(hasValidAccessCode(requestWith(''), '')).toBe(false);
  });

  it('returns 404 when self-hosted mode is off', async () => {
    const response = guardSelfHostedRoute(requestWith(accessCode), { enabled: false });

    expect(response?.status).toBe(404);
    expect(await response?.json()).toEqual({ error: 'Not found' });
  });

  it('never includes the access code in the response body', async () => {
    const response = guardSelfHostedRoute(requestWith('wrong-code-value'), enabledConfig);

    expect(await response?.text()).not.toContain(accessCode);
  });
});
