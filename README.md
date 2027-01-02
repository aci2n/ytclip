<div align="center">

<img src="doc/logo.svg" alt="" width="96">

# ytclip

[![CI](https://github.com/aci2n/ytclip/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/aci2n/ytclip/actions/workflows/ci.yml)
![Server status](https://healthchecks.io/badge/7988f583-25e1-435d-8c7d-99680f/ZrHO_X5N-2.svg)

</div>

Create short clips of YouTube videos and share a link that plays directly in the browser. They stay available until the server needs the space.

## Get started

1. Ask your ytclip administrator for an invitation and open the link in the browser you use for YouTube, on a computer.
2. Follow the invitation page to install Violentmonkey, a browser extension, and then ytclip.
3. Return to the invitation page and click **Activate**. If there is no such button, refresh the page.
4. Click **Open YouTube** or refresh an existing YouTube tab. You're ready to create clips.

Invitations are single-use and expire. Keep your invitation link private and ask for a new one if it expires or has already been used.

## Use more devices

On a device where ytclip already works, open the userscript manager's menu on YouTube and choose **Add a device**. This copies a link that works once, within an hour. Open it on the other device and follow the same steps as for an invitation. All your devices then share your clips and limits.

Anyone with that link gets full access to your clips, so do not share it. A second device is also your backup: if you lose the only one, ask your administrator for an invitation to your existing account. If a device is lost or stolen, ask them to revoke your account's access and send you a new invitation. Your clips stay.

## Create and share clips

<img src="doc/clipper.webp" alt="The clipper over a YouTube video, with handles to choose the start and end" width="567">

1. When you see something worth sharing, click the scissors or press **X**. This selects the 20 seconds before that moment and the 10 after it. The video plays on until the end of the clip.
2. Drag the blue handles until the clip starts and ends in the right place. The video shows each moment while you drag. Click **▶** to play the clip from its start.
3. Click **Clip**. If you changed your mind, click the scissors again or anywhere outside the video instead. Either way, the video stays at its current position and keeps playing or stays paused.
4. The number on the scissors tells how many clips are being made. It then becomes a ✓, or a ! if one failed, until you open the clipper again. The link is copied right away, so you can paste it before the clip is ready. Its page says that the clip is being made, and then shows it. Notifications tell when the link is copied and when the clip is ready. Click one to open the page.

YouTube's own buttons and shortcuts keep working meanwhile, so you can pause or go to another part of the video. There are also shortcuts to choose the times:

| | |
|---|---|
| **S** or **E** | Start or end the clip at the current moment, in whole seconds or exactly there with **Shift** |
| **↑** or **↓** after clicking a time | Move it by a second, or by a tenth of one with **Shift** |
| **Shift+←** or **Shift+→** after clicking a time | Go back or forward by 5 seconds |
| **P** | Play the clip from its start |
| **X** | Open or close the clipper |
| **Esc** | Close the clipper, or leave fullscreen |

You can also type a time, such as 1:23 or 1:23.5. **Space** and the letters above still work then.

To see your clips, click the scissors. The list is open by default and can be collapsed or expanded by clicking the arrow at the top. It starts with the clips being made and their progress, followed by the latest finished ones. Click **Show more** at its end for older ones. Point at the title of a clip to see its first frame, or click it to open its page, where anyone can play and download it and find the original video. You can also copy its link again or delete it. If a clip could not be made, a notification and the list tell you why.

<img src="doc/clip.webp" alt="The page of a clip, with the video, a link to the original and a download link" width="567">

While a clip is being made, you can watch something else or make another one, or even close the tab. You then get no notification, but the link works and the clip will be in the list after the next page load. If you share the link before the clip is ready, Telegram shows its preview after about a minute, and chats that are already open may need a restart of the app to show it. On Shorts, the scissors are in the bottom-right corner. Livestreams cannot be clipped.

Clips can be up to two minutes long, in 1080p at most when available. Anyone with a share link can play the clip without an account. The page's link preview shows the video's title and an image from the clip.

Clips have no expiry date. When the server runs out of storage, it deletes the clips that have gone longest without their page being opened, starting with the accounts that store the most. Clips of accounts unused for 90 days go first.

## Something wrong?

Refresh the page first. If that doesn't help, open Violentmonkey's menu on that YouTube page, choose **Report a problem**, and paste the result in a message to whoever invited you.

## For developers and administrators

- [Server development, API, configuration, and deployment](server/README.md)
- [Userscript development and installation artifact](client/README.md)
