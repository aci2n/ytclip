# ytclip

Create short video or audio clips from YouTube and share a link that plays directly in the browser. Clips are available for seven days.

## 1. Install a userscript manager

Choose one browser extension:

| | Firefox | Chrome |
|---|---|---|
| Violentmonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/) | [Install](https://chromewebstore.google.com/detail/violentmonkey/jinjaccalgkegednnccohejagnlnfdag) |
| Tampermonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/) | [Install](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) |

Firefox with Tampermonkey is the primary supported setup. Other compatible userscript managers and Chrome may also work. On Chrome, enable **Allow User Scripts** in the extension's settings if requested ([instructions](https://www.tampermonkey.net/faq.php?ext=dhdg&q=Q209)).

## 2. Install ytclip

[**Install the ytclip userscript**](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js)

Accept the installation prompt from your userscript manager. It will check for updates automatically if updates are enabled. If your browser displays the source instead, save the `.user.js` file and import it through the manager's dashboard.

## 3. Configure your API key

Request an API key from the ytclip administrator. You need it to create clips.

1. Open or refresh a YouTube video page and click the **Clip** button in the bottom-right corner.
2. Click **Set API key**, paste the key and confirm. Allow the connection to the clip server if prompted.

To replace the key later, select **Set API key** in your userscript manager's toolbar menu. **Set clip server** there switches to another server.

You only need to configure the key once. Keep it private.

## 4. Create and share clips

1. Open a public YouTube video and go to the desired start position.
2. Click the **Clip** button in the bottom-right corner, or select **Clip this video** in the userscript manager's menu. The video stays usable while the panel is open.
3. The start time is prefilled. Use **Set start** and **Set end** to capture the playback position, or type times such as `1:23`, `1:23.5` or `1:02:03`. **Preview** plays the selected range.
4. Select **Video + audio**, **Video (H.264, plays anywhere)** or **Audio**. Choose H.264 if a clip does not play on someone's device; its files can be larger.
5. Optionally, show the video's title on the share page. It is hidden by default.
6. Click **Clip**. You can collapse the panel, watch something else, or queue another clip while it processes. The corner button shows progress.
7. Under **Recent**, select **Open** to play the clip in the browser, or **Copy link** to share a page where anyone can play and download it. **Delete** removes a clip and its link; **Cancel** stops one that is not finished.

**Recent** shows the clips made with your API key in any browser, until they expire. Click a title to open the original video. Anyone using the same key sees the same list.

Clips can be up to two minutes long, in 1080p at most when available. Anyone with a share link can play it without an API key until it expires seven days after completion.

## For developers and administrators

- [Server development, API, configuration, and deployment](server/README.md)
- [Userscript development and installation artifact](client/README.md)
