# Better-YT 2.0 build plan

Design mockup: https://claude.ai/artifact/NeeyL8ypv2Pbd2XmFA1xd6 (source of truth for screens).
Old app: `../Projects/Better-YT`. It is read from and copied, never changed.

## Rules

- Node and plain JavaScript. One SQLite database. Media folders are the master copy of the library.
- Reuse proven old modules (yt-dlp options, cookies, SponsorBlock, ffmpeg, safe file handling, accounts/OIDC, download queue, import). Do not copy `server.js`; write small route files.
- One video card, one settings row, one list component.
- Every milestone ends with something you can run and try, with tests passing.

## Milestones

| # | Build | Done when |
|---|---|---|
| 0 | Sample library in the TV-show layout; git repository; project skeleton | Jellyfin or Plex shows titles, thumbnails and order correctly |
| 1 | Database and migrations, accounts, first-run setup, Docker Compose, app shell (header, sidebar, account menu) | A fresh install reaches Home signed in as admin |
| 2 | Downloading: links, queue page, folder layout with NFO files | A pasted link downloads and appears in the library |
| 3 | Home with hero, video page, search, subscriptions and channel pages | You can use it daily to find and watch videos |
| 4 | Playlists, Watch later, Liked, play queue, SponsorBlock, comments, bell, preferences and server settings | Version 1 features complete |
| 5 | Import page, and moving your old library and data (copy, verify, keep originals) | Your real library is in 2.0 and counts match |
| 6 | Backup and restore, export/import, single sign-on, updates from tagged releases | **Version 1.0** released |

## Progress

- **0** done, except the Jellyfin/Plex check (see Still open).
- **1** done and tried in a browser, except the Docker image, which hasn't been built yet: Docker Desktop on the dev Mac reported an internal error. Sidebar drag-to-reorder moves to milestone 4 with preferences.
- **2** done: a real link downloaded, was filed in the TV-show layout, and played in the browser. Still to add: yt-dlp self-install and updates (dev uses an existing copy via YTDLP_PATH), queue schedule and days, drag-to-reorder (up/down buttons for now), cookies.
- **3** done: Home banner (10 unfinished videos, rotates every 7s, silent hover overview that pauses over buttons) with Also in progress and All/Unwatched/In progress/Watched filters; video page with resume and saved progress, channel row with Subscribe, description and Up next; "Download and play" for videos not on the server (starts playing when the download finishes); search with On this server / YouTube tabs (YouTube results cached 24h); subscriptions page and hourly checker; channel pages (banner, avatar, Subscribe, download mode, Refresh, All/Downloaded/About, search); subscribed channels in the sidebar. Downloads now retry once with another YouTube player client when YouTube refuses the stream (HTTP 403). The player is still the browser's built-in one: the custom player with SponsorBlock comes in step 4. Still to add: "For you" filter and recommendations for new accounts, the Recommended tag, Clips and Playlists tabs on channel pages.
- **4** done: Better-YT's own player (seek bar with SponsorBlock segments, volume on hover, speed, full screen, keyboard shortcuts; SponsorBlock skip/ask/show/off per category, Enter skips, Backspace undoes, H jumps to the highlight; segments fetched by hash prefix and cached 7 days); Like, Watch later (queues a download so the video is kept) and playlists with drag-to-reorder, saving YouTube playlists (list only or download all); a YouTube-style play queue (loop, shuffle, reorder, save as playlist) and autoplay with a 5-second countdown; saved comments in threads (Top/Newest); the bell (latest uploads from your channels, All/None per channel); Preferences; Server settings (Library, Downloads, Network with a Gluetun proxy, Users, System; Import videos is a placeholder until step 5); drag-to-reorder sidebar; "Download file" in every video's ⋯ menu. The browser app is now split into modules in public/js. Still to add: automatic cache cleanup (the limit is stored but nothing is deleted yet), Invidious streaming, Clips.
- **5** done: Import videos page in Server settings. The `media/import` folder (YouTube ID from the file name or a yt-dlp .info.json, details looked up on YouTube, subfolders become playlists, files moved out once filed) and moving a Better-YT 1.x library (copy or move; videos, comments, thumbnails, watch progress and watched state, likes, playlists, subscriptions and accounts with their old passwords). Videos YouTube no longer has can be filled in by hand. Tried with the real 1.x library on this Mac (copy, old library untouched). Not brought over from 1.x: clips, music, notification history, per-video download quality settings.
- **6** built: daily database snapshots (7 kept) plus before updates and restores, with list/download/delete in Server settings and `src/cli.js` to restore while stopped; Backup and restore export files with selectable parts, secrets only behind a passphrase, merge or replace (replace backs up first and asks twice); "My data" export/import for everyone; single sign-on with any OpenID Connect provider (own small client on Node's fetch and crypto with PKCE and signed ID token checks; approval for new people, linking from Preferences, admin link/unlink, SSO only after an admin has signed in with it, recovery keys, BYT_FORCE_PASSWORD_LOGIN); update check against GitHub releases with Install and Update overnight, carried out by `scripts/update.sh` on the host (backup, tag checkout, rebuild, health check, rollback). Sign-on tried in the browser against a stand-in provider. Not yet tried: `scripts/update.sh` for real (needs Docker working and a tagged release), a real provider such as Authentik. To release 1.0: set the version to 2.0.0 and tag v2.0.0.
- **7** done: yt-dlp installs itself into data/bin on first start and updates daily (stable or nightly, checked against the release's SHA2-256SUMS and test-run before replacing the working copy; Update now in Server settings → Downloads); YouTube cookies.txt upload (checked, stored with owner-only permissions, passed to yt-dlp, never shown again or exported); automatic cache cleanup (least recently used cleanable videos, never ones in anyone's Watch later, Liked or playlists or watched in the last hour, marked "Pending deletion" for 24 hours with Keep and Delete now in Server settings → Library, watching one saves it). Not tried for real: installing the actual yt-dlp binary (the release's file names and checksum format were checked against GitHub).
- **Streaming with Invidious** built: optional `streaming` Compose profile (Invidious, invidious-companion, Postgres; nothing published outside Docker); Server settings → Network takes the address, tests it and turns streaming on; videos that aren't downloaded play straight away in Better-YT's player (SponsorBlock, progress and seeking work) from Invidious's single-file streams, relayed by Better-YT with Range and only ever fetched from the configured address; a Download button keeps it; if streaming fails the page offers the download. Tried in the browser against a stand-in Invidious. Not yet tried against a real Invidious (needs Docker).
- **Video details and dislikes** built: videos that aren't downloaded show description, views, date and likes, and top comments on request ("Load comments from YouTube"); all looked-up data is deleted after 24 hours or when the video is downloaded. "Show dislikes" in Preferences (off by default) adds Return YouTube Dislike estimates.
- **Clips** built: Clip button under every video on the server opens an editor below the player (I/O keys, drag handles on a zoomed track, ±1s, looped preview, title); clips are re-encoded with ffmpeg (H.264/AAC, exact cuts) one at a time in the background and filed as Season 00 specials with .nfo, .info.json and thumbnail; Clips page (All/Mine), a page per clip (Full video from the start time, Download file, Delete), Clips tab on channel pages; Longest clip in Server settings → Library (default 1½ minutes, up to 10). Autoplay waits while the editor is open. Tried in the browser with the real ffmpeg. Not yet checked: how Jellyfin/Plex show Season 00.
- **Recommendations** built: "For you" on Home and a few mixed into "All" (Preferences: on/off and none/4/8/16), grey "Recommended" tag on suggestions not on the server, reasons under each in For you, "Not interested" with undo. Scored on the server from finished videos (fading over 30 days), subscriptions, likes, title words and newness, against ignored suggestions (shown 2+ times, never opened; dropped after 6), Not interested and abandoned channels; capped at 2 per channel and 4 per topic, with an explore slot and a shuffled tail. Candidates: unwatched library, known channels' listings, and background discovery every 4 hours (uploads of your top channels, searches from your words and recent titles). Tried in the browser with real YouTube searches. Undecided: also using the YouTube home feed through the uploaded cookies.

## After version 1

Google Takeout import (so new accounts start with history), phone layouts for the remaining screens, one-line installer when the repository goes public.

## Still open

- Jellyfin/Plex check of `sample-library/` skipped for now. Run it before your real library is moved over (milestone 5); the layout code is in one place, so changing it until then is cheap.

- Recommendations from the YouTube home feed via cookies: yes or no? (Recommendations work without it.)
- Ready-made video player library, or keep a custom one? Decide before milestone 3.
