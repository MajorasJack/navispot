export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE synced_playlists (
    spotify_playlist_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    navidrome_playlist_id TEXT,
    is_public INTEGER NOT NULL DEFAULT 0,
    snapshot_at TEXT NOT NULL,
    last_reconciled_at TEXT
  );

  CREATE TABLE release_requests (
    id INTEGER PRIMARY KEY,
    foreign_album_id TEXT NOT NULL UNIQUE,
    lidarr_album_id INTEGER,
    mode TEXT NOT NULL CHECK (mode IN ('full-release', 'single')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'searching', 'downloading', 'importing', 'in-library', 'failed', 'gave-up', 'not-found')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_search_at TEXT,
    next_check_at TEXT NOT NULL,
    last_error TEXT
  );

  CREATE INDEX idx_release_requests_next_check_at ON release_requests (next_check_at);

  CREATE TABLE playlist_tracks (
    spotify_playlist_id TEXT NOT NULL REFERENCES synced_playlists ON DELETE CASCADE,
    position INTEGER NOT NULL,
    spotify_track_id TEXT NOT NULL,
    isrc TEXT,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('matched', 'wanted', 'not-found', 'unavailable', 'skipped')),
    navidrome_song_id TEXT,
    release_request_id INTEGER REFERENCES release_requests ON DELETE SET NULL,
    last_matched_at TEXT,
    PRIMARY KEY (spotify_playlist_id, position)
  );

  CREATE INDEX idx_playlist_tracks_release_request_id ON playlist_tracks (release_request_id);
  `,
  `
  ALTER TABLE synced_playlists ADD COLUMN spotify_snapshot_id TEXT NOT NULL DEFAULT '';
  ALTER TABLE synced_playlists ADD COLUMN last_error TEXT;
  ALTER TABLE playlist_tracks ADD COLUMN track_key TEXT NOT NULL DEFAULT '';
  ALTER TABLE playlist_tracks ADD COLUMN artists_json TEXT NOT NULL DEFAULT '[]';
  CREATE UNIQUE INDEX idx_synced_playlists_navidrome_playlist_id
    ON synced_playlists (navidrome_playlist_id) WHERE navidrome_playlist_id IS NOT NULL;
  `,
  `
  ALTER TABLE synced_playlists ADD COLUMN last_attempted_at TEXT;
  `,
  `
  ALTER TABLE release_requests ADD COLUMN album_title TEXT NOT NULL DEFAULT '';
  ALTER TABLE release_requests ADD COLUMN artist_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE release_requests ADD COLUMN lidarr_artist_id INTEGER;
  ALTER TABLE release_requests ADD COLUMN lidarr_command_id INTEGER;
  ALTER TABLE release_requests ADD COLUMN search_baseline TEXT;
  ALTER TABLE release_requests ADD COLUMN state_changed_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE release_requests ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
  CREATE INDEX idx_release_requests_state ON release_requests (state);
  `,
  `
  CREATE TEMP TABLE request_links AS
    SELECT spotify_playlist_id, position, release_request_id FROM playlist_tracks WHERE release_request_id IS NOT NULL;
  CREATE TEMP TABLE requests_copy AS SELECT * FROM release_requests;
  DROP TABLE release_requests;

  CREATE TABLE release_requests (
    id INTEGER PRIMARY KEY,
    foreign_album_id TEXT NOT NULL UNIQUE,
    lidarr_album_id INTEGER,
    mode TEXT NOT NULL CHECK (mode IN ('full-release', 'single')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'searching', 'downloading', 'importing', 'in-library', 'failed', 'gave-up', 'not-found', 'needs-attention')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_search_at TEXT,
    next_check_at TEXT NOT NULL,
    last_error TEXT,
    album_title TEXT NOT NULL DEFAULT '',
    artist_name TEXT NOT NULL DEFAULT '',
    lidarr_artist_id INTEGER,
    lidarr_command_id INTEGER,
    search_baseline TEXT,
    state_changed_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    queue_item_id INTEGER,
    attention_reason TEXT
  );

  INSERT INTO release_requests (
    id, foreign_album_id, lidarr_album_id, mode, state, attempts, last_search_at, next_check_at, last_error,
    album_title, artist_name, lidarr_artist_id, lidarr_command_id, search_baseline, state_changed_at, created_at
  )
  SELECT
    id, foreign_album_id, lidarr_album_id, mode, state, attempts, last_search_at, next_check_at, last_error,
    album_title, artist_name, lidarr_artist_id, lidarr_command_id, search_baseline, state_changed_at, created_at
  FROM requests_copy;

  CREATE INDEX idx_release_requests_next_check_at ON release_requests (next_check_at);
  CREATE INDEX idx_release_requests_state ON release_requests (state);

  UPDATE playlist_tracks
  SET release_request_id = (
    SELECT link.release_request_id FROM request_links AS link
    WHERE link.spotify_playlist_id = playlist_tracks.spotify_playlist_id AND link.position = playlist_tracks.position
  )
  WHERE EXISTS (
    SELECT 1 FROM request_links AS link
    WHERE link.spotify_playlist_id = playlist_tracks.spotify_playlist_id AND link.position = playlist_tracks.position
  );

  DROP TABLE request_links;
  DROP TABLE requests_copy;

  CREATE TABLE musicbrainz_waits (
    track_key TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('full-release', 'single')),
    started_at TEXT NOT NULL,
    next_check_at TEXT NOT NULL,
    checks INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );

  CREATE INDEX idx_musicbrainz_waits_next_check_at ON musicbrainz_waits (next_check_at);
  `,
]
