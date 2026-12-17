# F4-1 Lidarr Sync: Design

**Status:** Approved
**Replaces:** the first Lidarr integration (closed PR https://github.com/betsha1830/navispot/pull/35)

## 1. Why the first attempt failed

The first integration was "send and forget": NaviSpot asked Lidarr for releases and then exported the playlist with whatever already matched. An investigation against a real Lidarr (17 December 2026) found that very little of what was sent ever reached a playlist:

| Finding | Evidence |
|---|---|
| Releases for new artists were never searched | Of 269 monitored albums under artists added since 10 December, 251 had never been searched (`lastSearchTime` empty, no history). Lidarr's `addOptions.searchForNewAlbum` did not fire when the artist was created in the same request. |
| Artists were created unmonitored | NaviSpot sent `monitored: true` with `addOptions.monitor: 'none'`; all 87 artists it created ended up unmonitored. |
| "Already in Lidarr" meant "monitored", not "downloaded" | A monitored album with no files was reported as already requested, and nothing searched for it again. |
| Nothing retries | The only indexer that grabs (Soulseek via Tubifarry) has no RSS, and Lidarr has no scheduled search for missing albums. 686 of 944 monitored-but-missing albums had never been searched. Soulseek downloads also fail often (113 failures in two days). |
| Navidrome is never told about new files | Lidarr had no connection configured, and NaviSpot never asked Navidrome to scan. Some files in Lidarr were missing from Navidrome entirely, which points to a library-path mismatch. |
| Arrivals never reached playlists | Only songs NaviSpot had sent were re-checked on a manual re-export; nothing happened automatically, and re-exported songs were appended out of order. |

Each test passed because they checked the requests NaviSpot sent, not what Lidarr and Navidrome did afterwards.

## 2. Goal

A playlist exported from Spotify ends up in Navidrome **complete and in Spotify order**, as far as the user's sources allow, **with no manual re-export**. When a song cannot be got, NaviSpot says so and why.

Non-goals: managing Lidarr generally (quality profiles, discography monitoring), replacing Lidarr's import logic, or supporting several Navidrome users per NaviSpot instance in this mode.

## 3. Principles

1. **Reconcile, don't fire and forget.** NaviSpot stores the desired playlist and keeps working towards it. Every step is re-derived from Lidarr and Navidrome rather than assumed from what was sent.
2. **Export now, fill in later.** The playlist is created immediately with the songs that exist, then corrected as more arrive. Waiting for completeness would mean waiting forever for songs that never download.
3. **Verify every hand-off.** A search counts as done once Lidarr shows it ran; a download once Lidarr imports it; an arrival once Navidrome's search finds the song.
4. **Webhooks wake, polling decides.** A Lidarr webhook only shortens the wait. Correctness never depends on receiving it.
5. **Prove it end to end.** Acceptance is a real playlist filling itself on a real Lidarr and Navidrome, not passing unit tests.

## 4. Two modes

| | Hosted mode (today) | Self-hosted mode (new) |
|---|---|---|
| Navidrome credentials | Entered in the browser | `NAVIDROME_URL`, `NAVIDROME_USERNAME`, `NAVIDROME_PASSWORD` in `.env.local`, read only on the server |
| Who calls Navidrome | The browser | The NaviSpot server |
| Lidarr sync | Not available | Available when `LIDARR_URL` and `LIDARR_API_KEY` are also set |
| Access control | Navidrome login | `NAVISPOT_ACCESS_CODE` (renamed from `LIDARR_ACCESS_CODE`), required because the server acts as the owner |

Self-hosted mode turns on when the Navidrome variables are present. Hosted mode is unchanged, so the public demo keeps working.

The Navidrome account must be an admin, because starting a library scan (`startScan`) needs admin rights. NaviSpot checks this at start-up and reports it in Settings.

## 5. Architecture

```
Browser ──► NaviSpot server ──► Spotify (playlist snapshot at export time)
                 │
                 ├── Store (SQLite file in a Docker volume)
                 ├── Reconciler (runs in the server process)
                 │      ├── Lidarr: add, monitor, search, read status
                 │      └── Navidrome: scan, match, write playlist
                 └── /api/lidarr/webhook ◄── Lidarr Connect (optional)
```

- **Store:** `node:sqlite` (built into Node 24, no native build step) in `/app/data/navispot.db`, mounted as a volume in `docker-compose.yml`.
- **Reconciler:** started once from `instrumentation.ts` (Node runtime only). A single loop with a short tick (30 seconds) that does work only for items whose next check is due. One NaviSpot instance per store is assumed and documented.
- **Reuse:** the Navidrome client and matching code run on the server as they are. The client's one `localStorage` call already handles being outside a browser.

## 6. Data model

```
SyncedPlaylist
  spotifyPlaylistId, name, navidromePlaylistId, isPublic,
  snapshotAt, lastReconciledAt

PlaylistTrack                       -- one row per position, in Spotify order
  spotifyPlaylistId, position, spotifyTrackId, isrc, title, artist, album, durationMs,
  state: matched | wanted | not-found | unavailable | skipped
  navidromeSongId?, releaseRequestId?, lastMatchedAt

ReleaseRequest                      -- one per Lidarr album, shared by playlists
  foreignAlbumId, lidarrAlbumId?, mode: full-release | single,
  state: queued | searching | downloading | importing | in-library | failed | gave-up | not-found
  attempts, lastSearchAt?, nextCheckAt, lastError?
```

A song moves `wanted` → `matched` when its release is `in-library` and Navidrome's search finds it. `not-found` means no release could be resolved. `unavailable` means its release was given up on.

## 7. Flows

### 7.1 Export

1. The browser sends the playlist's tracks, already fetched from Spotify, to `POST /api/sync/playlists`. The server stores the snapshot, so it never needs a Spotify token later.
2. The server matches every track against Navidrome (excluding missing files, as in https://github.com/betsha1830/navispot/pull/34) and writes the playlist in Spotify order.
3. Unmatched tracks are resolved to releases with the MusicBrainz ISRC lookup and Lidarr search. The user reviews them (full release or just the song) and confirms. Confirmed tracks become `wanted` with a `ReleaseRequest`.
4. Re-exporting the same Spotify playlist replaces the snapshot. It never creates a second Navidrome playlist.

### 7.2 Request

For each `ReleaseRequest`:

1. Look the album up by `lidarr:<mbid>`.
2. If the artist is missing, add it, then explicitly set the artist to monitored and leave "monitor new albums" off.
3. Make sure the album is monitored.
4. If the album already has all its files, mark it `in-library`; otherwise send an `AlbumSearch` command.
5. Record the command id, then confirm that the command completed and that the album's `lastSearchTime` changed. A search that never ran counts as a failure.

### 7.3 Status

Each due request is checked against Lidarr:

| Lidarr shows | Request becomes |
|---|---|
| Album in `/queue` | `downloading` |
| `downloadImported`, or every file present | `importing`, then `in-library` once files are present |
| `downloadFailed`, or a search with no grab | `failed`, retry scheduled |
| `albumImportIncomplete` | `failed`, retry scheduled, message shown |

### 7.4 Retry

Retries back off after 1 hour, 6 hours, 24 hours and 72 hours, then the request becomes `gave-up` and its songs become `unavailable`. At most N searches (default 3) are outstanding at once, to avoid flooding Soulseek. The user can retry any request by hand.

### 7.5 Arrival

When a request reaches `in-library`:

1. Call Navidrome `startScan` and poll `getScanStatus` until it finishes, at most once per minute across all requests.
2. Re-match only that request's tracks.
3. If Lidarr has the files but Navidrome still cannot find the songs after a scan, raise a **library path** health warning in Settings ("Lidarr has these files but Navidrome can't see them"), because this means Navidrome's library does not include Lidarr's root folder.

### 7.6 Write

After matches change, rewrite the Navidrome playlist from `PlaylistTrack` in position order using `replacePlaylistSongs`. NaviSpot only writes playlists it created, which it recognises by the Spotify id in the comment. The write is skipped when the song order is unchanged.

### 7.7 Library changes from elsewhere

When Navidrome's last scan time is newer than a playlist's `lastReconciledAt`, every `not-found` and `wanted` track in that playlist is re-matched. Songs added to the library by other means are picked up the same way.

## 8. Interface

- **Playlist list:** each synced playlist shows a progress line, for example "62 of 102 in library · 23 downloading · 3 retrying · 14 not found".
- **Playlist detail:** each track's state, with the reason for `not-found` and `unavailable`, plus "retry" and "skip".
- **Requests page:** every `ReleaseRequest` with its state, attempts and next check. This replaces the planned "Sent to Lidarr" page.
- **Settings:** connection checks for Navidrome (reachable, admin) and Lidarr (reachable, authorised), the webhook URL and secret, and health warnings.

## 9. Lidarr webhook (optional)

Set Lidarr → Settings → Connect → Webhook to `https://<navispot>/api/lidarr/webhook`, with "On Release Import", "On Grab" and "On Download Failure" ticked and the shared secret in a header. A webhook call marks the matching requests as due now. Without the webhook, the poll interval (default 5 minutes) applies.

## 10. Security

- Navidrome and Lidarr secrets are server-only variables, never `NEXT_PUBLIC_*`, and are never returned to the browser or logged.
- Every self-hosted route requires the access code, because the server acts with the owner's Navidrome and Lidarr rights.
- The webhook route checks its own secret and ignores the request body apart from ids, which it uses only as hints.
- The secret scan in CI already covers `NAVIDROME_PASSWORD`. Add `LIDARR_API_KEY` and `NAVISPOT_ACCESS_CODE`.

## 11. What carries over from the first attempt

The rebuild starts from `main`. These pure, already-tested modules are worth porting after review, rather than merging the old branch:

- MusicBrainz batched ISRC lookup and release-group selection;
- Lidarr search-term building and album picking (title normalisation, featured-credit handling);
- the TTL cache and concurrency limiter.

The request flow, sent-song tracking, dialog state and browser-side recheck are **not** carried over.

## 12. Testing

- **Unit:** state transitions for `ReleaseRequest` and `PlaylistTrack`, the retry schedule, and playlist ordering.
- **Contract:** fake Lidarr and Navidrome HTTP servers that model the lifecycle (add → search → queue → import → scan), including failed downloads, searches that never run, and files Navidrome cannot see.
- **End-to-end acceptance, required before a PR:** on the real stack, export one playlist with missing songs. Show that searches ran and the playlist filled itself in Spotify order, with no manual step, and that a given-up song is reported as unavailable.

## 13. Phases

1. **Self-hosted mode:** environment configuration, access code, store, reconciler skeleton, Settings checks.
2. **Server-side export:** snapshot, server matching, ordered write, re-match on library change. Useful without Lidarr.
3. **Lidarr requests:** resolve, review, request with a verified search, status, retry.
4. **Arrival loop:** scan, re-match, rewrite, library-path warning, webhook.
5. **Interface:** progress line, track states, requests page.

Each phase ends with its own end-to-end check on the real stack.

## 14. Decisions

1. **Store:** `node:sqlite`.
2. **Hosted mode:** kept as it is; self-hosted mode is added alongside it.
3. **Review step:** kept; the user confirms each release and its mode before anything is requested.
4. **Liked Songs:** left out of Lidarr sync at first.
