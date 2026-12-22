// @vitest-environment node
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { HARMONY_DEFAULT_URL, readSelfHostedConfig } from './config';

const validEnv = {
  NAVIDROME_URL: 'http://navidrome:4533',
  NAVIDROME_USERNAME: 'jack',
  NAVIDROME_PASSWORD: 'secret',
  NAVISPOT_ACCESS_CODE: 'a-long-access-code',
};

describe('readSelfHostedConfig', () => {
  it('returns disabled without a problem when no Navidrome variables are set', () => {
    expect(readSelfHostedConfig({})).toEqual({ enabled: false });
  });

  it('returns a problem when only some Navidrome variables are set', () => {
    const config = readSelfHostedConfig({ NAVIDROME_URL: 'http://navidrome:4533' });

    expect(config.enabled).toBe(false);
    expect(config.enabled === false && config.problem).toContain('NAVIDROME_USERNAME');
    expect(config.enabled === false && config.problem).toContain('NAVIDROME_PASSWORD');
  });

  it('returns a problem when the access code is missing', () => {
    const config = readSelfHostedConfig({ ...validEnv, NAVISPOT_ACCESS_CODE: undefined });

    expect(config.enabled).toBe(false);
    expect(config.enabled === false && config.problem).toContain('NAVISPOT_ACCESS_CODE');
  });

  it('returns a problem when the access code is shorter than 12 characters', () => {
    const config = readSelfHostedConfig({ ...validEnv, NAVISPOT_ACCESS_CODE: 'short-code' });

    expect(config.enabled).toBe(false);
    expect(config.enabled === false && config.problem).toContain('12');
  });

  it('returns a problem when NAVIDROME_URL is not http or https', () => {
    const config = readSelfHostedConfig({ ...validEnv, NAVIDROME_URL: 'ftp://navidrome:4533' });

    expect(config.enabled).toBe(false);
    expect(config.enabled === false && config.problem).toContain('NAVIDROME_URL');
  });

  it('enables with Navidrome and no Lidarr', () => {
    const config = readSelfHostedConfig({ ...validEnv, NAVIDROME_URL: 'http://navidrome:4533/' }, '/app');

    expect(config).toEqual({
      enabled: true,
      navidrome: { url: 'http://navidrome:4533', username: 'jack', password: 'secret' },
      lidarr: null,
      harmonyUrl: HARMONY_DEFAULT_URL,
      accessCode: 'a-long-access-code',
      dataDir: path.join('/app', 'data'),
      trustProxy: false,
    });
  });

  it('defaults the Harmony URL to the public Harmony instance', () => {
    const config = readSelfHostedConfig(validEnv);

    expect(config.enabled && config.harmonyUrl).toBe('https://harmony.pulsewidth.org.uk');
  });

  it('strips trailing slashes from HARMONY_URL', () => {
    const config = readSelfHostedConfig({ ...validEnv, HARMONY_URL: ' https://harmony.example.test// ' });

    expect(config.enabled && config.harmonyUrl).toBe('https://harmony.example.test');
  });

  it('returns a problem when HARMONY_URL is not https', () => {
    const config = readSelfHostedConfig({ ...validEnv, HARMONY_URL: 'http://harmony.example.test' });

    expect(config).toEqual({ enabled: false, problem: 'HARMONY_URL must be an https URL.' });
  });

  it('returns a problem when HARMONY_URL is not a URL', () => {
    const config = readSelfHostedConfig({ ...validEnv, HARMONY_URL: 'not a url' });

    expect(config).toEqual({ enabled: false, problem: 'HARMONY_URL must be an https URL.' });
  });

  it('enables Lidarr only when both LIDARR_URL and LIDARR_API_KEY are set', () => {
    const urlOnly = readSelfHostedConfig({ ...validEnv, LIDARR_URL: 'http://lidarr:8686' });
    const both = readSelfHostedConfig({ ...validEnv, LIDARR_URL: 'http://lidarr:8686/', LIDARR_API_KEY: 'key' });

    expect(urlOnly.enabled && urlOnly.lidarr).toBeNull();
    expect(both.enabled && both.lidarr).toEqual({
      url: 'http://lidarr:8686',
      apiKey: 'key',
      preferences: { rootFolder: null, qualityProfile: null, metadataProfile: null },
    });
  });

  it('defaults the data directory to data under the working directory', () => {
    const defaulted = readSelfHostedConfig(validEnv, '/srv/navispot');
    const overridden = readSelfHostedConfig({ ...validEnv, NAVISPOT_DATA_DIR: '/var/lib/navispot' }, '/srv/navispot');

    expect(defaulted.enabled && defaulted.dataDir).toBe(path.join('/srv/navispot', 'data'));
    expect(overridden.enabled && overridden.dataDir).toBe('/var/lib/navispot');
  });

  it('trusts the proxy only when NAVISPOT_TRUSTED_PROXY is true, ignoring case and whitespace', () => {
    const trustedValues = ['true', ' TRUE ', 'True'];
    const untrustedValues = [undefined, '', 'false', '1', 'yes', 'truee'];

    expect(
      trustedValues.map((value) => {
        const config = readSelfHostedConfig({ ...validEnv, NAVISPOT_TRUSTED_PROXY: value });
        return config.enabled && config.trustProxy;
      }),
    ).toEqual([true, true, true]);
    expect(
      untrustedValues.map((value) => {
        const config = readSelfHostedConfig({ ...validEnv, NAVISPOT_TRUSTED_PROXY: value });
        return config.enabled && config.trustProxy;
      }),
    ).toEqual(untrustedValues.map(() => false));
  });

  it('trims surrounding whitespace from every value', () => {
    const config = readSelfHostedConfig({
      NAVIDROME_URL: '  http://navidrome:4533  ',
      NAVIDROME_USERNAME: '  jack ',
      NAVIDROME_PASSWORD: ' secret  ',
      NAVISPOT_ACCESS_CODE: '  a-long-access-code ',
      LIDARR_URL: ' http://lidarr:8686 ',
      LIDARR_API_KEY: ' key ',
      LIDARR_ROOT_FOLDER: ' /music ',
      LIDARR_QUALITY_PROFILE: ' Lossless ',
      LIDARR_METADATA_PROFILE: ' Standard ',
      NAVISPOT_DATA_DIR: ' /var/lib/navispot ',
    });

    expect(config).toEqual({
      enabled: true,
      navidrome: { url: 'http://navidrome:4533', username: 'jack', password: 'secret' },
      lidarr: {
        url: 'http://lidarr:8686',
        apiKey: 'key',
        preferences: { rootFolder: '/music', qualityProfile: 'Lossless', metadataProfile: 'Standard' },
      },
      harmonyUrl: HARMONY_DEFAULT_URL,
      accessCode: 'a-long-access-code',
      dataDir: '/var/lib/navispot',
      trustProxy: false,
    });
  });

  it('reads the Lidarr add preferences and treats empty values as null', () => {
    const configured = readSelfHostedConfig({
      ...validEnv,
      LIDARR_URL: 'http://lidarr:8686',
      LIDARR_API_KEY: 'key',
      LIDARR_ROOT_FOLDER: '/data/music',
      LIDARR_QUALITY_PROFILE: 'FLAC',
      LIDARR_METADATA_PROFILE: '   ',
    });

    expect(configured.enabled && configured.lidarr?.preferences).toEqual({
      rootFolder: '/data/music',
      qualityProfile: 'FLAC',
      metadataProfile: null,
    });
  });
});
