import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { ACCESS_CODE_STORAGE_KEY, subscribeToAccessCodeSaves, useSelfHostedStatus } from './useSelfHostedStatus';

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

describe('useSelfHostedStatus', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('fetches status with the stored access code', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'stored-code-123');

    const { result } = renderHook(() => useSelfHostedStatus(true));

    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/self-hosted/status');
    expect(init.headers['X-NaviSpot-Access-Code']).toBe('stored-code-123');
    expect(result.current.accessCode).toBe('stored-code-123');
  });

  it('saves the access code and refetches', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    fetchMock.mockClear();

    act(() => result.current.saveAccessCode('new-access-code-1'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][1].headers['X-NaviSpot-Access-Code']).toBe('new-access-code-1');
    expect(window.localStorage.getItem(ACCESS_CODE_STORAGE_KEY)).toBe('new-access-code-1');
    expect(result.current.accessCode).toBe('new-access-code-1');
  });

  it('refetches when refresh is called', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    fetchMock.mockClear();

    act(() => result.current.refresh());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it('reports disabled when the initial request is rejected', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));

    const { result } = renderHook(() => useSelfHostedStatus(true));

    await waitFor(() => expect(result.current.status).toEqual({ enabled: false }));
    expect(result.current.isLoading).toBe(false);
  });

  it('reports disabled when the initial response is not ok', async () => {
    fetchMock.mockResolvedValue(new Response('{"enabled":true}', { status: 500 }));

    const { result } = renderHook(() => useSelfHostedStatus(true));

    await waitFor(() => expect(result.current.status).toEqual({ enabled: false }));
  });

  it('keeps the last known status when a refresh is rejected', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));
    fetchMock.mockRejectedValue(new Error('network down'));

    act(() => result.current.refresh());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.status).toEqual({ enabled: true });
  });

  it('keeps the last known status when a refresh response is not ok', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));
    fetchMock.mockResolvedValue(new Response('{"enabled":false}', { status: 502 }));

    act(() => result.current.refresh());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.status).toEqual({ enabled: true });
  });

  it('does not fetch status while inactive', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(false));

    await act(async () => {});

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBeNull();
  });

  it('fetches status once each time it becomes active', async () => {
    const { result, rerender } = renderHook(({ isActive }) => useSelfHostedStatus(isActive), {
      initialProps: { isActive: true },
    });
    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));

    rerender({ isActive: false });
    rerender({ isActive: true });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the last known status while inactive', async () => {
    const { result, rerender } = renderHook(({ isActive }) => useSelfHostedStatus(isActive), {
      initialProps: { isActive: true },
    });
    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));

    rerender({ isActive: false });

    expect(result.current.status).toEqual({ enabled: true });
  });

  it('gives every open status the access code saved by one of them', async () => {
    const { result: settings } = renderHook(() => useSelfHostedStatus(true));
    const { result: dashboard } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(dashboard.current.status).not.toBeNull());
    fetchMock.mockClear();

    act(() => settings.current.saveAccessCode('shared-access-code'));

    await waitFor(() => expect(dashboard.current.accessCode).toBe('shared-access-code'));
    expect(fetchMock.mock.calls.map(([, init]) => init.headers['X-NaviSpot-Access-Code'])).toEqual([
      'shared-access-code',
      'shared-access-code',
    ]);
  });

  it('updates the status shown elsewhere once the saved code is accepted', async () => {
    const { result: settings } = renderHook(() => useSelfHostedStatus(true));
    const { result: dashboard } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(dashboard.current.status).toEqual({ enabled: true }));
    fetchMock.mockImplementation(async () => jsonResponse({ enabled: true, checks: {} }));

    act(() => settings.current.saveAccessCode('accepted-access-code'));

    await waitFor(() => expect(dashboard.current.status).toEqual({ enabled: true, checks: {} }));
  });

  it('takes an inactive status to the saved code without fetching', async () => {
    const { result: settings } = renderHook(() => useSelfHostedStatus(true));
    const { result: closed } = renderHook(() => useSelfHostedStatus(false));
    await waitFor(() => expect(settings.current.status).not.toBeNull());
    fetchMock.mockClear();

    act(() => settings.current.saveAccessCode('quiet-access-code'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(closed.current.accessCode).toBe('quiet-access-code');
  });

  it('follows an access code saved in another tab', async () => {
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(result.current.status).not.toBeNull());
    fetchMock.mockClear();

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: ACCESS_CODE_STORAGE_KEY, newValue: 'other-tab-code' }));
    });

    await waitFor(() => expect(result.current.accessCode).toBe('other-tab-code'));
    expect(fetchMock.mock.calls[0][1].headers['X-NaviSpot-Access-Code']).toBe('other-tab-code');
  });

  it('asks again once the lockout has passed', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(async () => jsonResponse({ enabled: true, locked: true, retryAfterSeconds: 120 }));
    const { result } = renderHook(() => useSelfHostedStatus(true));
    await act(async () => {});
    fetchMock.mockImplementation(async () => jsonResponse({ enabled: true, checks: {} }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(result.current.status).toEqual({ enabled: true, checks: {} });
  });

  it('does not ask again before the lockout has passed', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => jsonResponse({ enabled: true, locked: true, retryAfterSeconds: 120 }));
    renderHook(() => useSelfHostedStatus(true));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(119_000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tells subscribers when a code is saved, even the same one again', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'same-access-code');
    const listener = vi.fn();
    const unsubscribe = subscribeToAccessCodeSaves(listener);
    const { result } = renderHook(() => useSelfHostedStatus(true));

    act(() => result.current.saveAccessCode('same-access-code'));
    unsubscribe();

    expect(listener).toHaveBeenCalledWith('same-access-code');
  });

  it('stops telling a subscriber once it unsubscribes', async () => {
    const listener = vi.fn();
    subscribeToAccessCodeSaves(listener)();
    const { result } = renderHook(() => useSelfHostedStatus(true));

    act(() => result.current.saveAccessCode('later-access-code'));

    expect(listener).not.toHaveBeenCalled();
  });
});
