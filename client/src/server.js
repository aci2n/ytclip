// The clip server and the API key for it, both kept by the userscript manager.
const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";

// Store the server and its key together so simultaneous settings changes in
// different tabs cannot associate one server's key with another origin.
// Read the previous storage format until settings are first changed.
function getCredentials() {
  return GM_getValue("credentials", null) ?? {
    origin: GM_getValue("server", DEFAULT_SERVER),
    key: GM_getValue("key", ""),
  };
}

function getKey() {
  return getCredentials().key;
}

function setKey(key) {
  GM_setValue("credentials", { origin: getServer(), key: key.trim() });
}

function getServer() {
  return getCredentials().origin;
}

function validateOrigin(value) {
  const { protocol, hostname, origin, href } = new URL(value.trim());
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  const secure = protocol === "https:" || (protocol === "http:" && loopback);
  if (!secure || href !== `${origin}/`) {
    throw Error("Use an HTTPS origin, or HTTP on loopback");
  }
  return origin;
}

function setServer(value) {
  const origin = validateOrigin(value);
  if (origin === getServer()) return;
  GM_setValue("credentials", { origin, key: "" });
}

// The key for an invite, saved before the server knows it. If its answer gets
// lost, activating the invite again sends the same key, even after a reload.
function inviteKey(origin, code) {
  const pending = GM_getValue("invite", null);
  if (pending?.origin === origin && pending.code === code) return pending.key;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = [...bytes]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  GM_setValue("invite", { origin, code, key });
  return key;
}

// Register a new key with an invite, without sending the existing one. Replace
// that only after the server has accepted the new one.
async function redeemInvite(origin, code) {
  origin = validateOrigin(origin);
  const newKey = inviteKey(origin, code);
  const key = await new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: "POST",
      url: origin + "/api/invites/redeem",
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify({ code, key: newKey }),
      anonymous: true,
      timeout: 15000,
      onload: ({ status, responseText }) => {
        let body;
        try {
          body = JSON.parse(responseText);
        } catch {
          // A proxy may return an HTML error instead.
        }
        // Servers from before 0.6.5 ignore the new key and return their own.
        if (status === 201) return resolve(body?.key ?? newKey);
        const message = typeof body?.error === "string"
          ? body.error
          : `Server error (HTTP ${status})`;
        reject(Object.assign(Error(message), { status }));
      },
      onerror: () => reject(Error("Network error")),
      ontimeout: () => reject(Error("Request timed out")),
    });
  });
  GM_setValue("credentials", { origin, key });
  GM_setValue("invite", null);
}

function request(method, path, data) {
  return new Promise((resolve, reject) => {
    const { origin, key } = getCredentials();
    GM_xmlhttpRequest({
      method,
      url: origin + path,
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
        if (status === 401) {
          const current = getCredentials();
          if (key === current.key && origin === current.origin) {
            GM_setValue("credentials", { origin, key: "" });
          }
        }
        const message = body?.error ?? `Server error (HTTP ${status})`;
        reject(Object.assign(Error(message), { status }));
      },
      onerror: () => reject(Error("Network error")),
      ontimeout: () => reject(Error("Request timed out")),
    });
  });
}

// The latest clips of the key, including those that are not finished.
async function listClips() {
  const { jobs } = await request("GET", "/api/jobs?limit=100");
  return jobs;
}

function deleteClip(id) {
  return request("DELETE", `/api/jobs/${id}`);
}

// The share page of a finished clip.
function shareLink({ share_url }) {
  return getServer() + share_url;
}

// Let the server look a video up before it is clipped, which saves time. Clips
// work without this, so the only failure that matters is a rejected key.
async function prepareClip(url) {
  try {
    await request("POST", "/api/lookups", { url });
  } catch (error) {
    if (error.status === 401) throw error;
  }
}

// Ask for a clip. The server can refuse it, for example because of a quota.
async function requestClip(details) {
  const { id } = await request("POST", "/api/jobs", details);
  return id;
}

// Wait for a clip and return it once its link works.
async function waitForClip(id, onProgress) {
  const { origin, key } = getCredentials();
  let delay = 1000;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    // Another key, or the key of another server, does not have this clip.
    const current = getCredentials();
    if (key !== current.key || origin !== current.origin) {
      throw Error("The API key has changed");
    }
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
