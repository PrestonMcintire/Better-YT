# Better-YT demo

A version of Better-YT that runs entirely in the browser, for GitHub Pages. It uses the real app from `public/`, and `shim.js` answers the app's requests from `fixtures.json` instead of a server. What visitors change (likes, playlists, topics, preferences) is kept in their browser's localStorage; **Reset** in the demo note undoes it. Anything that needs a server, such as downloading, importing or backups, says it's turned off in the demo.

## Building

```bash
node demo/build.mjs
```

This writes the site to `_site/`, served from the root. `--base /Better-YT` builds it for a sub-path, as GitHub Pages serves it. The **Demo** workflow (`.github/workflows/pages.yml`) builds and publishes it whenever `public/` or `demo/` changes on `main`.

To try it locally, serve `_site/` with any static file server, for example:

```bash
cd _site && python3 -m http.server 8000
```

## Keeping it in step with the app

`test/demo.test.js` runs with `npm test` and before every deploy. It fails when:

- the app makes a request the demo doesn't answer. Add an answer to `shim.js` with `on(…)`, or add it to the list of things the demo can't do.
- the real server's answer has a field the demo's lacks. Add it to the answer in `shim.js`. If the field comes from the recorded data in `fixtures.json`, record it again.

A failed check stops the deploy, so the live demo stays on the last version that worked.

## Credits

The demo has no real footage. Each video in `media/` is a mock-up: its thumbnail as a still, silent picture at the video's real length, so the player, seeking and resume points work without playing anything. The thumbnails come from:

- *Big Buck Bunny*, *Sintel*, *Tears of Steel* and *Cosmos Laundromat*: (CC) Blender Foundation | [blender.org](https://www.blender.org), licensed under [CC BY](https://creativecommons.org/licenses/by/3.0/).
- *Spring*, *Coffee Run*, *Sprite Fright*, *Charge* and *Wing It!*: (CC) Blender Foundation | [studio.blender.org](https://studio.blender.org), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- *NASA: Best of 2026* and *NASA's Mission Control of the Future*: thumbnails courtesy of [NASA](https://www.nasa.gov). NASA doesn't endorse Better-YT.

Channels show their initial instead of their logo. The Blender and NASA names are trademarks of their owners. Thumbnails of videos that aren't in the demo library are loaded from YouTube.
