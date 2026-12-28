// The clip server and the API key for it, both kept by the userscript manager.
const ClipServer = {
  key: () => GM_getValue("key", ""),
  setKey: (key) => GM_setValue("key", key.trim()),

  origin: () => GM_getValue("server", "https://ytclip.i2n.duckdns.org"),
  setOrigin(value) {
    const url = new URL(value.trim());
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const secure =
      url.protocol === "https:" || (url.protocol === "http:" && loopback);
    if (!secure || url.href !== `${url.origin}/`) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    if (url.origin === this.origin()) return;
    // Clear the key first: other tabs must not send it to the new server.
    this.setKey("");
    GM_setValue("server", url.origin);
  },

  // The share page of a finished clip.
  link({ share_url }) {
    return this.origin() + share_url;
  },

  request(method, path, data) {
    return new Promise((resolve, reject) => {
      const key = this.key();
      GM_xmlhttpRequest({
        method,
        url: this.origin() + path,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        data: data && JSON.stringify(data),
        timeout: 15000,
        onload: ({ status, responseText }) => {
          let body;
          try {
            body = JSON.parse(responseText);
          } catch {
            // Proxies and routing errors do not always return JSON.
          }
          if (status < 400 && body) return resolve(body);
          // Forget a rejected key, unless it was replaced in the meantime.
          if (status === 401 && key === this.key()) this.setKey("");
          const message = body?.error ?? `Server error (HTTP ${status})`;
          reject(Object.assign(Error(message), { status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  },

  // Let the server look a video up before it is clipped, which saves time.
  // Clips work without this, so the only failure that matters is a rejected key.
  async prepare(url) {
    try {
      await this.request("POST", "/api/lookups", { url });
    } catch (error) {
      if (error.status === 401) throw error;
    }
  },

  // Ask for a clip. The server can refuse it, for example because of a quota.
  async create(details) {
    const { id } = await this.request("POST", "/api/jobs", details);
    return id;
  },

  // Wait for a clip and return it once its link works.
  async finish(id, onProgress) {
    const key = this.key();
    let delay = 1000;
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      // Another key, or the key of another server, does not have this clip.
      if (key !== this.key()) throw Error("The API key has changed");
      let list;
      try {
        list = await this.request("GET", "/api/jobs");
      } catch (error) {
        // The server may recover and finish the clip. Give up after a minute.
        const refused = error.status < 500 && error.status !== 429;
        delay *= 2;
        if (refused || delay > 60000) throw error;
        continue;
      }
      delay = 1000;
      const job = list.jobs.find((job) => job.id === id);
      if (!job) throw Error("The clip was deleted");
      if (job.state === "failed") throw Error(job.error ?? "The clip failed");
      if (job.state === "completed") return job;
      if (job.progress != null) onProgress(job.progress);
    }
  },
};
if (typeof module !== "undefined") module.exports = ClipServer;
