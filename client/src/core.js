const ClipCore = {
  time(value) {
    const fields = String(value).trim().split(':');
    if (fields.length > 3 || fields.some(v => !/^\d+(\.\d+)?$/.test(v))) throw Error('Invalid time');
    if (fields.slice(1).some(v => Number(v) >= 60)) throw Error('Invalid time');
    const ms = Math.round(fields.reduce((n, v) => n * 60 + Number(v), 0) * 1000);
    if (!Number.isSafeInteger(ms)) throw Error('Invalid time');
    return ms;
  },
  request(url, start, end, mode, precise) {
    const start_ms = this.time(start), end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error('End must be after start');
    return {url, start_ms, end_ms, mode, precise};
  }
};
if (typeof module !== 'undefined') module.exports = ClipCore;
