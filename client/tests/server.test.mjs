import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  createDeviceLink,
  getKey,
  getServer,
  listClips,
  loadImage,
  prepareClip,
  requestClip,
  redeemInvite,
  validateOrigin,
  waitForClip,
} = load("server.js", [
  "createDeviceLink",
  "getKey",
  "getServer",
  "listClips",
  "loadImage",
  "prepareClip",
  "requestClip",
  "redeemInvite",
  "validateOrigin",
  "waitForClip",
]);

const NO_KEY = /Open an invite link/;

const flush = () => new Promise((resolve) => setImmediate(resolve));

let storage;
let requests;
// Handles each request that the script sends.
let respond;

beforeEach(() => {
  storage = new Map([
    [
      "credentials",
      { origin: "https://ytclip.i2n.duckdns.org", key: "secret" },
    ],
  ]);
  requests = [];
  globalThis.GM_getValue = (name, fallback) =>
    storage.has(name) ? storage.get(name) : fallback;
  globalThis.GM_setValue = (name, value) => storage.set(name, value);
  globalThis.GM_xmlhttpRequest = (request) => {
    requests.push(request);
    respond(request);
  };
});

/** Another tab saves a key. */
const setKey = (key) =>
  storage.set("credentials", { origin: getServer(), key });

function reply(request, status, body) {
  request.onload({ status, responseText: JSON.stringify(body) });
}

/** Wait for a clip while the server answers like this, once after each wait. */
async function clip(...answers) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const progress = [];
  const settled = waitForClip("a", (n) => progress.push(n)).then(
    (job) => ({ job }),
    ({ message }) => ({ message }),
  );
  const delays = [];
  for (const answer of answers) {
    respond =
      answer instanceof Function
        ? answer
        : (request) => reply(request, 200, answer);
    // Find out how long the script waits before it asks again.
    const asked = requests.length;
    let delay = 0;
    while (requests.length === asked && delay < 100) {
      mock.timers.tick(1000);
      delay++;
      await flush();
    }
    delays.push(delay);
  }
  mock.timers.reset();
  return { ...(await settled), progress, delays };
}

test("requests go to the server of the invite with the key", async () => {
  respond = (request) => reply(request, 200, { jobs: [] });
  await listClips();
  const [{ method, url, headers, data }] = requests;
  assert.equal(method, "GET");
  assert.equal(url, "https://ytclip.i2n.duckdns.org/api/jobs");
  assert.equal(headers.Authorization, "Bearer secret");
  assert.equal(data, undefined);
});

test("nothing is requested before there is a key", async () => {
  storage.clear();
  await assert.rejects(listClips(), NO_KEY);
  await assert.rejects(prepareClip("url"), NO_KEY);
  await assert.rejects(requestClip({}), NO_KEY);
  assert.equal(requests.length, 0);
});

test("only trusted server origins are accepted", () => {
  for (const origin of ["http://127.0.0.1:8080", "http://localhost"]) {
    assert.equal(validateOrigin(`${origin}/`), origin);
  }
  for (const value of [
    "",
    "clips.example",
    "http://clips.example",
    "ftp://localhost",
    "https://user:pass@clips.example",
    "https://clips.example/path",
    "https://clips.example/?key=x",
    "https://clips.example/#x",
  ]) {
    assert.throws(() => validateOrigin(value));
  }
});

test("a device link comes from the server", async () => {
  const url = "https://ytclip.i2n.duckdns.org/invite#code";
  respond = (request) => reply(request, 201, { url });
  assert.equal(await createDeviceLink(), url);
  const [request] = requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://ytclip.i2n.duckdns.org/api/invites");
  assert.equal(request.headers.Authorization, "Bearer secret");
});

test("a rejected key is forgotten, unless it was replaced", async () => {
  const error = { error: "invalid API key" };
  respond = (request) => {
    setKey("newer");
    reply(request, 401, error);
  };
  await assert.rejects(prepareClip("url"), NO_KEY);
  assert.equal(getKey(), "newer");
  respond = (request) => reply(request, 401, error);
  await assert.rejects(prepareClip("url"), NO_KEY);
  assert.equal(getKey(), "");
});

test("clips do not depend on lookups", async () => {
  respond = (request) => reply(request, 429, { error: "too many lookups" });
  await prepareClip("url");
  respond = (request) => request.onerror();
  await prepareClip("url");
  assert.equal(getKey(), "secret");
  assert.deepEqual(JSON.parse(requests[0].data), { url: "url" });
});

test("a clip is followed until it is ready", async () => {
  const done = { state: "completed", progress: 100 };
  const result = await clip(
    { state: "queued", progress: null },
    { state: "running", progress: 42 },
    done,
  );
  assert.deepEqual(result, { job: done, progress: [42], delays: [1, 1, 1] });
  assert.equal(requests[0].url, "https://ytclip.i2n.duckdns.org/api/jobs/a");
});

test("failed and deleted clips say so", async () => {
  const failed = { state: "failed", error: "No longer public" };
  assert.equal((await clip(failed)).message, "No longer public");
  const error = "The clip was deleted";
  const deleted = (request) => reply(request, 404, { error });
  assert.equal((await clip(deleted)).message, error);
});

test("temporary failures are retried less and less often", async () => {
  const offline = (request) => request.onerror();
  const down = (request) =>
    request.onload({ status: 502, responseText: "<html>" });
  const busy = (request) => reply(request, 429, { error: "busy" });
  const running = { state: "running", progress: 1 };
  const done = { state: "completed" };
  const recovered = await clip(offline, down, busy, running, done);
  assert.deepEqual(recovered.delays, [1, 2, 4, 8, 1]);
  assert.deepEqual(recovered.job, done);

  const lost = await clip(down, down, down, down, down, down);
  assert.deepEqual(lost.delays, [1, 2, 4, 8, 16, 32]);
  assert.equal(lost.message, "Server error (HTTP 502)");
});

test("images are requested without the key", () => {
  respond = () => {};
  loadImage({ share_url: "/c/a" }, {});
  const [{ url, headers, anonymous }] = requests;
  assert.equal(url, "https://ytclip.i2n.duckdns.org/c/a/image.jpg");
  assert.equal(headers, undefined);
  assert.equal(anonymous, true);
});

test("an invite registers a new key without sending the old one", async () => {
  const origin = "https://clips.example";
  const code = "a".repeat(64);
  respond = (request) => {
    // The key must survive a lost response, so it is saved first.
    const { key } = JSON.parse(request.data);
    assert.deepEqual(storage.get("invite"), { origin, code, key });
    assert.equal(getKey(), "secret");
    reply(request, 201, {});
  };
  await redeemInvite(origin, code);
  const [request] = requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://clips.example/api/invites/redeem");
  assert.equal(request.headers.Authorization, undefined);
  const { key, ...rest } = JSON.parse(request.data);
  assert.deepEqual(rest, { code });
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.deepEqual(storage.get("credentials"), { origin, key });
  // The invite can be opened again, for example in another tab.
  respond = (request) => reply(request, 201, {});
  await redeemInvite(origin, code);
  assert.equal(getKey(), key);
});

test("an invite can be tried again with the same key", async () => {
  const origin = "https://clips.example";
  const code = "a".repeat(64);
  for (const fail of [
    (request) => request.onerror(),
    (request) => request.ontimeout(),
    (request) => request.onload({ status: 502, responseText: "<html>" }),
    (request) => reply(request, 503, { error: "The server is busy" }),
    (request) => reply(request, 410, { error: { toString: null } }),
  ]) {
    respond = fail;
    await assert.rejects(redeemInvite(origin, code));
    assert.equal(getServer(), "https://ytclip.i2n.duckdns.org");
    assert.equal(getKey(), "secret");
  }
  await assert.rejects(redeemInvite("http://clips.example", code));
  assert.equal(requests.length, 5);
  respond = (request) => reply(request, 201, {});
  await redeemInvite(origin, code);
  const keys = requests.map(({ data }) => JSON.parse(data).key);
  assert.equal(new Set(keys).size, 1);
  assert.equal(getKey(), keys[0]);
  // Another invite gets another key.
  await redeemInvite(origin, "b".repeat(64));
  assert.notEqual(getKey(), keys[0]);
});

test("a key is only repeated to the server it was made for", async () => {
  const code = "a".repeat(64);
  respond = (request) => request.onerror();
  await assert.rejects(redeemInvite("https://first.example", code));
  await assert.rejects(redeemInvite("https://second.example", code));
  const [first, second] = requests.map(({ data }) => JSON.parse(data).key);
  assert.notEqual(first, second);
});

test("concurrent invite completions each save a matching server and key", async () => {
  const code = "c".repeat(64);
  respond = () => {};
  const first = redeemInvite("https://first.example", code);
  const second = redeemInvite("https://second.example", code);
  const [firstKey, secondKey] = requests.map(({ data }) => JSON.parse(data).key);
  reply(requests[1], 201, {});
  await second;
  assert.deepEqual(storage.get("credentials"), {
    origin: "https://second.example",
    key: secondKey,
  });
  reply(requests[0], 201, {});
  await first;
  assert.deepEqual(storage.get("credentials"), {
    origin: "https://first.example",
    key: firstKey,
  });
  respond = (request) => reply(request, 200, { jobs: [] });
  await listClips();
  assert.equal(requests[2].url, "https://first.example/api/jobs");
  assert.equal(requests[2].headers.Authorization, `Bearer ${firstKey}`);
});
