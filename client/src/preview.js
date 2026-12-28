// Plays a selection in YouTube's player, where the user can play, pause and
// seek at the same time. So this knows what it does itself, to undo only that.
import { adPlaying, currentPage, findVideo } from "./youtube.js";

// How much to play after the end of the selection has moved, in seconds.
const LEAD = 3;
// YouTube plays the next video at the end of one. Pause before that, with time
// for two updates of the playback position.
const MARGIN = 0.5;
// Nobody notices when less than this is skipped or played again, in seconds.
const GAP = 0.5;

// The selection is { start, end, page, duration }. Its start and end can still
// change. The video is at this time now.
export function createPreview(selection, now) {
  const video = findVideo();
  // Where the video is and whether it is paused, as far as this knows. After
  // the end of the selection, this position pauses the video at once.
  let position = -Infinity;
  let { paused } = video;
  // The same without the preview.
  let resume = now;
  let playing = !paused;
  // Where to go once the video has finished seeking.
  let destination = null;
  let held = false;

  // Whether the player still shows this video. The address changes before the
  // video, and ads play in the same element.
  function matches() {
    const difference = video.duration - selection.duration;
    return (
      currentPage() === selection.page &&
      findVideo() === video &&
      Math.abs(difference) < 1 &&
      !adPlaying()
    );
  }

  // Where the video is, or is about to go.
  function playhead() {
    return destination ?? video.currentTime;
  }

  function play() {
    // This fails if the video is paused again before it could start.
    video.play().catch(() => {});
  }

  // This is what the user wants, like with YouTube's own button.
  function toggle() {
    if (video.paused) play();
    else video.pause();
  }

  function jump(time) {
    if (matches()) {
      position = Math.min(time, selection.duration - 2 * MARGIN);
      video.currentTime = position;
    }
    destination = null;
  }

  // Frames only appear once the video has finished seeking, so let it.
  function seek(time) {
    if (video.seeking) destination = time;
    else jump(time);
  }

  // Play the selection from its start.
  function start() {
    paused = false;
    seek(selection.start);
    play();
  }

  // Pause for as long as something is dragged, to show the frame at each time.
  function hold() {
    update();
    held = true;
    video.pause();
  }

  function release() {
    held = false;
    if (!paused) play();
  }

  // Go to the end that has changed or, to hear it, play what leads to it.
  function show(edge) {
    // The video can have paused at the end of the selection.
    if (playing && !held) play();
    const lead = edge === "end" && !video.paused ? LEAD : 0;
    seek(Math.max(selection.start, selection[edge] - lead));
  }

  // Follow the video, and pause it at the end of the selection.
  function update(event) {
    if (!matches()) return;
    const { currentTime, seeking } = video;
    if (destination !== null && !seeking) return jump(destination);
    // The preview sets this before it plays or pauses. This was the user.
    if (video.paused !== paused && !held) {
      paused = video.paused;
      playing = !paused;
    }
    const before = position;
    position = currentTime;
    if (seeking || event?.type === "seeking") {
      // Likewise, it sets the position before it jumps.
      if (Math.abs(currentTime - before) > GAP) {
        resume = currentTime;
        destination = null;
      }
      return;
    }
    // Everything since the last position was played.
    if (before < resume + GAP) resume = Math.max(resume, currentTime);
    // The user can still play on from there, to look for another end.
    const last = Math.min(selection.end, selection.duration - MARGIN);
    if (!video.paused && before <= last && currentTime > last) {
      paused = true;
      video.pause();
    }
  }

  // Let the video go on after what was played without a gap.
  function undo() {
    if (!matches()) return;
    update();
    if (Math.abs(position - resume) > GAP) jump(resume);
    if (playing) play();
    else video.pause();
  }

  return {
    matches,
    playhead,
    toggle,
    seek,
    start,
    hold,
    release,
    show,
    update,
    undo,
  };
}
