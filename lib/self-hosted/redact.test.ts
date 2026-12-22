// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { SelfHostedConfig } from './config';
import { redactSecrets, selfHostedSecrets } from './redact';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

describe('redactSecrets', () => {
  it('replaces every occurrence of each secret', () => {
    const password = randomText('password');
    const apiKey = randomText('api-key');

    const redacted = redactSecrets(`failed with ${password} and ${apiKey}, again ${password}`, [password, apiKey]);

    expect(redacted).toBe('failed with [redacted] and [redacted], again [redacted]');
  });

  it('redacts the Subsonic credential parameters in a URL and keeps the others', () => {
    const redacted = redactSecrets(
      'fetch failed: https://nd.example/rest/ping?u=jack&t=abc&s=def&p=enc:6869&f=json',
      [],
    );

    expect(redacted).toBe(
      'fetch failed: https://nd.example/rest/ping?u=[redacted]&t=[redacted]&s=[redacted]&p=[redacted]&f=json',
    );
  });

  it('leaves a message without secrets or URL parameters unchanged', () => {
    const message = randomText('plain message');

    expect(redactSecrets(message, [])).toBe(message);
  });

  it('redacts a longer secret that contains a shorter one without leaving part of it', () => {
    const redacted = redactSecrets('password abc, api key abcdef', ['abc', 'abcdef']);

    expect(redacted).toBe('password [redacted], api key [redacted]');
  });

  it('ignores empty-string secrets', () => {
    const message = randomText('plain message');

    expect(redactSecrets(message, ['', ''])).toBe(message);
  });
});

describe('selfHostedSecrets', () => {
  const enabledConfig = (lidarrApiKey: string | null): Extract<SelfHostedConfig, { enabled: true }> => ({
    enabled: true,
    navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
    lidarr: lidarrApiKey === null ? null : { url: 'http://lidarr.test', apiKey: lidarrApiKey, preferences: { rootFolder: null, qualityProfile: null, metadataProfile: null } },
    harmonyUrl: 'https://harmony.test',
    accessCode: randomText('access-code'),
    dataDir: '/tmp/navispot-data',
    trustProxy: false,
  });

  it('returns the Navidrome password, the Lidarr API key and the access code', () => {
    const config = enabledConfig(randomText('api-key'));

    expect(selfHostedSecrets(config)).toEqual([
      config.navidrome.password,
      config.lidarr?.apiKey,
      config.accessCode,
    ]);
  });

  it('skips the Lidarr API key when Lidarr is not configured', () => {
    const config = enabledConfig(null);

    expect(selfHostedSecrets(config)).toEqual([config.navidrome.password, config.accessCode]);
  });

  it('skips empty values', () => {
    const config = enabledConfig('');

    expect(selfHostedSecrets(config)).toEqual([config.navidrome.password, config.accessCode]);
  });
});
