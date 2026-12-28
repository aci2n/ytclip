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

The sources in `src/` are plain JavaScript functions and constants. `make bundle`, which the build and the client tests run first, concatenates them in the Makefile's `CLIENT_SOURCES` order, closes the strict-mode scope opened in `header.js`, and checks the syntax before replacing the installable [userscript](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js). Keep top-level names unique across files and put dependencies before their callers. Commit the generated file together with source changes. Increment its `@version` for releases and push the rebuilt bundle to `master`. Both `@updateURL` and `@downloadURL` point to the raw GitHub userscript, so installed userscript managers can detect and download newer versions. `make check` verifies the bundle in the working tree matches its source, and `make clean` preserves it.

| Module | |
|---|---|
| `youtube.js` | Everything that depends on YouTube's pages, with fallbacks for when they change |
| `server.js` | Requests to the clip server, and the stored server and key |
| `range.js` | Which times a clip can have, and how they are written |
| `dom.js`, `styles.js` | Helpers to make nodes, and the stylesheet |
| `trimmer.js` | The bar and the fields that choose the times |
| `preview.js` | Plays the chosen part in YouTube's player |
| `clips.js` | The list of clips above the bar, and the number on the button |
| `invite.js` | Guided setup and private invite activation |
| `app.js` | The button and the shortcuts, which put all this together on YouTube |
| `main.js` | Starts `app.js` or, on an invite page, `invite.js` |

Parts of the page with a state are made by a `create…` function, which returns its nodes and what others can do with it. Everything else is a plain function.

Unit tests use Node's built-in test runner and load the functions in the first three files through `node:vm`. `make test-browser` tests the whole script in headless Firefox in a few seconds, with real clicks, typing and playback, on a mock page that enforces Trusted Types. It needs only `firefox` and Node, which controls it through WebDriver BiDi. It replaces the userscript manager with stubs, so check changes to the metadata block or GM APIs in Violentmonkey itself. Never use actual YouTube media in automated tests.

## Configuration and behavior

The server and API key come from an invite. The userscript stores both together in private GM storage, so simultaneous changes cannot mix credentials across servers. Without a key, or after the server rejects it, the trimmer opens as usual but asks for an invite link instead of making clips. For local development, run the server with `PUBLIC_URL=http://127.0.0.1:8080` and activate an invite it issues. Remote origins require HTTPS.

**Add a device** in the userscript manager's menu copies a link, made by the server, that adds a key for another device to the same account. No key ever leaves its device except in requests to its server.

On an invite page, the script signals its presence through a DOM attribute and enables activation. It reads the invite code from the URL fragment only on explicit activation and registers a new key through `/api/invites/redeem` without sending the existing one. It generates that key and saves it in GM storage before the request, so activating again after a lost response sends the same key. It confirms replacement of existing credentials, replaces them once the server accepts the new key, and removes the used fragment from the current history entry. Only the status is shown in the guide. The default server and HTTP loopback hosts `localhost` and `127.0.0.1` are included in the metadata. For a custom origin, add its `/invite` URL to ytclip's user matches in your manager and refresh.

The script adds one button to the player's control bar. A click opens the trimmer with 30 seconds selected, half of them before the current moment and half after it, and another one closes it, as does a click anywhere outside the player and the trimmer. The button moves to the corner of the window on Shorts or where `src/youtube.js` cannot find a visible control bar. It is disabled for livestreams and while YouTube's player shows an ad (`#movie_player.ad-showing`), whose times are ignored.

The trimmer borrows what clipping tools have in common: a suggested selection, a bar with two handles, a preview, and times that can be typed. Its bar shows 150 seconds around the selection, because a clip would only be a few pixels wide on the whole timeline of a long video. When a handle is dropped at the edge of the bar, the bar moves on. While dragging, the script waits for the video to finish seeking before it seeks again. Otherwise, few frames would appear.

The preview is YouTube's own player, so its controls play and pause it too. The button with the length plays the selection from its start. The video always pauses when it plays to the end of the selection, and can go on from there. The browser only reports the playback position about four times a second. The script looks at every frame instead, or the preview would include some sound that the clip does not, and the position would not move evenly on the bar. The script stays away from the very end of the video, where YouTube would play the next one. Closing the trimmer leaves the playback position and play or pause state as they are. Clicks on the trimmer leave the focus where it is, because YouTube's shortcuts do not work on other focused controls. Keys typed in its fields go no further, because in fullscreen the trimmer is inside the player.

CSS anchor positioning keeps the trimmer above the button. A class moves it to the corner of the window while the button is out of view or has too little space above it. In fullscreen, it moves into the fullscreen element, because nothing else is visible there.

Nothing covers the video unless the user asks for it. A number on the button counts the clips being made. YouTube hides its controls while a video plays, and the user can be in another window by then, so a native notification shows the copied link, opens it when clicked, or says why a clip failed.

The list of clips is a native `details` element at the top of the trimmer. It expands upwards, so its arrow stays under the pointer. The script measures how much space there is at every frame, because the browser does not adapt the trimmer's height when the page scrolls. It is expanded by default and keeps its open or closed state, even if the trimmer closes in the meantime. The finished clips are loaded with the page if there is a key, so they are already there when the trimmer opens, which refreshes them.

When the trimmer opens, the script asks the server to look the video up, so that the clip is made faster. It ignores failures other than a missing or rejected key, which it forgets. The trimmer closes once the server accepts the clip, so a refused one can be tried again. Then the script polls the account's job list until the clip is ready and copies the link of its share page. It keeps polling across YouTube's navigation but not after a page load, backs off on temporary failures and gives up after a minute of them, or when the key changes. No API key is embedded in links.

To debug Firefox requests, open `about:debugging`, select This Firefox, inspect the userscript manager, and check its Network and Console panels. Server diagnostics are described in the [server guide](../server/README.md).
