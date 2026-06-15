feat: YT Playlist Deduplicator extension with reliable removal
Scan playlists for duplicate videos and remove extras via YouTube's
internal playlist/edit API, with a language-agnostic DOM-menu fallback
that re-scans after each removal. Reports the real removed count and
falls back automatically when the API path is rejected.
