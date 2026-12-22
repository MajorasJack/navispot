import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { SelfHostedSettings } from './SelfHostedSettings';
import { ACCESS_CODE_STORAGE_KEY, useSelfHostedStatus } from './useSelfHostedStatus';

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

const healthyChecks = {
  navidrome: { reachable: true, authenticated: true, admin: true },
  lidarr: { reachable: true, authorised: true },
  harmony: { reachable: true },
  store: { ok: true },
};

const stubStatus = (body: unknown): void => {
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body)));
};

const Harness = () => <SelfHostedSettings {...useSelfHostedStatus(true)} />;

describe('SelfHostedSettings', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hides the section when self-hosted mode is off', async () => {
    stubStatus({ enabled: false });
    const { container } = render(<Harness />);

    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toBe('');
  });

  it('renders the section once self-hosted mode is on', async () => {
    stubStatus({ enabled: true });
    const { container } = render(<Harness />);

    await waitFor(() => expect(container.textContent).toContain('Self-hosted'));
  });

  it('asks for the access code when checks are missing', async () => {
    stubStatus({ enabled: true });

    render(<Harness />);

    expect(
      await screen.findByText(
        'Enter the access code from NAVISPOT_ACCESS_CODE to manage self-hosted sync.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('That access code was not accepted.')).toBeNull();
  });

  it('says the access code was not accepted when a stored code still gets no checks', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'wrong-access-code');
    stubStatus({ enabled: true });

    render(<Harness />);

    expect(await screen.findByText('That access code was not accepted.')).toBeTruthy();
  });

  it('says how long the lockout lasts instead of refusing the code while the server is locked', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'right-access-code');
    stubStatus({ enabled: true, locked: true, retryAfterSeconds: 700 });

    render(<Harness />);

    expect((await screen.findByRole('alert')).textContent).toBe('Too many wrong access codes. Try again in 12 minutes.');
    expect(screen.queryByText('That access code was not accepted.')).toBeNull();
  });

  it('shows the admin warning for a non-admin account', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({
      enabled: true,
      checks: {
        ...healthyChecks,
        navidrome: { reachable: true, authenticated: true, admin: false },
      },
    });

    render(<Harness />);

    expect(
      await screen.findByText(
        "NaviSpot's Navidrome account must be an admin so it can start library scans.",
      ),
    ).toBeTruthy();
  });

  it('shows the Navidrome error when it is unreachable', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({
      enabled: true,
      checks: {
        ...healthyChecks,
        navidrome: { reachable: false, authenticated: false, admin: false, error: 'connect ECONNREFUSED' },
      },
    });

    render(<Harness />);

    expect(await screen.findByText('connect ECONNREFUSED')).toBeTruthy();
  });

  it('shows the Lidarr not-configured message', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({ enabled: true, checks: { ...healthyChecks, lidarr: null } });

    render(<Harness />);

    expect(
      await screen.findByText(
        'Lidarr is not configured. Set LIDARR_URL and LIDARR_API_KEY to request missing songs.',
      ),
    ).toBeTruthy();
  });

  it('shows the Lidarr error when it is not authorised', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({
      enabled: true,
      checks: {
        ...healthyChecks,
        lidarr: { reachable: true, authorised: false, error: 'Lidarr rejected the API key' },
      },
    });

    render(<Harness />);

    expect(await screen.findByText('Lidarr rejected the API key')).toBeTruthy();
  });

  it('shows Harmony with its host and an OK result', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({ enabled: true, checks: healthyChecks, harmonyUrl: 'https://harmony.example.test' });

    render(<Harness />);

    expect(await screen.findByText('Harmony (harmony.example.test)')).toBeTruthy();
  });

  it('shows the Harmony error when it cannot be reached', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({
      enabled: true,
      checks: { ...healthyChecks, harmony: { reachable: false, error: 'Harmony could not be reached' } },
      harmonyUrl: 'https://harmony.example.test',
    });

    render(<Harness />);

    expect(await screen.findByText('Harmony could not be reached')).toBeTruthy();
  });

  it('shows the store error', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({
      enabled: true,
      checks: { ...healthyChecks, store: { ok: false, error: 'EACCES: permission denied' } },
    });

    render(<Harness />);

    expect(
      await screen.findByText(
        'NaviSpot cannot write to its data folder: EACCES: permission denied',
      ),
    ).toBeTruthy();
  });

  it('shows OK for every healthy check', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'valid-access-code');
    stubStatus({ enabled: true, checks: healthyChecks });

    render(<Harness />);

    await waitFor(() => expect(screen.getAllByText('OK')).toHaveLength(4));
  });
});
