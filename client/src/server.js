// The clip server and this device's API key for it, which come from an invite.
// Both are kept by the userscript manager, and stored together so that changes
// in different tabs cannot associate one server's key with another origin.
function getCredentials() {
  return GM_getValue("credentials", { origin: "", key: "" });
}

function getKey() {
  return getCredentials().key;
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

// The key for an invite, saved before the server knows it. If its answer gets
// lost, activating the invite again sends the same key, even after a reload. It
// stays saved, so that opening a used invite again does no harm.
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

// An error with the HTTP status and the reason that the server gave, if any.
function serverError(status, reason) {
  const message =
    typeof reason === "string" ? reason : `Server error (HTTP ${status})`;
  return Object.assign(Error(message), { status });
}

// Send JSON and return the status and body of the answer, whatever they are.
function send({ headers, data, ...details }) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      ...details,
      headers: { "Content-Type": "application/json", ...headers },
      data: data && JSON.stringify(data),
      timeout: 15000,
      onload: ({ status, responseText }) => {
        let body;
        try {
          body = JSON.parse(responseText);
        } catch {
          // Proxies and routing errors do not always return JSON.
        }
        resolve({ status, body });
      },
      onerror: () => reject(Error("Network error")),
      ontimeout: () => reject(Error("Request timed out")),
    });
  });
}

// Register a new key with an invite, without sending the existing one. Replace
// that only after the server has accepted the new one.
async function redeemInvite(origin, code) {
  origin = validateOrigin(origin);
  const key = inviteKey(origin, code);
  const { status, body } = await send({
    method: "POST",
    url: origin + "/api/invites/redeem",
    data: { code, key },
    anonymous: true,
  });
  if (status !== 201) throw serverError(status, body?.error);
  GM_setValue("credentials", { origin, key });
}

const NO_KEY = "Open an invite link to set up ytclip";

async function request(method, path, data) {
  const { origin, key } = getCredentials();
  if (!key) throw serverError(401, NO_KEY);
  const { status, body } = await send({
    method,
    url: origin + path,
    headers: { Authorization: `Bearer ${key}` },
    data,
  });
  if (status < 400 && body) return body;
  if (status !== 401) throw serverError(status, body?.error);
  // Forget a rejected key, unless it was replaced in the meantime.
  if (key === getKey()) GM_setValue("credentials", { origin, key: "" });
  throw serverError(status, NO_KEY);
}

// The latest clips of the account, including those that are not finished.
async function listClips() {
  const { jobs } = await request("GET", "/api/jobs");
  return jobs;
}

// A link that lets another device use this account.
async function createDeviceLink() {
  const { url } = await request("POST", "/api/invites");
  return url;
}

function deleteClip(id) {
  return request("DELETE", `/api/jobs/${id}`);
}

// The share page of a clip, which also tells while the clip is being made.
function shareLink({ share_url }) {
  return getServer() + share_url;
}

// The first frame of a clip, as an address for this page only. With the server's
// own address, YouTube's content security policy would report the clip to Google.
function loadImage({ share_url }) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: "GET",
      url: `${getServer()}${share_url}/image.jpg`,
      responseType: "blob",
      anonymous: true,
      timeout: 15000,
      onload({ status, response }) {
        if (status === 200) resolve(URL.createObjectURL(response));
        else reject(serverError(status));
      },
      onerror: reject,
      ontimeout: reject,
    });
  });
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
function requestClip(details) {
  return request("POST", "/api/jobs", details);
}

// Wait for a clip and return it once it is ready.
async function waitForClip(id, onProgress) {
  let delay = 1000;
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    let job;
    try {
      job = await request("GET", `/api/jobs/${id}`);
    } catch (error) {
      // The server may recover and finish the clip. Give up after a minute.
      const refused = error.status < 500 && error.status !== 429;
      delay *= 2;
      if (refused || delay > 60000) throw error;
      continue;
    }
    delay = 1000;
    if (job.state === "failed") throw Error(job.error);
    if (job.state === "completed") return job;
    if (job.progress != null) onProgress(job.progress);
  }
}
