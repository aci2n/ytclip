// The part of a video to clip, as { start, end } in seconds. Times are precise
// to a millisecond, like the server's.

// The longest clip that the server accepts.
// Keep in sync with max_clip_ms in server/src/config.rs.
const LONGEST = 120;
// The length of the clip to suggest, and how much of it is before the current
// moment. People react after they have seen something.
const SUGGESTED = 30;
const BEFORE = 20;
// How much of the video to show around a selection. On the whole timeline of a
// long video, a clip would only be a few pixels wide.
const VISIBLE = 150;

function clamp(time, first, last) {
  return Math.max(first, Math.min(time, last));
}

function roundTime(time) {
  return Math.round(time * 1000) / 1000;
}

// Whole seconds around the current one.
function suggestRange(now, duration) {
  const last = Math.floor(duration);
  const start = clamp(Math.round(now - BEFORE), 0, last - SUGGESTED);
  return { start, end: Math.min(start + SUGGESTED, last) };
}

// The first and last time for one end while the other one stays in place.
function edgeLimits({ start, end }, edge, duration) {
  return edge === "start"
    ? [Math.max(0, end - LONGEST), end - 1]
    : [start + 1, Math.min(start + LONGEST, duration)];
}

// Move one end to any time. If the clip would become too short or too long, the
// other end follows and keeps its distance.
function moveEdge({ start, end }, edge, time, duration) {
  const [first, last] = edge === "start" ? [0, duration - 1] : [1, duration];
  const at = roundTime(clamp(time, first, last));
  const moved = { start, end, [edge]: at };
  const length = roundTime(moved.end - moved.start);
  if (length >= 1 && length <= LONGEST) return moved;
  return edge === "start"
    ? { start: at, end: Math.min(roundTime(at + end - start), duration) }
    : { start: Math.max(0, roundTime(at - end + start)), end: at };
}

// The part of the video to show, with the selection in the middle. Keep the
// current one until an end reaches its edge: handles should not move alone.
function viewAround({ start, end }, duration, current) {
  const last = Math.ceil(duration);
  if (current) {
    const { from, to } = current;
    const before = start > from || from === 0;
    const after = end < to || to === last;
    if (before && after) return current;
  }
  const length = Math.min(VISIBLE, last);
  const centered = Math.round((start + end - length) / 2);
  const from = clamp(centered, 0, last - length);
  return { from, to: from + length };
}

// Seconds from text such as 1:23, 1:23.5, 1:02:03 or 83. Otherwise NaN.
function parseTime(text) {
  const parts = text.trim().replace(",", ".").split(":");
  const numbers = parts.every((part) => /^\d+(\.\d+)?$/.test(part));
  if (!numbers || parts.length > 3) return NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function formatTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const units = [Math.floor(ms / 60000) % 60, (ms % 60000) / 1000];
  if (ms >= 3600000) units.unshift(Math.floor(ms / 3600000));
  // All but the first have two digits before any decimals.
  const pad = (unit, i) => (i > 0 && unit < 10 ? `0${unit}` : `${unit}`);
  return units.map(pad).join(":");
}
