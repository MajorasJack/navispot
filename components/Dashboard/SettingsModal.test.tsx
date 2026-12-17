import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { SettingsModal } from './SettingsModal';

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    navidrome: { isConnected: false, credentials: null, token: null, clientId: null },
  }),
}));

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

const renderModal = () =>
  render(
    <SettingsModal
      isOpen
      onClose={() => {}}
      layout="default"
      onLayoutChange={() => {}}
      forceExportPlaylists={false}
      onForceExportChange={() => {}}
      exportPlaylistsAsPublic={false}
      onExportPlaylistsAsPublicChange={() => {}}
    />,
  );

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

    const closedModal = (isOpen: boolean) => (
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
    rerender(closedModal(false));
    rerender(closedModal(true));

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Data' }).getAttribute('aria-selected')).toBe('true'),
    );
    expect(screen.queryByRole('tab', { name: 'Self-hosted' })).toBeNull();
  });
});
