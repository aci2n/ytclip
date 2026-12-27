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
    const fields = String(value).trim().split(":");
    if (fields.length > 3 || fields.some((v) => !/^\d+(\.\d+)?$/.test(v)))
      throw Error("Invalid time");
    if (fields.slice(1).some((v) => Number(v) >= 60))
      throw Error("Invalid time");
    const ms = Math.round(
      fields.reduce((n, v) => n * 60 + Number(v), 0) * 1000,
    );
    if (!Number.isSafeInteger(ms)) throw Error("Invalid time");
    return ms;
  },
  request(url, start, end, mode, precise) {
    const start_ms = this.time(start),
      end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    return { url, start_ms, end_ms, mode, precise };
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
