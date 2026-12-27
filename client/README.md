# ytclip userscript

The root [user guide](../README.md) explains installation and everyday usage.

The script targets Firefox with Violentmonkey and uses modern JavaScript and standard GM APIs. Violentmonkey's content-context metadata is included to support pages with strict CSP. Tampermonkey and Chrome are optional and not regularly tested. The UI is constructed using DOM APIs without assigning HTML strings, inside a shadow root that isolates its styles from YouTube.

## Build and test

Run from the repository root:

```sh
make build
make test-client
make check
```

`make bundle`, which the build and the client tests run first, concatenates the files listed in the Makefile's `CLIENT_SOURCES` to produce the readable, installable [userscript](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js). Commit the generated file together with source changes. Increment its `@version` for releases and push the rebuilt bundle to `master`. Both `@updateURL` and `@downloadURL` point to the raw GitHub userscript, so installed userscript managers can detect and download newer versions. `make check` verifies the bundle in the working tree matches its source, and `make clean` preserves it.

`src/youtube.js` holds everything that depends on YouTube's pages, with fallbacks for when they change. `src/clips.js` talks to the clip server and tracks the clips made with the key. `src/core.js` holds pure functions, and `src/app.js` the panel.

Client unit tests use Node's built-in test runner and a small DOM/GM API fixture. `make test-browser` runs the main flows in headless Firefox in a few seconds, with real clicks, typing and playback, on a mock page that enforces Trusted Types. It needs only `firefox` and Node, which controls it through WebDriver BiDi. It replaces the userscript manager with stubs, so check changes to the metadata block or GM APIs in Violentmonkey itself. Never use actual YouTube media in automated tests.

## Configuration and behavior

The default origin is `https://ytclip.i2n.duckdns.org`; local development can configure `http://127.0.0.1:8080` using **Set clip server** in the userscript manager's menu, which discards the key so it never reaches another server. Existing saved server choices are preserved on script updates. Remote origins require HTTPS. The userscript stores its server origin and API key privately through GM storage and configures credentials in native dialogs, outside the page DOM.

Times are `M:SS` or `H:MM:SS` with up to three decimals; the API receives integer milliseconds. An end beyond the video is rejected before submitting. Times are not captured while YouTube's player shows an ad (`#movie_player.ad-showing`). A button in the player's control bar opens the panel. A corner button shows progress and results, and replaces the player's button on Shorts or where `src/youtube.js` cannot find the control bar. The panel is non-modal. It initializes the start position from the player and offers playback capture buttons for both boundaries. Moving to another video clears the times. The control hides in fullscreen, and `@noframes` keeps it out of embeds.

When the user first sets or types a time or clicks **Preview**, the script asks the server to look the video up, so that the clip starts faster. It ignores failures. Merely opening the panel sends no lookup.

Privileged GM requests send the API key to create clips and to list the clips made with it. The list comes from the server, so every browser using a key shows the same history. The script loads it when the panel opens, then polls while any clip is pending. Pending IDs are kept in GM storage to resume after a page load. Polling stops on terminal errors and backs off on temporary failures. Once complete, **Open** and **Copy link** both use the share page. No API key is embedded in links.

To debug Firefox requests, open `about:debugging`, select This Firefox, inspect the userscript manager, and check its Network and Console panels. Server diagnostics are described in the [server guide](../server/README.md).
