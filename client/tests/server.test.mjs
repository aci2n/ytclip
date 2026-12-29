import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  createDeviceLink,
  getKey,
  getServer,
  listClips,
  listPending,
  poll,
  prepareClip,
  requestClip,
  redeemInvite,
  validateOrigin,
} = load("server.js", [
  "createDeviceLink",
  "getKey",
  "getServer",
  "listClips",
  "listPending",
  "poll",
  "prepareClip",
  "requestClip",
  "redeemInvite",
  "validateOrigin",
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

/**
 * Poll while the server answers like this, one after each wait. Returns how many
 * seconds the script waited before each request, and why it gave up.
 */
async function polls(...answers) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let ended = false;
  let message;
  const more = async () => (await listPending()).length > 0;
  poll(more)
    .catch((error) => (message = error.message))
    .finally(() => (ended = true));
  const delays = [];
  for (const answer of answers) {
    respond = answer;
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
  return { delays, ended, message };
}

const running = (request) => reply(request, 200, { jobs: [{ id: "a" }] });
const finished = (request) => reply(request, 200, { jobs: [] });

test("requests go to the server of the invite with the key", async () => {
  respond = (request) => reply(request, 200, { jobs: [] });
  await listClips();
  const [{ method, url, headers, data }] = requests;
  assert.equal(method, "GET");
  assert.equal(url, "https://ytclip.i2n.duckdns.org/api/jobs?limit=100");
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

test("progress is requested every second until nothing is pending", async () => {
  const result = await polls(running, running, finished);
  assert.deepEqual(result, {
    delays: [1, 1, 1],
    ended: true,
    message: undefined,
  });
  assert.equal(
    requests[0].url,
    "https://ytclip.i2n.duckdns.org/api/jobs/pending",
  );
});

test("temporary failures are retried less and less often", async () => {
  const offline = (request) => request.onerror();
  const down = (request) =>
    request.onload({ status: 502, responseText: "<html>" });
  const busy = (request) => reply(request, 429, { error: "busy" });
  const recovered = await polls(offline, down, busy, running, finished);
  assert.deepEqual(recovered.delays, [1, 2, 4, 8, 1]);
  assert.equal(recovered.message, undefined);

  const lost = await polls(down, down, down, down, down, down);
  assert.deepEqual(lost.delays, [1, 2, 4, 8, 16, 32]);
  assert.equal(lost.message, "Server error (HTTP 502)");
});

test("a refusal ends the wait", async () => {
  const revoked = (request) =>
    reply(request, 401, { error: "invalid API key" });
  const { ended, message } = await polls(revoked);
  assert.ok(ended);
  assert.match(message, NO_KEY);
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
  assert.equal(requests[2].url, "https://first.example/api/jobs?limit=100");
  assert.equal(requests[2].headers.Authorization, `Bearer ${firstKey}`);
});
