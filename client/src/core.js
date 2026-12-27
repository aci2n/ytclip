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
    if (
      (value.length !== 5 && value.length !== 8) ||
      !/^(?:[0-9]{2}:)?[0-5][0-9]:[0-5][0-9]$/.test(value)
    ) {
      throw Error("Use MM:SS or HH:MM:SS");
    }
    return (
      value
        .split(":")
        .reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000
    );
  },
  formatTime(seconds) {
    const total = Math.floor(seconds);
    if (!Number.isFinite(total) || total < 0 || total >= 100 * 3600) {
      throw Error("Playback time is outside the supported range");
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [minutes, total % 60];
    if (hours > 0) parts.unshift(hours);
    return parts.map((part) => String(part).padStart(2, "0")).join(":");
  },
  request(url, start, end, mode, precise) {
    const start_ms = this.time(start),
      end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    return { url, start_ms, end_ms, mode, precise };
  },
  isPending(job) {
    return job.state !== "completed" && job.state !== "failed";
  },
  // Jobs are ordered newest first. Never forget one that is still running.
  recentJobs(jobs, now) {
    return jobs
      .filter((job) => !job.expires_at || Date.parse(job.expires_at) > now)
      .filter((job, index) => index < 5 || this.isPending(job));
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
