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

## Backups

Better-YT copies its database every day into `data/backups/` (the last 7 are kept) and before every update; Server settings → System lists them. Video files aren't included: the media folder is their master copy, so back that up your usual way.

To put a database copy back, stop Better-YT first:

```bash
docker compose stop better-yt
docker compose run --rm better-yt node src/cli.js list
docker compose run --rm better-yt node src/cli.js restore better-yt-auto-2026-12-13T04-55-44Z.db
docker compose up -d
```

Server settings → System → Backup and restore saves settings, accounts, lists, progress, subscriptions and preferences as a file (passwords and secrets only with a passphrase), and restores one by merging or replacing. Everyone can export and import their own data under Preferences → My data.

## Single sign-on

Server settings → Sign-in works with any OpenID Connect provider (Authentik, Authelia, Keycloak, Google…). Give the provider the redirect address shown there, fill in the issuer, client ID and secret, and press Test sign-in. New people who sign in this way wait for approval under Users; accounts are never matched by email. "Single sign-on only" can be switched on once an admin has signed in with SSO. If the provider breaks, use a recovery key (Preferences → Signing in), or start Better-YT with `BYT_FORCE_PASSWORD_LOGIN=1`.

## Updates

Better-YT checks GitHub for new releases twice a day and shows them in Server settings → System. It never controls Docker: installing is done by `scripts/update.sh` on the server, which backs up the database, checks out the release tag, rebuilds, waits for the health check, and goes back to the previous version and database if the new one doesn't start.

```bash
crontab -e
*/10 * * * * cd /opt/better-yt && scripts/update.sh --cron >> data/update/helper.log 2>&1
```

With the cron job, pressing Install in the app is picked up within ten minutes; "Update overnight" installs new releases between 2 and 5 am. While the repository is private, set `BETTER_YT_UPDATE_TOKEN` (a GitHub token that can read it) for the check to work.

## Channel pages

A channel page starts with its 30 most recent uploads. **Show more videos** pages through the rest, 60 at a time: the first time, Better-YT lists the whole channel from YouTube (titles only, nothing is downloaded; about 10 seconds for a few hundred videos) and keeps that list for a week. Searching a channel's page covers every upload the same way, listing the whole channel first if needed. Old uploads found this way never count as new in Subscriptions or the bell.

## Recommendations

Home suggests videos for each person, worked out on the server with no AI and no YouTube account. Candidates are unwatched videos on the server, recent uploads of channels the server knows, recent uploads of the channels you watch most, and a few YouTube searches built from the words in what you watch and like (refreshed in the background every 4 hours). Each gets one score from channels you finish videos from (fading over a month), subscriptions, likes, matching title words and newness, minus videos shown several times but never opened, "Not interested" and channels you give up on early. At most two per channel and four per topic, one slot for a channel you don't know, and a slightly shuffled tail keep it varied.

**For you** on Home shows them all, with the reason under each; **All** mixes a few in (Preferences: none, 4, 8 or 16). Recommended videos that aren't on the server carry a grey "Recommended" tag. Each video's ⋯ menu has **Not interested**. Only those search words and channel IDs go to YouTube; watch history never leaves the server.

**Topics** come in two kinds, each a YouTube search (40 results, refreshed every 4 hours, shared by everyone who picks the same topic):

- **Topics for suggestions** (Preferences → Recommendations → Topics) are mixed into For you and All, with the reason "Because you like …". Add your own, or let Better-YT add some from words that keep coming up in what you watch and like (marked "auto", reason "Because you watch videos about …"). With little history yet, the start of your last finished video's title stands in (like "bruh sound effect") until repeated words take over. Click a topic to pause it; remove an automatic one and it won't be added again. Every suggestion that came from a topic also has **Stop suggesting "…"** in its ⋯ menu. Any suggestion's ⋯ menu also has **Don't suggest from …**, which keeps that channel out of suggestions and topic tabs (let it back in under "Channels not suggested" in Preferences). "Add topics automatically" turns the automatic ones off.
- **Topic tabs** (**+ Topic** on Home, or Preferences) are added by hand only. Each gets its own tab on Home with everything found for it, and isn't mixed into suggestions.

In Preferences, each person can turn recommendations off completely, or choose where they come from: channels they subscribe to, channels they watch, automatic topics and videos on this server. Admins can turn recommendations off for everyone, or keep them but stop all topic searches (followed topics included), in Server settings → Library.

## Clips

Press **Clip** under any video on the server to cut a piece of it: set the start and end with the I and O keys (or drag the handles), preview it on a loop, give it a name and save. Clips are cut exactly by re-encoding with ffmpeg in the background, then filed as their own files under the channel's `Season 00` folder (`Channel - S00E0001 - Title [clip-xxxxxxxx].mp4`, with an .nfo, an .info.json naming the source video and times, and a thumbnail), so Jellyfin and Plex list them as specials. They're never removed by cache cleanup, and stay if the source video is deleted. Admins set the longest allowed clip in Server settings → Library (1½ minutes by default, up to 10).

## Videos that aren't downloaded

Opening a video that isn't on the server looks up its details with yt-dlp: description, views, upload date and likes. Its top comments are fetched only when someone clicks **Load comments from YouTube**. Both are deleted after 24 hours, or as soon as the video is downloaded, since the download saves its own copy.

YouTube no longer shows dislikes. Each person can turn on **Show dislikes** in Preferences to see estimates from [Return YouTube Dislike](https://returnyoutubedislike.com). It's off by default, because the server then tells that service which videos are opened (only the video ID, from the server's address). Set `RYD_URL` to use a different instance.

## Streaming with Invidious (optional)

Plays videos that aren't on your server straight away, without downloading them, through your own Invidious and invidious-companion. Better-YT never contacts any other instance.

1. In `.env`, set `INVIDIOUS_COMPANION_KEY` and `INVIDIOUS_HMAC_KEY` to two different random strings (`pwgen 16 1`).
2. Start everything with the streaming profile:

   ```bash
   docker compose --profile streaming up -d
   ```

3. In Server settings → Network, enter `http://invidious:3000`, press Test, then turn streaming on.

If streaming never starts and `docker compose logs companion` shows "Failed to validate PO token" with status 403, YouTube is refusing the companion from your address. Invidious's advice: keep the images up to date (`docker compose --profile streaming pull`), change your public IP, or set `INVIDIOUS_PROXY` in `.env` to a proxy such as Gluetun. Better-YT keeps working meanwhile: videos are downloaded instead.

Streams are single files that browsers play directly, usually 360p and sometimes 720p; press Download on the video page for full quality. If streaming fails for a video, the page offers the download instead. Not yet tried against a real Invidious.

## Testing the layout in Jellyfin or Plex

```bash
npm run sample
```

This writes a small fake library to `sample-library/`. Add `sample-library/channels` as a library:

- **Jellyfin:** content type *Shows*, with the *Nfo* metadata reader enabled.
- **Plex:** type *TV Shows*, with the *Plex NFO* agent.

Then check: show names, posters and banners; seasons named by year; episodes in upload order; episode titles, descriptions and thumbnails; the clip under *Specials*.
