"use client"

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useToast } from "@/components/Toast"
import {
  countOf,
  useLidarrReview,
  type NotFoundAlbum,
  type ReviewRow,
  type UnresolvedSong,
} from "@/components/SelfHosted/useLidarrReview"
import type { ReleaseMode } from "@/lib/self-hosted/sync/types"
import { spotifyClient, type SpotifyClient } from "@/lib/spotify/client"
import { useModalFocus } from "@/components/SelfHosted/useModalFocus"
import { ReleaseSearch } from "@/components/SelfHosted/ReleaseSearch"
import { withoutArtistQualifier } from "@/lib/matching/fuzzy"
import type { LidarrReleaseSummary } from "@/lib/self-hosted/sync/types"

export interface LidarrReviewDialogProps {
  spotifyPlaylistId: string
  playlistName: string
  accessCode: string
  /** Harmony's base URL; without it, not-found songs get no Add to MusicBrainz button. */
  harmonyUrl?: string | null
  /** Lidarr's base URL, for the link to its queue. */
  lidarrUrl?: string | null
  spotify?: Pick<SpotifyClient, "getTrack">
  onClose: () => void
  /** Called after a confirm that requested something, with how many of the playlist's songs were requested. */
  onRequested?: (requestedSongCount: number) => void
}

const WAITING_FOR_IMPORT_LABEL = "Downloaded, waiting for import in Lidarr"

const AUTO_RETRY_LABEL = "Some lookups were busy — trying them again…"

const NO_SPOTIFY_ALBUM_TITLE = "Spotify has no album for this song"

const NO_SPOTIFY_ALBUMS_TITLE = "Spotify has no album for these songs"

const SMALL_BUTTON_CLASSES =
  "px-3 py-1 text-xs font-medium text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"

const MODE_LABELS: Record<ReleaseMode, string> = {
  "full-release": "Full release",
  single: "Just the single",
}

const describeRelease = ({ artistName, year, releaseType }: ReviewRow): string =>
  [artistName, year === null ? null : String(year), releaseType].filter((part) => part !== null && part !== "").join(" · ")

const Tag = ({ label }: { label: string }): React.JSX.Element => (
  <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium border bg-zinc-100 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700">
    {label}
  </span>
)

interface ReleaseRowProps {
  row: ReviewRow
  lidarrUrl: string | null
  isDisabled: boolean
  onToggle: () => void
  onSwitchMode: (mode: ReleaseMode) => void
  onChooseAnother: (event: MouseEvent<HTMLButtonElement>) => void
  search: ReactNode
}

const ReleaseRow = ({ row, lidarrUrl, isDisabled, onToggle, onSwitchMode, onChooseAnother, search }: ReleaseRowProps): React.JSX.Element => (
  <li
    role="group"
    aria-label={row.albumTitle}
    tabIndex={-1}
    data-release-id={row.foreignAlbumId}
    className="flex gap-3 rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-blue-500 border-zinc-200 dark:border-zinc-800 p-3"
  >
    <input
      type="checkbox"
      checked={row.isTicked}
      onChange={onToggle}
      disabled={isDisabled || row.isSwitching || row.blockedReason !== null || row.waitingForImport}
      aria-label={`Request ${row.albumTitle}`}
      className="mt-1 rounded border-zinc-300 dark:border-zinc-600"
    />
    <div className="flex-1 min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{row.albumTitle}</span>
        {row.inLidarr && <Tag label="Already in Lidarr" />}
        {row.complete && <Tag label="Already downloaded" />}
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">{describeRelease(row)}</p>
      {row.waitingForImport && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          {lidarrUrl ? (
            <a href={`${lidarrUrl}/activity/queue`} target="_blank" rel="noopener noreferrer" className="underline hover:no-underline">
              {WAITING_FOR_IMPORT_LABEL}
            </a>
          ) : (
            WAITING_FOR_IMPORT_LABEL
          )}
        </p>
      )}
      {row.blockedReason !== null && (
        <p className="text-xs text-amber-700 dark:text-amber-400">{row.blockedReason}</p>
      )}
      <ul className="text-xs text-zinc-600 dark:text-zinc-400 list-disc pl-4">
        {row.songs.map((song) => (
          <li key={song.position}>
            {song.title}
            {song.artists.length > 0 && ` — ${song.artists.join(", ")}`}
          </li>
        ))}
      </ul>
      <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/60">
        {(Object.keys(MODE_LABELS) as ReleaseMode[]).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={row.mode === mode}
            disabled={isDisabled || row.isSwitching || row.mode === mode}
            onClick={() => onSwitchMode(mode)}
            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors disabled:cursor-not-allowed ${
              row.mode === mode
                ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-100"
                : "text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 cursor-pointer disabled:opacity-50"
            }`}
          >
            {MODE_LABELS[mode]}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={onChooseAnother}
        disabled={isDisabled || row.isSwitching}
        aria-label={`Wrong release? Choose another instead of ${row.albumTitle}`}
        className="block text-xs font-medium text-blue-600 hover:underline dark:text-blue-400 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
      >
        Wrong release? Choose another
      </button>
      {search}
    </div>
  </li>
)

const songLine = (song: UnresolvedSong): ReactNode => (
  <>
    <span className="text-zinc-900 dark:text-zinc-100">{song.title}</span>
    {song.artists.length > 0 && ` — ${song.artists.join(", ")}`}
    {song.error !== null && <span className="block text-zinc-500 dark:text-zinc-500">{song.error}</span>}
  </>
)

interface UnresolvedListProps {
  songs: UnresolvedSong[]
  renderAction?: (song: UnresolvedSong) => ReactNode
}

const UnresolvedList = ({ songs, renderAction }: UnresolvedListProps): React.JSX.Element => (
  <ul className="space-y-1 text-xs text-zinc-600 dark:text-zinc-400">
    {songs.map((song) => (
      <li key={song.position} className="flex items-start justify-between gap-3">
        <div className="min-w-0">{songLine(song)}</div>
        {renderAction?.(song)}
      </li>
    ))}
  </ul>
)

const AlbumError = ({ error }: { error: string | null }): React.JSX.Element | null =>
  error === null ? null : (
    <span role="alert" className="block text-red-700 dark:text-red-400">
      {error}
    </span>
  )

interface NotFoundListProps {
  albums: NotFoundAlbum[]
  renderAction: (album: NotFoundAlbum) => ReactNode
  renderBelow: (album: NotFoundAlbum) => ReactNode
}

const NotFoundList = ({ albums, renderAction, renderBelow }: NotFoundListProps): React.JSX.Element => (
  <ul className="space-y-2 text-xs text-zinc-600 dark:text-zinc-400">
    {albums.map((album) =>
      album.songs.length === 1 ? (
        <li key={album.key}>
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {songLine(album.songs[0])}
              <AlbumError error={album.error} />
            </div>
            {renderAction(album)}
          </div>
          {renderBelow(album)}
        </li>
      ) : (
        <li
          key={album.key}
          role="group"
          aria-label={album.album}
          className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-3 space-y-1"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <span className="block text-sm font-medium text-zinc-900 dark:text-zinc-100">{album.album}</span>
              {album.artist !== "" && <span className="block text-zinc-500 dark:text-zinc-400">{album.artist}</span>}
            </div>
            {renderAction(album)}
          </div>
          <ul className="list-disc pl-4 space-y-1">
            {album.songs.map((song) => (
              <li key={song.position}>{songLine(song)}</li>
            ))}
          </ul>
          <AlbumError error={album.error} />
          {renderBelow(album)}
        </li>
      ),
    )}
  </ul>
)

/** Which row's own search is open, and the songs a picked release is for. */
interface OpenSearch {
  key: string
  positions: number[]
  initialArtist: string
  initialRelease: string
  label: string
}

const searchFieldsFor = (artist: string, album: string, title: string): Pick<OpenSearch, "initialArtist" | "initialRelease"> => ({
  initialArtist: withoutArtistQualifier(artist),
  initialRelease: (album.trim() === "" ? title : album).trim(),
})

/**
 * Lets the user review the Lidarr releases a synced playlist's missing songs would be requested as, and
 * confirm which to request. Nothing is requested until Confirm is pressed. Songs whose lookup failed because
 * MusicBrainz or Lidarr was busy are listed apart, with a button to try just those again; the review also tries
 * them again once by itself a few seconds after the look-up, saying so meanwhile in a status region that stays
 * mounted so screen readers announce it. A failed wait on an album is announced as an alert. A release Lidarr has
 * downloaded and is waiting to import cannot be requested, and links to Lidarr's queue. Songs not found are
 * grouped by album and first artist, and each album gets one Add to MusicBrainz, which opens Harmony in a new
 * tab and moves its songs to Waiting for MusicBrainz, where Undo puts each back; a song whose wait could not be
 * started stays in its album with the reason.
 *
 * Every not-found album also gets Find it myself, and every release row Wrong release? Choose another; both open
 * a search of Lidarr and MusicBrainz under the row, with an Artist box filled in with the artist (without a
 * qualifier such as "(NYC)") and a Release box with the album name. When a not-found album's search finds no
 * match, it offers the album's Add to MusicBrainz too, when the album's own button would be offered and enabled. Picking a result puts the row's songs on that release, which the server checks like any it finds, so it
 * shows as an ordinary release row and takes focus (its checkbox, or the row when it cannot be ticked); a pick that
 * finishes after another search was opened leaves that search open. Requesting waits until every pick has
 * finished. Cancel closes the search and gives focus back to the link that opened it. Once the server has refused
 * the access code, Try again is disabled.
 *
 * The dialog is modal: it renders into `document.body`, the rest of the page is inert while it is open, Tab
 * stays inside it, and focus goes back to the button that opened it on close. Closing the dialog, by Cancel,
 * Close, the backdrop or Escape, aborts every request in flight; none of these close it while the confirmed
 * requests are being sent.
 */
export function LidarrReviewDialog({
  spotifyPlaylistId,
  playlistName,
  accessCode,
  harmonyUrl = null,
  lidarrUrl = null,
  spotify = spotifyClient,
  onClose,
  onRequested,
}: LidarrReviewDialogProps): React.JSX.Element {
  const toast = useToast()
  const review = useLidarrReview({ spotifyPlaylistId, accessCode, spotify, harmonyUrl })
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const isBusy = review.phase !== "ready" || review.isSubmitting || review.isRetrying
  const trapTab = useModalFocus(rootRef, panelRef)
  const isClosable = !review.isSubmitting
  const [openSearch, setOpenSearch] = useState<OpenSearch | null>(null)
  const openSearchRef = useRef<OpenSearch | null>(null)
  const searchTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [pickedRelease, setPickedRelease] = useState<{ foreignAlbumId: string } | null>(null)
  const focusedPickRef = useRef<{ foreignAlbumId: string } | null>(null)

  useEffect(() => {
    openSearchRef.current = openSearch
  }, [openSearch])

  useEffect(() => {
    if (pickedRelease === null || focusedPickRef.current === pickedRelease) return
    focusedPickRef.current = pickedRelease
    const row = [...(panelRef.current?.querySelectorAll<HTMLElement>("[data-release-id]") ?? [])].find(
      (element) => element.dataset.releaseId === pickedRelease.foreignAlbumId,
    )
    const checkbox = row?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    ;(checkbox && !checkbox.disabled ? checkbox : (row ?? panelRef.current))?.focus()
  }, [pickedRelease])

  const startSearch = (event: MouseEvent<HTMLButtonElement>, search: OpenSearch): void => {
    searchTriggerRef.current = event.currentTarget
    setOpenSearch(search)
  }

  const cancelSearch = (): void => {
    setOpenSearch(null)
    searchTriggerRef.current?.focus()
  }

  const pickFromSearch = async (search: OpenSearch, release: LidarrReleaseSummary): Promise<string | null> => {
    const reason = await review.pickRelease(search.positions, release.foreignAlbumId)
    if (reason !== null || openSearchRef.current !== search) return reason
    openSearchRef.current = null
    setOpenSearch(null)
    setPickedRelease({ foreignAlbumId: release.foreignAlbumId })
    return null
  }

  const renderSearch = (key: string, album: NotFoundAlbum | null = null): ReactNode =>
    openSearch?.key === key && (
      <ReleaseSearch
        initialArtist={openSearch.initialArtist}
        initialRelease={openSearch.initialRelease}
        label={openSearch.label}
        accessCode={accessCode}
        isDisabled={isBusy}
        onPick={(release) => pickFromSearch(openSearch, release)}
        onCancel={cancelSearch}
        addToMusicBrainz={
          album !== null && harmonyUrl && !album.hasNoSpotifyAlbum
            ? { onAdd: () => handleAddToMusicBrainz(album), isDisabled: isBusy || album.isUpdatingWait }
            : null
        }
      />
    )
  const closeIfAllowed = (): void => {
    if (isClosable) onClose()
  }

  useEffect(() => {
    if (!isClosable) return
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose()
    }
    document.addEventListener("keydown", closeOnEscape)
    return () => document.removeEventListener("keydown", closeOnEscape)
  }, [onClose, isClosable])

  const handleConfirm = async (): Promise<void> => {
    const submitted = await review.submit()
    if (submitted === null) return
    if (submitted.requestIds.length === 0) {
      toast.showError("Nothing to request: these songs are no longer missing")
      return
    }
    toast.showSuccess(`Asked Lidarr for ${countOf(submitted.requestIds.length, "release")}`)
    onRequested?.(submitted.linkedTracks)
    onClose()
  }

  const handleAddToMusicBrainz = (album: NotFoundAlbum): void => {
    void review.addToMusicBrainz(
      album.songs.map((song) => song.position),
      window.open("about:blank", "_blank"),
    )
  }

  const albumSearchKey = (album: NotFoundAlbum): string => `album:${album.key}`

  const renderNotFoundActions = (album: NotFoundAlbum): ReactNode => (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <button
        type="button"
        onClick={(event) =>
          startSearch(event, {
            key: albumSearchKey(album),
            positions: album.songs.map((song) => song.position),
            ...searchFieldsFor(album.artist, album.album, album.songs[0].title),
            label: `Find the release for ${album.songs.length === 1 ? album.songs[0].title : album.album}`,
          })
        }
        disabled={isBusy || album.isUpdatingWait}
        aria-expanded={openSearch?.key === albumSearchKey(album)}
        className={SMALL_BUTTON_CLASSES}
      >
        Find it myself
      </button>
      {harmonyUrl && (
        <button
          type="button"
          onClick={() => handleAddToMusicBrainz(album)}
          disabled={isBusy || album.isUpdatingWait || album.hasNoSpotifyAlbum}
          title={album.hasNoSpotifyAlbum ? (album.songs.length === 1 ? NO_SPOTIFY_ALBUM_TITLE : NO_SPOTIFY_ALBUMS_TITLE) : undefined}
          className={SMALL_BUTTON_CLASSES}
        >
          Add to MusicBrainz
        </button>
      )}
    </div>
  )

  const renderUndo = (song: UnresolvedSong): ReactNode => (
    <button
      type="button"
      onClick={() => void review.undoWait(song.position)}
      disabled={isBusy || song.isUpdatingWait}
      className={`shrink-0 ${SMALL_BUTTON_CLASSES}`}
    >
      Undo
    </button>
  )

  const hasNothingToReview =
    review.phase === "ready" &&
    review.error === null &&
    review.rows.length === 0 &&
    review.notFound.length === 0 &&
    review.waiting.length === 0 &&
    review.busy.length === 0

  return createPortal(
    <div
      ref={rootRef}
      className="fixed inset-0 z-[60] flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lidarr-review-title"
      onKeyDown={trapTab}
    >
      <div
        data-testid="lidarr-review-backdrop"
        className="absolute inset-0 bg-black/50 dark:bg-black/70 backdrop-blur-sm"
        onClick={closeIfAllowed}
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        className="relative w-full max-w-2xl mx-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xl flex flex-col max-h-[90vh] outline-none"
      >
        <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 px-6 py-4">
          <div className="min-w-0">
            <h2 id="lidarr-review-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
              Find missing songs in Lidarr
            </h2>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 truncate">{playlistName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={!isClosable}
            aria-label="Close"
            className="rounded-md p-1.5 disabled:cursor-not-allowed disabled:opacity-50 text-zinc-500 hover:text-zinc-900 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:text-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {review.phase === "loading" && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">Loading the playlist…</p>
          )}
          {review.phase === "resolving" && (
            <div aria-live="polite" className="space-y-2">
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                {`Looking up ${review.progress.done} of ${countOf(review.progress.total, "song")}…`}
              </p>
              <div className="h-2 bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-blue-500 transition-all duration-300"
                  style={{
                    width: `${review.progress.total > 0 ? Math.round((review.progress.done / review.progress.total) * 100) : 0}%`,
                  }}
                />
              </div>
            </div>
          )}
          <p role="status" className="text-sm text-zinc-600 dark:text-zinc-400 empty:m-0">
            {review.isRetryingAutomatically ? AUTO_RETRY_LABEL : ""}
          </p>
          {review.error !== null && (
            <p
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
            >
              {review.error}
            </p>
          )}
          {hasNothingToReview && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">No missing songs to look up.</p>
          )}
          {review.rows.length > 0 && (
            <ul className="space-y-3">
              {review.rows.map((row) => (
                <ReleaseRow
                  key={row.foreignAlbumId}
                  row={row}
                  lidarrUrl={lidarrUrl}
                  isDisabled={isBusy}
                  onToggle={() => review.toggleRow(row.foreignAlbumId)}
                  onSwitchMode={(mode) => void review.switchMode(row.foreignAlbumId, mode)}
                  onChooseAnother={(event) =>
                    startSearch(event, {
                      key: `release:${row.foreignAlbumId}`,
                      positions: row.songs.map((song) => song.position),
                      ...searchFieldsFor(row.songs[0]?.artists[0] ?? row.artistName, row.songs[0]?.album ?? row.albumTitle, row.songs[0]?.title ?? ""),
                      label: `Find another release for ${row.albumTitle}`,
                    })
                  }
                  search={renderSearch(`release:${row.foreignAlbumId}`)}
                />
              ))}
            </ul>
          )}
          {review.busy.length > 0 && (
            <section aria-labelledby="lidarr-busy-title" className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <h3 id="lidarr-busy-title" className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  {`${countOf(review.busy.length, "song")} could not be looked up`}
                </h3>
                <button
                  type="button"
                  onClick={() => void review.retryBusy()}
                  disabled={isBusy || review.isSwitching || review.isCodeRefused}
                  className={SMALL_BUTTON_CLASSES}
                >
                  {review.isRetrying ? "Trying again…" : "Try again"}
                </button>
              </div>
              <UnresolvedList songs={review.busy} />
            </section>
          )}
          {review.notFound.length > 0 && (
            <section aria-labelledby="lidarr-not-found-title" className="space-y-2">
              <h3 id="lidarr-not-found-title" className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Not found in Lidarr
              </h3>
              <NotFoundList
                albums={review.notFoundAlbums}
                renderAction={renderNotFoundActions}
                renderBelow={(album) => renderSearch(albumSearchKey(album), album)}
              />
            </section>
          )}
          {review.waiting.length > 0 && (
            <section aria-labelledby="lidarr-waiting-title" className="space-y-2">
              <h3 id="lidarr-waiting-title" className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                Waiting for MusicBrainz
              </h3>
              <UnresolvedList songs={review.waiting} renderAction={renderUndo} />
            </section>
          )}
        </div>

        <div className="flex justify-end gap-3 border-t border-zinc-200 dark:border-zinc-800 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={!isClosable}
            className="px-4 py-2 text-sm font-medium text-zinc-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-lg transition-colors cursor-pointer hover:shadow-md"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={isBusy || review.isSwitching || review.isPicking || review.tickedCount === 0}
            className="px-4 py-2 text-sm font-medium text-white bg-green-600 hover:bg-green-700 dark:bg-green-600 dark:hover:bg-green-500 rounded-lg transition-colors cursor-pointer hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:shadow-none"
          >
            {`Request ${countOf(review.tickedCount, "release")}`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
