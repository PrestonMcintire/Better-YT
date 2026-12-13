# Better-YT 2.0

A self-hosted YouTube library: download, organise and watch videos on your own server.

Work in progress. See [PLAN.md](PLAN.md) for the build plan.

## Development

Requires Node 24 or newer and `ffmpeg`.

```bash
npm test
```

## Folder layout

Videos are stored so Jellyfin and Plex can read them as TV shows: each channel is a show, each upload year a season.

```text
media/channels/
└── Channel name [channel-id]/
    ├── tvshow.nfo
    ├── poster.jpg
    ├── banner.jpg
    ├── Season 00/            clips
    └── Season 2026/
        ├── Channel name - S2026E031201 - Title [video-id].mp4
        ├── Channel name - S2026E031201 - Title [video-id].nfo
        ├── Channel name - S2026E031201 - Title [video-id].info.json
        └── Channel name - S2026E031201 - Title [video-id]-thumb.jpg
```

The episode number is the upload month, day and a two-digit counter for that day. It is set once and never changes. Folders are found by the ID in brackets, so renaming a title on YouTube never moves files.

## Importing videos

- **Import folder:** put files in `media/import/` and open Server settings → Import videos. Each video needs its YouTube ID, either in the file name (`Title [dQw4w9WgXcQ].mp4`) or in a yt-dlp `.info.json` beside it; the rest is looked up. Subfolders become playlists. Imported files move out of the folder.
- **Better-YT 1.x:** on the same page, enter the old data folder (the one with `media`, `meta` and `system`). With Docker, mount it first, read-only is fine when copying:

  ```yaml
  volumes:
    - /path/to/old/better-yt/data:/old:ro
  ```

  Then enter `/old`. Copy leaves the old library as it is; Move is faster and needs no extra space but empties the old one.

## Testing the layout in Jellyfin or Plex

```bash
npm run sample
```

This writes a small fake library to `sample-library/`. Add `sample-library/channels` as a library:

- **Jellyfin:** content type *Shows*, with the *Nfo* metadata reader enabled.
- **Plex:** type *TV Shows*, with the *Plex NFO* agent.

Then check: show names, posters and banners; seasons named by year; episodes in upload order; episode titles, descriptions and thumbnails; the clip under *Specials*.
