import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { SettingsModal } from './SettingsModal';

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    navidrome: { isConnected: false, credentials: null, token: null, clientId: null },
  }),
}));

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

const modal = (isOpen: boolean) => (
  <SettingsModal
    isOpen={isOpen}
    onClose={() => {}}
    layout="default"
    onLayoutChange={() => {}}
    forceExportPlaylists={false}
    onForceExportChange={() => {}}
    exportPlaylistsAsPublic={false}
    onExportPlaylistsAsPublicChange={() => {}}
  />
);

const renderModal = (isOpen: boolean = true) => render(modal(isOpen));

describe('SettingsModal self-hosted tab', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hides the self-hosted tab when self-hosted mode is off', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: false }));
    vi.stubGlobal('fetch', fetchMock);

    renderModal();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(3));
    expect(screen.queryByText('Self-hosted')).toBeNull();
  });

  it('shows the self-hosted tab when self-hosted mode is on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ enabled: true })));

    renderModal();

    expect(await screen.findByRole('tab', { name: 'Self-hosted' })).toBeTruthy();
  });

  it('returns to the data section when a refetch turns self-hosted mode off', async () => {
    let responseBody: unknown = { enabled: true };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(responseBody)));
    const { rerender } = renderModal();
    fireEvent.click(await screen.findByRole('tab', { name: 'Self-hosted' }));
    expect(screen.getByRole('tab', { name: 'Self-hosted' }).getAttribute('aria-selected')).toBe('true');
    responseBody = { enabled: false };

    rerender(modal(false));
    rerender(modal(true));

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Data' }).getAttribute('aria-selected')).toBe('true'),
    );
    expect(screen.queryByRole('tab', { name: 'Self-hosted' })).toBeNull();
  });

  it('does not fetch the status while the modal is closed', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);

    renderModal(false);
    await act(async () => {});

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches the status once each time the modal opens', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = renderModal(false);

    rerender(modal(true));
    await screen.findByRole('tab', { name: 'Self-hosted' });
    rerender(modal(false));
    rerender(modal(true));
    await screen.findByRole('tab', { name: 'Self-hosted' });
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
