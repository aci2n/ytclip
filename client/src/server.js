// The clip server and the API key for it, both kept by the userscript manager.
const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";

export function getKey() {
  return GM_getValue("key", "");
}

export function setKey(key) {
  GM_setValue("key", key.trim());
}

export function getServer() {
  return GM_getValue("server", DEFAULT_SERVER);
}

export function setServer(value) {
  const { protocol, hostname, origin, href } = new URL(value.trim());
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  const secure = protocol === "https:" || (protocol === "http:" && loopback);
  if (!secure || href !== `${origin}/`) {
    throw Error("Use an HTTPS origin, or HTTP on loopback");
  }
  if (origin === getServer()) return;
  // Clear the key first: other tabs must not send it to the new server.
  setKey("");
  GM_setValue("server", origin);
}

function request(method, path, data) {
  return new Promise((resolve, reject) => {
    const key = getKey();
    GM_xmlhttpRequest({
      method,
      url: getServer() + path,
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
        if (status === 401 && key === getKey()) setKey("");
        const message = body?.error ?? `Server error (HTTP ${status})`;
        reject(Object.assign(Error(message), { status }));
      },
      onerror: () => reject(Error("Network error")),
      ontimeout: () => reject(Error("Request timed out")),
    });
  });
}

// The latest clips of the key, including those that are not finished.
export async function listClips() {
  const { jobs } = await request("GET", "/api/jobs?limit=100");
  return jobs;
}

export function deleteClip(id) {
  return request("DELETE", `/api/jobs/${id}`);
}

// The share page of a finished clip.
export function shareLink({ share_url }) {
  return getServer() + share_url;
}

// Let the server look a video up before it is clipped, which saves time. Clips
// work without this, so the only failure that matters is a rejected key.
export async function prepareClip(url) {
  try {
    await request("POST", "/api/lookups", { url });
  } catch (error) {
    if (error.status === 401) throw error;
  }
}

// Ask for a clip. The server can refuse it, for example because of a quota.
export async function requestClip(details) {
  const { id } = await request("POST", "/api/jobs", details);
  return id;
}

// Wait for a clip and return it once its link works.
export async function waitForClip(id, onProgress) {
  const key = getKey();
  let delay = 1000;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    // Another key, or the key of another server, does not have this clip.
    if (key !== getKey()) throw Error("The API key has changed");
    let jobs;
    try {
      ({ jobs } = await request("GET", "/api/jobs"));
    } catch (error) {
      // The server may recover and finish the clip. Give up after a minute.
      const refused = error.status < 500 && error.status !== 429;
      delay *= 2;
      if (refused || delay > 60000) throw error;
      continue;
    }
    delay = 1000;
    const job = jobs.find((job) => job.id === id);
    if (!job) throw Error("The clip was deleted");
    if (job.state === "failed") throw Error(job.error ?? "The clip failed");
    if (job.state === "completed") return job;
    if (job.progress != null) onProgress(job.progress);
  }
}
