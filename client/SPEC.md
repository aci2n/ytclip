# What the clipper does

This describes the features of the clipper. The [client guide](README.md) explains how it is built, and [spec.txt](../spec.txt) covers the server, accounts and limits.

Principles: little on the screen, few concepts, native elements, and instant reactions. Playback, the focus and all other keys stay with YouTube.

## Scissors

- One button in the player's control bar opens and closes the clipper. Without a control bar, as on Shorts, it is in the corner of the window.
- A badge counts the clips being made. After the last one, it shows **✓**, or **!** if any failed, until the clipper opens. Clips that end while the clipper is open leave no mark.
- During ads and on livestreams it is disabled, and its tooltip says why. An open clipper is dimmed too, and so it is while the server is asked for a clip. **X** and **Esc** still close it.

## Clipper

- It opens above the scissors, or in the corner of the window while these are out of view. It also works in fullscreen, and the Tab key reaches it from the scissors.
- It starts with 30 seconds: 20 before the current moment and 10 after it, or the first or last 30 of the video near its ends. Shorter videos are selected whole.
- From top to bottom, it has the list of clips, the reason if the server refused a clip, the bar, and a row with both times, ▶ with the length, **Clip** and **Cancel**.
- The scissors, **Cancel**, **X**, **Esc**, a click outside the player and the clipper, and another video close it. The video stays where it is, playing or paused.

## Choosing the times

- A clip has 1 to 120 seconds.
- **Bar:** it shows 150 seconds around the selection, and a line at the playback position. A click or drag on it seeks. The handles at both ends move by whole seconds and stop at each other, at the longest clip and at the edge of the bar, which moves on when they are dropped there.
- **Fields:** they accept times such as 83, 1:23 or 1:23.5. **Enter** or leaving the field applies them, and anything else becomes the previous time again.
- **Shortcuts:** see below. After **S**, **E** and typed times, the other end follows if the clip would be too short or too long. The arrow keys stop there.

| Key | Anywhere on the page | In a time field |
|---|---|---|
| **X** | Open or close the clipper | Close it |
| **S**, **E** | Start or end at the current moment, in whole seconds that include it | The same, after applying what was typed as the other end |
| **Shift+S**, **Shift+E** | Start or end exactly there | The same |
| **P** | Play the clip from its start | The same, after applying what was typed |
| **Esc** | Close the clipper | Undo typing |
| **↑**, **↓** | YouTube's | Move by a second, or a tenth with **Shift** |
| **Shift+←**, **Shift+→** | YouTube's | Seek by 5 seconds, like **←** and **→** outside |
| **Space** | YouTube's | Play or pause |

Keys do nothing while typing elsewhere, or with Ctrl, Alt or Meta.

## Playback

- While the clipper is open, the video pauses when it reaches the end of the clip, or just before its own end, where YouTube would play the next one. The user can play on from there or seek anywhere.
- ▶ and **P** play the clip from its start.
- Dragging pauses the video and shows the frame at each time.
- After a change, the video goes to the new start or end. If it is playing, it goes on from the start, or from 3 seconds before the new end. If it is paused, it stays paused.

## Making a clip

- Clips contain video and audio. Only **Clip** makes one. The clipper closes once the server accepts it. If the server refuses, it stays open with the reason.
- The link is copied as soon as the server accepts the clip, and a notification shows it. Until the clip is ready, its page says so and then shows the clip by itself.
- Another notification tells when the clip is ready, without copying the link again. A click on either opens the page. If the clip fails, a notification says why, and so does the list. The page only says that it failed.
- Users can watch other videos meanwhile. After a page load, there are no more notifications, but the clip still appears in the list.

## List of clips

- An arrow at the top of the clipper collapses and expands it. It starts expanded, and stays as the user leaves it until the page loads again.
- First come the clips being made with their progress, then the failed ones with the reason, until the clipper closes with the list expanded, then the latest finished ones.
- When the clipper opens, clips that have finished since the list was last seen glow for a moment. After a page load, none count as new.
- The list is loaded once with the page. It includes clips that are still being made, also on other devices, but the badge, notifications and reasons of failures are only about clips made since the page loaded. Newer clips from other devices and view counts appear after the next page load.
- It shows about four clips at a time and scrolls. Of the finished ones, it has the latest 10. **Show more** at the end loads 50 older ones at a time, for as long as there are any.
- While the pointer is on the title of a finished clip, its first frame is shown to the left of the clipper, smaller if there is little space.
- Each finished clip has its title, which opens its page and shows the views as a tooltip, its times, **Copy**, and **Delete**, which asks first.

## Setup

- Opening an invite link and clicking **Activate** sets up a device. The invite page shows the next setup action (install the script, activate, or start clipping). After activation it includes an illustrated guide to making and sharing a clip. There are no settings. Without a working key, the clipper says to open an invite link.
- **Add a device**, in the userscript manager's menu, copies a link that sets up another device for the same account.
- **Report a problem**, in the same menu, copies what the script finds on the page, for the user to send to the maintainer, who can then adapt the script when YouTube changes.
