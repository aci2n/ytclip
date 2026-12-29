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
  const current = getCredentials();
  if (key === current.key && origin === current.origin) {
    GM_setValue("credentials", { origin, key: "" });
  }
  throw serverError(status, NO_KEY);
}

// The latest clips of the account, including those that are not finished.
async function listClips() {
  const { jobs } = await request("GET", "/api/jobs?limit=100");
  return jobs;
}

// Only the IDs and the progress of the clips that are not finished.
async function listPending() {
  const { jobs } = await request("GET", "/api/jobs/pending");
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

// Keeps the clips up to date, with one request at a time, so an answer is never
// older than the one before. While clips are unfinished, this asks for their
// progress every second, and for the whole list only when others are.
//
// `show` gets the whole list and `advance` the progress. `fail` gets an error, and
// whether this has given up. Otherwise it tries again, less and less often.
function followClips({ show, advance, fail }) {
  // The IDs of the unfinished clips.
  let pending = new Set();
  // Whether the whole list is needed since the last request.
  let asked = false;
  let running = false;
  let wake;

  // The answers about progress have no states, and only these clips.
  const unfinished = ({ state }) => state !== "completed" && state !== "failed";

  async function run() {
    let whole;
    let delay;
    while (asked || pending.size) {
      if (asked) {
        whole = true;
        delay = 1000;
        asked = false;
      }
      try {
        const jobs = await (whole ? listClips() : listPending());
        // Something has changed since this was requested.
        if (asked) continue;
        const ids = new Set(jobs.filter(unfinished).map(({ id }) => id));
        if (whole) {
          pending = ids;
          show(jobs);
        } else if (pending.symmetricDifference(ids).size) {
          whole = true;
          continue;
        } else advance(jobs);
        whole = false;
        delay = 1000;
      } catch (error) {
        if (asked) continue;
        // What was missed can be more than progress.
        whole = true;
        delay *= 2;
        const refused = error.status < 500 && error.status !== 429;
        if (refused || delay > 60000) pending.clear();
        fail(error, !pending.size);
      }
      await new Promise((resolve) => {
        wake = resolve;
        setTimeout(resolve, delay);
      });
    }
    running = false;
  }

  // Get the whole list now, for example because this clip was accepted.
  return function refresh(id) {
    if (id) pending.add(id);
    asked = true;
    wake?.();
    if (running) return;
    running = true;
    run();
  };
}
