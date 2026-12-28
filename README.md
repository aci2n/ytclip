# ytclip

Create short clips of YouTube videos and share a link that plays directly in the browser. They stay available until the server needs the space.

<img src="doc/clipper.png" width="560" alt="The scissors in the player's control bar, and above them a bar with two handles around the selected part">

## Get an invitation

Ask your ytclip administrator for an invite link and open it in the desktop browser you use for YouTube. The guide will walk you through installing a userscript manager and ytclip, then offer an **Activate invite** button that configures everything automatically. Return to the invite page and refresh it after installing the userscript if necessary.

Invitations are single-use and expire. Keep the link private until you activate it. If it expires or has already been used, ask for a fresh invitation.

## Manual setup

If you received an API key directly, follow these steps instead.

### 1. Install a userscript manager

Violentmonkey on Firefox is recommended:

| | Firefox | Chrome |
|---|---|---|
| Violentmonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/) | [Install](https://chromewebstore.google.com/detail/violentmonkey/jinjaccalgkegednnccohejagnlnfdag) |
| Tampermonkey | [Install](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/) | [Install](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo) |

Tampermonkey, other compatible userscript managers and Chrome may also work. On Chrome, enable **Allow User Scripts** in the extension's settings if requested ([instructions](https://www.tampermonkey.net/faq.php?ext=dhdg&q=Q209)).

### 2. Install ytclip

[**Install the ytclip userscript**](https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js)

Accept the installation prompt from your userscript manager. It will check for updates automatically if updates are enabled. If your browser displays the source instead, save the `.user.js` file and import it through the manager's dashboard.

### 3. Configure your API key

Request an API key from the ytclip administrator. You need it to create clips.

1. Open or refresh a YouTube video page and click the scissors in the player's control bar.
2. Paste the key and confirm. Allow the connection to the clip server if prompted.

   <img src="doc/key.png" width="375" alt="The dialog that asks for the API key">

To replace the key later, select **Set API key** in your userscript manager's toolbar menu. To use another server, select **Set clip server** there.

You only need to configure the key once. Keep it private.

## Create and share clips

1. When you see something worth sharing, click the scissors or press **X**. This selects 30 seconds with that moment in the middle. The video plays on until the end of the clip.
2. Drag the blue handles until the clip starts and ends in the right place. The video shows each moment while you drag. Click **▶** to play the clip from its start.
3. Click **Clip**. The video then goes on from where you were. If you changed your mind, click the scissors again instead.
4. The number on the scissors tells how many clips are being made. A notification tells you when the link has been copied: just paste it.

YouTube's own buttons and shortcuts keep working meanwhile, so you can pause or go to another part of the video. There are also shortcuts to choose the times:

| | |
|---|---|
| **S** or **E** | Start or end the clip at the current moment |
| **↑** or **↓** after clicking a time | Move it by a second, or by a tenth of one with **Shift** |
| **X** | Make the clip |
| **Esc** | Cancel, or leave fullscreen |

You can also type a time, such as 1:23 or 1:23.5. **Space** still plays and pauses the video then.

To see your clips, click the scissors and then the arrow at the top. The list stays open until you click the arrow again. It starts with the clips being made and their progress, followed by the latest finished ones. Click the title of a clip to open its page, where anyone can play and download it and find the original video. You can also copy its link again or delete it. If a clip could not be made, a notification and the list tell you why.

While a clip is being made, you can watch something else or make another one, but keep the tab open and do not reload it until the link is copied. If you did, the clip will still be in the list once it is finished. On Shorts, the scissors are in the bottom-right corner. Livestreams cannot be clipped.

Clips can be up to two minutes long, in 1080p at most when available. Anyone with a share link can play the clip without an API key. The page's link preview shows the video's title and an image from the clip.

Clips have no expiry date. When the server runs out of storage, it deletes the clips that have gone longest without their page being opened, starting with the API keys that store the most. Clips of keys unused for 90 days go first.

## For developers and administrators

- [Server development, API, configuration, and deployment](server/README.md)
- [Userscript development and installation artifact](client/README.md)
