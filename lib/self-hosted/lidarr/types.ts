import type { ReleaseMode } from '@/lib/self-hosted/sync/types'

export type { ReleaseMode }

export type ReleaseType = 'Album' | 'Single' | 'EP' | 'Other'

export interface SongToResolve {
  key: string
  isrc?: string
  artist: string
  album: string
  title: string
  mode: ReleaseMode
}

export interface ResolvedRelease {
  foreignAlbumId: string
  title: string
  artistName: string
  foreignArtistId: string
  releaseType: ReleaseType
  year?: number
  lidarrAlbumId?: number
  monitored?: boolean
  artistMetadataProfileId?: number
}

/** Whether a failed lookup is worth trying again soon (a busy or unreachable service) or not. */
export type ResolveErrorKind = 'temporary' | 'permanent'

export interface ResolveResult {
  key: string
  release: ResolvedRelease | null
  foundBy: 'isrc' | 'text' | null
  fellBackToAlbum: boolean
  error?: string
  errorKind?: ResolveErrorKind
}

export interface LidarrArtist {
  id?: number
  artistName: string
  foreignArtistId: string
  /** MusicBrainz's note telling the artist apart from others of the same name, such as "US hardcore band". */
  disambiguation?: string
  metadataProfileId?: number
  monitored?: boolean
}

export interface LidarrAlbum {
  id?: number
  artistId?: number
  title: string
  foreignAlbumId: string
  albumType: string
  releaseDate?: string
  monitored: boolean
  lastSearchTime?: string | null
  statistics?: { trackFileCount: number; trackCount: number; percentOfTracks: number }
  artist: LidarrArtist
}

export type LidarrErrorKind = 'unreachable' | 'unauthorised' | 'not-found' | 'bad-response'

export class LidarrError extends Error {
  readonly kind: LidarrErrorKind
  readonly status?: number

  constructor(kind: LidarrErrorKind, message: string, status?: number) {
    super(message)
    this.name = 'LidarrError'
    this.kind = kind
    this.status = status
  }
}

export interface LidarrAlbumLookup {
  lookupAlbums(term: string, signal?: AbortSignal): Promise<LidarrAlbum[]>
}
