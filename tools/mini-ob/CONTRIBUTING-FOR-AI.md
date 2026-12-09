# mini-ob Development & Release Guide

## Release Versioning & Cache Busting

1. Prepend a new entry to `RELEASES` at the top of `tools/mini-ob/app.js` for user-facing changes.
2. Bump the `?v=X.Y.Z` query string on `./style.css?v=...` and `./app.js?v=...` in `tools/mini-ob/index.html` to match `APP_VERSION`.
3. If you add new static asset files, add them to `ASSET_PATHS` in `tools/mini-ob/sw.js`.

## Storage & Sync Architecture

- **Local**: IndexedDB (`mini_ob_db`, v2) stores vaults, notes (with `baseContent`/`basePath`/`remoteVersion` for 3-way merge), per-note version history snapshots (`revisions`), and content-addressed SHA-256 image Blobs. Single global settings live in `localStorage` under `mini_ob.settings.v1`, while Cloudflare credentials reuse `roland.sync.cf.v1`.
- **Cloudflare**: Reuses `tools/shared/cf-sync-worker/` (`/api/ob/*`): D1 tables (`ob_meta`, `ob_vaults`, `ob_notes`, `ob_note_revisions`) for incremental delta sync by monotonic `server_seq`, per-note optimistic locking (`version`), and server-side note revision snapshots, plus R2 bucket `OB_IMAGES` (with automatic D1 `ob_images` fallback) for immutable SHA-256 images.
