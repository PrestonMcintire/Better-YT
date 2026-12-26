# Roadmap

Better-YT 2.0 is feature complete and in testing before its first release.

## Tested

- 97 automated tests (`npm test`), run on every change. They use stand-ins for yt-dlp and ffmpeg.
- Stress tests on throwaway servers: junk input to every API route, a 10,000-video library, 50 people at once streaming and browsing, a minute of random queue, cleanup and delete actions, and a 2,000-video import. No crashes, no lost or wrongly deleted videos, no leaks.
- Real downloads with yt-dlp, real clip cutting with ffmpeg, and real searches on YouTube.
- Single sign-on against a real Authelia 4.39.
- The Docker image and Compose file, on Docker Desktop for Mac.

## Not tried for real yet

- `scripts/update.sh` with a tagged release, including a forced rollback.
- Streaming through a real Invidious with invidious-companion (YouTube refused the companion from the test address).
- How Jellyfin and Plex show the library, especially clips under Season 00 (`npm run sample` makes a test library).
- yt-dlp installing itself on a fresh server (the release file names and checksums were checked against GitHub).

## Next

- Let people from your sign-on provider in automatically, and make someone an admin from a provider group.
- A fixed public address setting, so sign-on redirects don't depend on how the server is reached.
- Phone layouts for the remaining screens.
- A one-line installer.
- Google Takeout import, so new accounts can start with their YouTube history.

## Undecided

- Using the YouTube home feed (through uploaded cookies) for suggestions. Suggestions work without it.
