const ClipCore = {
  server(value) {
    const u = new URL(value.trim());
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/" ||
      (u.protocol !== "https:" &&
        !(
          u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
        ))
    ) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    return u.origin;
  },
  time(value) {
    const text = value.trim();
    if (
      !/^(?:\d{1,2}:[0-5]\d|[0-5]?\d):[0-5]\d(?:\.\d{1,3})?$/.test(text)
    ) {
      throw Error("Use M:SS or H:MM:SS, such as 1:23 or 1:23.5");
    }
    const seconds = text
      .split(":")
      .reduce((total, part) => total * 60 + Number(part), 0);
    return Math.round(seconds * 1000);
  },
  formatTime(seconds) {
    const ms = Math.round(seconds * 1000);
    if (!Number.isFinite(ms) || ms < 0 || ms >= 100 * 3600 * 1000) {
      throw Error("Playback time is outside the supported range");
    }
    const total = Math.floor(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [minutes, total % 60];
    if (hours > 0) parts.unshift(hours);
    const time = parts.map((part) => String(part).padStart(2, "0")).join(":");
    const fraction = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
    return fraction ? `${time}.${fraction}` : time;
  },
  // `duration` is the video length in seconds, if known.
  range(start, end, duration) {
    const start_ms = this.time(start);
    const end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    if (Number.isFinite(duration) && end_ms > Math.ceil(duration * 1000)) {
      const length = this.formatTime(Math.floor(duration));
      throw Error(`End is after the end of the video (${length})`);
    }
    return { start_ms, end_ms };
  },
  // The last `length` seconds before `now`, or fewer near the start of a video.
  lastRange(length, now) {
    const end_ms = Math.round(now * 1000);
    if (end_ms < 1000) throw Error("Play the video first");
    return { start_ms: Math.max(0, end_ms - length * 1000), end_ms };
  },
  // A playback position in whole seconds, up to the end of the video.
  wholeSeconds(seconds, round, duration) {
    const last = Number.isFinite(duration)
      ? Math.floor(duration * 1000) / 1000
      : Infinity;
    return Math.min(round(seconds), last);
  },
  // Move a time in milliseconds, staying within the video if its length is known.
  nudge(ms, step, duration) {
    const last = Number.isFinite(duration)
      ? Math.floor(duration * 1000)
      : Infinity;
    return Math.max(0, Math.min(ms + step, last));
  },
  isPending(job) {
    return job.state !== "completed" && job.state !== "failed";
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
