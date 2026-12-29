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

Unit tests use Node's built-in test runner and load the functions in the first three files through `node:vm`. `make test-browser` tests the whole script in headless Firefox in a few seconds, with real clicks, typing and playback, on a mock page that enforces Trusted Types. It needs only `firefox` and Node 22.7+, which controls it through WebDriver BiDi. It replaces the userscript manager with stubs, so check changes to the metadata block or GM APIs in Violentmonkey itself. Never use actual YouTube media in automated tests.

## Server and key

The server and API key come from an invite. The userscript stores both together in private GM storage, so simultaneous changes cannot mix credentials across servers. For local development, run the server with `PUBLIC_URL=http://127.0.0.1:8080` and activate an invite it issues. Remote origins require HTTPS.

### Activating an invite

The metadata matches the `/invite` guide of the default server and of the HTTP loopback hosts `localhost` and `127.0.0.1`. For a custom origin, the guide explains how to add its `/invite` URL to ytclip's user matches in the userscript manager.

1. The guide has a section for each state, and shows how to install the script until the script switches to another. It loads again when the user comes back to its tab, because new scripts only run then. The invite code stays in the URL fragment, so it survives installing the script and reloading.
2. On a click, it reads the code and asks for confirmation if that replaces existing credentials.
3. It generates a new key and saves it in GM storage before sending it with the code to `/api/invites/redeem`, without the existing key. If the response is lost, activating the invite again in the same browser sends the same key and succeeds.
4. Once the server accepts the key, it replaces the credentials and removes the fragment from the current history entry.

The guide only ever sees the status, not the key.

## Implementation notes

The [functional specification](SPEC.md) describes how the clipper behaves. These are the reasons for some of its code.

- **Ads:** they play in the same element as the video. `#movie_player.ad-showing` tells them apart.
- **Size of the bar:** on the whole timeline of a long video, a clip would only be a few pixels wide.
- **Seeking:** while dragging, the script waits for the video to finish seeking before it seeks again. Otherwise, few frames would appear.
- **Playback position:** the browser only reports it about four times a second. The script looks at every frame instead, or the preview would include some sound that the clip does not, and the position would not move evenly on the bar.
- **Playback:** the preview is YouTube's own player, so its controls play and pause it too.
- **Focus:** clicks on the trimmer leave the focus where it is, because YouTube's shortcuts do not work on other focused controls. Keys typed in its fields go no further, because in fullscreen the trimmer is inside the player.
- **Place:** the trimmer is a native popover above the rest of the page, which the Tab key reaches from the button. It is a manual one, because others would close on a click on the player. CSS anchor positioning keeps the trimmer above the button. A class moves it to the corner of the window while the button is out of view or has too little space above it. In fullscreen, it moves into the fullscreen element, because nothing else is visible there. That closes the popover, so the script shows it again.
- **Notifications:** YouTube hides its controls while a video plays, and the user can be in another window when a clip is ready, so the badge is not enough.
- **List of clips:** it is a native `details` element that expands upwards. The script measures how much space there is at every frame, because the browser does not adapt the trimmer's height when the page scrolls.
- **Images of clips:** the script gets them through the userscript manager, because YouTube's content security policy reports images from other servers to Google with their address, which contains the private ID of the clip. It gets each one when its row comes into view, so that it is there at once when the pointer is on the title.
- **Link:** it is copied before the clip is ready, because a copy at the end could replace something that the user copied meanwhile, and a page load would prevent it.

## Debugging

YouTube tries new layouts on some users. If the scissors are in the corner or an ad confuses the clipper, ask for the text of **Report a problem** in the userscript manager's menu, copied while the problem is visible, and adapt `youtube.js`.

To debug Firefox requests, open `about:debugging`, select This Firefox, inspect the userscript manager, and check its Network and Console panels. Server diagnostics are described in the [server guide](../server/README.md).
