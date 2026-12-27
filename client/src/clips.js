// The clip server, its API key and the clips made with it. `onChange` is called
// when there is something new to show, and `onFinished` once for each pending
// clip that completes or fails.
function createClips({ onChange, onFinished }) {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
  const MIN_DELAY = 1000;
  const MAX_DELAY = 15000;
  const MAX_LISTED = 100;

  let jobs = [];
  let error = "";
  let keyRejected = false;
  let limit = 20;
  // Remembered across page loads to resume polling and announce results.
  let pendingIds = new Set(storedPending());
  let timer;
  let loading = false;
  let reload = false;
  let delay = MIN_DELAY;

  const key = () => GM_getValue("key", "");
  const server = () => GM_getValue("server", DEFAULT_SERVER);

  function request(path, method = "GET", data) {
    return new Promise((resolve, reject) => {
      const authorization = key();
      if (!authorization) throw Error("Set your API key first");
      GM_xmlhttpRequest({
        url: ClipCore.server(server()) + path,
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authorization}`,
        },
        data: data ? JSON.stringify(data) : undefined,
        timeout: 15000,
        onload: (r) => {
          let body;
          try {
            body = JSON.parse(r.responseText);
          } catch {
            // Proxies and routing errors do not always return JSON.
          }
          // The key can have changed since. Other errors say nothing about it.
          if (authorization === key() && (r.status < 400 || r.status === 401)) {
            keyRejected = r.status === 401;
          }
          if (r.status < 400 && body) return resolve(body);
          const message = body?.error || `Server error (HTTP ${r.status})`;
          reject(Object.assign(Error(message), { status: r.status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  }

  // Tabs share this list, so read it again before changing it.
  function storedPending() {
    return GM_getValue("pending", []);
  }

  function setPending(ids) {
    pendingIds = new Set(ids);
    GM_setValue("pending", [...pendingIds]);
  }

  // Clips belong to the previous key or server.
  function reset() {
    jobs = [];
    keyRejected = false;
    setPending([]);
    onChange();
    refresh();
  }

  function setKey(value) {
    GM_setValue("key", value);
    reset();
  }

  function setServer(base) {
    // Clear the key first: other tabs must not send it to the new server.
    GM_setValue("key", "");
    GM_setValue("server", base);
    reset();
  }

  async function load() {
    const usedKey = key();
    if (!usedKey) {
      jobs = [];
      setPending([]);
      return;
    }
    const base = server();
    const before = new Set(storedPending());
    const list = await request(`/api/jobs?limit=${limit}`);
    if (usedKey !== key() || base !== server()) return;
    jobs = list.jobs.map((job) => ({ ...job, base }));
    // Oldest first, so that the newest clip has the last word.
    for (const job of [...jobs].reverse()) {
      if (pendingIds.has(job.id) && !ClipCore.isPending(job)) onFinished(job);
    }
    // The list can predate clips accepted while it was loading.
    const added = storedPending().filter((id) => !before.has(id));
    const listed = jobs.filter(ClipCore.isPending).map((job) => job.id);
    setPending([...listed, ...added]);
  }

  // Load the clip list, then keep polling while any clip is pending.
  async function refresh() {
    clearTimeout(timer);
    if (loading) {
      reload = true;
      return;
    }
    loading = true;
    try {
      await load();
      error = "";
      delay = MIN_DELAY;
    } catch (failure) {
      error = `Could not load clips: ${failure.message}`;
      delay = Math.min(delay * 2, MAX_DELAY);
      const { status } = failure;
      if (status >= 400 && status < 500 && status !== 429) setPending([]);
    }
    loading = false;
    onChange();
    if (reload) {
      reload = false;
      refresh();
    } else if (pendingIds.size > 0) {
      timer = setTimeout(refresh, delay);
    }
  }

  const shareLink = (job) => job.base + job.share_url;

  return {
    key,
    server,
    setKey,
    setServer,
    refresh,
    shareLink,
    jobs: () => jobs,
    error: () => error,
    keyRejected: () => keyRejected,
    hasPending: () => pendingIds.size > 0,

    // Let the server look up a video before it is clipped. Clips work without
    // this, so ignore failures.
    lookup(url) {
      request("/api/lookups", "POST", { url }).catch(() => {});
    },

    // The caller refreshes the list once it has reacted to the accepted clip.
    async create(clip) {
      const { id } = await request("/api/jobs", "POST", clip);
      // Another tab can have removed clips whose results are not shown here yet.
      setPending([...pendingIds, ...storedPending(), id]);
      return id;
    },

    async remove(job) {
      // Another tab can have switched to a different server and key.
      if (job.base !== server()) throw Error("The clip server has changed");
      await request(`/api/jobs/${job.id}`, "DELETE");
    },

    canShowMore: () => jobs.length >= limit && limit < MAX_LISTED,
    showMore() {
      limit = MAX_LISTED;
      refresh();
    },
  };
}
