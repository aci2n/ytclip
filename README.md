# ytclip

Create short video or audio clips from YouTube and share a link that plays directly in the browser. They stay available until the server needs the space.

<img src="doc/clipper.png" width="320" alt="The clipper panel, with start and end times and recent clips">

## 1. Install a userscript manager

Violentmonkey on Firefox is recommended:

| | Firefox | Chrome |
|---|---|---|
| Violentmonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/) | [Install](https://chromewebstore.google.com/detail/violentmonkey/jinjaccalgkegednnccohejagnlnfdag) |
| Tampermonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/) | [Install](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) |

Tampermonkey, other compatible userscript managers and Chrome may also work. On Chrome, enable **Allow User Scripts** in the extension's settings if requested ([instructions](https://www.tampermonkey.net/faq.php?ext=dhdg&q=Q209)).

## 2. Install ytclip

[**Install the ytclip userscript**](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js)

Accept the installation prompt from your userscript manager. It will check for updates automatically if updates are enabled. If your browser displays the source instead, save the `.user.js` file and import it through the manager's dashboard.

## 3. Configure your API key

Request an API key from the ytclip administrator. You need it to create clips.

1. Open or refresh a YouTube video page and click the scissors button in the player's control bar. On Shorts, click **Clip** in the bottom-right corner.
2. Click **Set API key**, paste the key and confirm. Allow the connection to the clip server if prompted.

   <img src="doc/key.png" width="375" alt="The dialog that asks for the API key">

To replace the key later, select **Set API key** in your userscript manager's toolbar menu. To use another server, select **Set clip server** there.

You only need to configure the key once. Keep it private.

## 4. Create and share clips

1. Open a public YouTube video and go to the desired start position.
2. Click the scissors button in the player's control bar (on Shorts, **Clip** in the bottom-right corner), or select **Clip this video** in the userscript manager's menu. The video stays usable while the panel is open.
3. To share what you just watched, click **15s**, **30s** or **60s**: this clips the last seconds right away. Otherwise choose the times. The start time is prefilled. Use **Now** in either field to capture the playback position, to the second, or type times such as `1:23`, `1:23.5` or `1:02:03`. **Preview** plays the selected range. In a time field, press Up or Down to move it by a second, or by a tenth with Shift; the video follows, and keeps playing if it was.
4. Select **Video** or **Audio**, which also applies to the quick clips. Video clips include sound and play on almost any device.
5. Click **Clip**. The panel closes and a button in the bottom-right corner shows progress. Meanwhile you can watch something else or queue another clip. When the clip is done, its link is copied for you and the button says **Link copied**: just paste it. If you reloaded the page or closed the tab meanwhile, it says **Clip ready** instead; click it and use **Copy link**.
6. Click **Recent** to see your clips; it opens by itself while a clip is in progress or has just finished. Select **Open** to see the clip's page, where anyone can play and download it and find the original video, or **Copy link** to share that page. Its link preview shows the video's title and an image from the clip. **Delete** removes a clip and its link; **Cancel** stops one that is not finished.

Keyboard shortcuts: **Alt+C** opens and closes the panel. Once opened this way, or after clicking in it, **S** and **E** set the start and end to the playback position, **V** and **A** choose video or audio, **P** previews, **R** shows or hides your recent clips, **C**, or **Enter** in a time field, clips and **Esc** closes.

**Recent** shows the clips made with your API key in any browser. Click a title to open the original video. Anyone using the same key sees the same list.

Clips can be up to two minutes long, in 1080p at most when available. Anyone with a share link can play it without an API key.

Clips have no expiry date. When the server runs out of storage, it deletes the clips that have gone longest without their page being opened, starting with the API keys that store the most. Clips of keys unused for 90 days go first.

## For developers and administrators

- [Server development, API, configuration, and deployment](server/README.md)
- [Userscript development and installation artifact](client/README.md)
