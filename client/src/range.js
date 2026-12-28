// The part of a video to clip, as { start, end } in seconds. Times are precise
// to a millisecond, like the server's.
const ClipRange = {
  // The longest clip that the server accepts.
  longest: 120,
  // The length of the clip to suggest.
  suggested: 30,
  // How much of the video to show around a selection. On the whole timeline of
  // a long video, a clip would only be a few pixels wide.
  visible: 150,

  clamp: (time, first, last) => Math.max(first, Math.min(time, last)),
  round: (time) => Math.round(time * 1000) / 1000,

  // Whole seconds, with the current one in the middle.
  suggest(now, duration) {
    const centered = Math.round(now - this.suggested / 2);
    const last = Math.ceil(duration) - this.suggested;
    const start = this.clamp(centered, 0, last);
    return { start, end: Math.min(start + this.suggested, duration) };
  },

  // The first and last time for one end while the other one stays in place.
  limits({ start, end }, edge, duration) {
    return edge === "start"
      ? [Math.max(0, end - this.longest), end - 1]
      : [start + 1, Math.min(start + this.longest, duration)];
  },

  // Move one end to any time. If the clip would become too short or too long,
  // the other end follows and keeps its distance.
  move({ start, end }, edge, time, duration) {
    const [first, last] = edge === "start" ? [0, duration - 1] : [1, duration];
    const at = this.round(this.clamp(time, first, last));
    const moved = { start, end, [edge]: at };
    const length = this.round(moved.end - moved.start);
    if (length >= 1 && length <= this.longest) return moved;
    return edge === "start"
      ? { start: at, end: Math.min(this.round(at + end - start), duration) }
      : { start: Math.max(0, this.round(at - end + start)), end: at };
  },

  // The part of the video to show, with the selection in the middle. Keep the
  // current one until an end reaches its edge: handles should not move alone.
  view({ start, end }, duration, current) {
    const last = Math.ceil(duration);
    if (current) {
      const { from, to } = current;
      const before = start > from || from === 0;
      const after = end < to || to === last;
      if (before && after) return current;
    }
    const length = Math.min(this.visible, last);
    const centered = Math.round((start + end - length) / 2);
    const from = this.clamp(centered, 0, last - length);
    return { from, to: from + length };
  },

  // Seconds from text such as 1:23, 1:23.5, 1:02:03 or 83. Otherwise NaN.
  parse(text) {
    const parts = text.trim().replace(",", ".").split(":");
    const numbers = parts.every((part) => /^\d+(\.\d+)?$/.test(part));
    if (!numbers || parts.length > 3) return NaN;
    return parts.reduce((total, part) => total * 60 + Number(part), 0);
  },

  format(seconds) {
    const ms = Math.round(seconds * 1000);
    const units = [Math.floor(ms / 60000) % 60, (ms % 60000) / 1000];
    if (ms >= 3600000) units.unshift(Math.floor(ms / 3600000));
    // All but the first have two digits before any decimals.
    const pad = (unit, i) => (i > 0 && unit < 10 ? `0${unit}` : `${unit}`);
    return units.map(pad).join(":");
  },
};
if (typeof module !== "undefined") module.exports = ClipRange;
