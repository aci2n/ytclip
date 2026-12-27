# ytclip userscript

The root [user guide](../README.md) explains installation and everyday usage.

The script targets Firefox with Violentmonkey and uses modern JavaScript and standard GM APIs. Violentmonkey's content-context metadata is included to support pages with strict CSP. Tampermonkey and Chrome are optional and not regularly tested. The UI is constructed using DOM APIs without assigning HTML strings.

## Build and test

Run from the repository root:

```sh
make build
make test-client
make check
```

`make bundle`, which the build and the client tests run first, concatenates the files listed in the Makefile's `CLIENT_SOURCES` to produce the readable, installable [userscript](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js). Commit the generated file together with source changes. Increment its `@version` for releases and push the rebuilt bundle to `master`. Both `@updateURL` and `@downloadURL` point to the raw GitHub userscript, so installed userscript managers can detect and download newer versions. `make check` verifies the bundle in the working tree matches its source, and `make clean` preserves it.

`src/youtube.js` holds everything that depends on YouTube's pages, with fallbacks for when they change. `src/server.js` talks to the clip server, and `src/app.js` is the button and its bubble.

Unit tests use Node's built-in test runner and cover the first two. `make test-browser` tests the whole script in headless Firefox in a few seconds, with real clicks, typing and playback, on a mock page that enforces Trusted Types. It needs only `firefox` and Node, which controls it through WebDriver BiDi. It replaces the userscript manager with stubs, so check changes to the metadata block or GM APIs in Violentmonkey itself. Never use actual YouTube media in automated tests.

## Configuration and behavior

The default origin is `https://ytclip.i2n.duckdns.org`; local development can configure `http://127.0.0.1:8080` using **Set clip server** in the userscript manager's menu, which discards the key so it never reaches another server. Existing saved server choices are preserved on script updates. Remote origins require HTTPS. The userscript stores its server origin and API key privately through GM storage and configures credentials in native dialogs, outside the page DOM.

The script adds one button to the player's control bar. The first click starts a clip at the playback position and the second one ends it there, so YouTube's own controls choose the times. Clicking before the start moves it, and the length stops at two minutes. The API receives whole seconds in milliseconds, with the start rounded down and the end up. The button moves to the corner of the window on Shorts or where `src/youtube.js` cannot find a visible control bar. It is disabled for livestreams and while YouTube's player shows an ad (`#movie_player.ad-showing`), whose times are ignored.

The bubble has a row for the open clip and one for each clip being made. CSS anchor positioning keeps it above the button, or in the corner of the window when the button is out of view or the browser lacks support. In fullscreen, it moves into the fullscreen element, because nothing else is visible there.

When a clip starts, the script asks the server to look the video up, so that the clip is made faster. It ignores failures other than a rejected key, which it forgets and asks for again. Then it polls the key's job list until the clip is ready and copies the link of its share page. It keeps polling across YouTube's navigation but not after a page load, backs off on temporary failures and gives up after a minute of them. No API key is embedded in links.

To debug Firefox requests, open `about:debugging`, select This Firefox, inspect the userscript manager, and check its Network and Console panels. Server diagnostics are described in the [server guide](../server/README.md).
