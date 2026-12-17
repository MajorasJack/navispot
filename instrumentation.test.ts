// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeModuleLoaded = vi.fn();
const startSelfHostedRuntime = vi.fn();
const getSelfHostedRuntime = vi.fn();

vi.mock('./lib/self-hosted/runtime', () => {
  runtimeModuleLoaded();
  return { startSelfHostedRuntime, getSelfHostedRuntime };
});

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const stubSelfHostedEnv = (): void => {
  vi.stubEnv('NAVIDROME_URL', 'http://navidrome.test');
  vi.stubEnv('NAVIDROME_USERNAME', randomText('user'));
  vi.stubEnv('NAVIDROME_PASSWORD', randomText('password'));
  vi.stubEnv('NAVISPOT_ACCESS_CODE', randomText('access-code'));
};

describe('register', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    ['NAVIDROME_URL', 'NAVIDROME_USERNAME', 'NAVIDROME_PASSWORD', 'NAVISPOT_ACCESS_CODE', 'LIDARR_URL', 'LIDARR_API_KEY'].forEach(
      (name) => vi.stubEnv(name, ''),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('does not load the self-hosted runtime in hosted mode', async () => {
    const { register } = await import('./instrumentation');

    await register();

    expect(runtimeModuleLoaded).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('warns with the configuration problem and does not load the runtime when the setup is partial', async () => {
    const navidromeUsername = randomText('user');
    vi.stubEnv('NAVIDROME_URL', 'http://navidrome.test');
    vi.stubEnv('NAVIDROME_USERNAME', navidromeUsername);
    const { register } = await import('./instrumentation');

    await register();

    expect(console.warn).toHaveBeenCalledWith(
      'NaviSpot self-hosted mode is off: Self-hosted mode needs all of NAVIDROME_URL, NAVIDROME_USERNAME and NAVIDROME_PASSWORD. Missing: NAVIDROME_PASSWORD.',
    );
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(navidromeUsername);
    expect(runtimeModuleLoaded).not.toHaveBeenCalled();
  });

  it('starts the runtime when self-hosted mode is configured', async () => {
    stubSelfHostedEnv();
    getSelfHostedRuntime.mockReturnValue(null);
    startSelfHostedRuntime.mockReturnValue({ storeError: null });
    const { register } = await import('./instrumentation');

    await register();

    expect(startSelfHostedRuntime).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(console.log).toHaveBeenCalledWith('NaviSpot self-hosted mode started');
  });

  it('does nothing outside the Node.js runtime', async () => {
    stubSelfHostedEnv();
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    const { register } = await import('./instrumentation');

    await register();

    expect(runtimeModuleLoaded).not.toHaveBeenCalled();
  });
});
