import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  getKey,
  getServer,
  listClips,
  prepareClip,
  requestClip,
  redeemInvite,
  setKey,
  setServer,
  shareLink,
  waitForClip,
} = load("server.js", [
  "getKey",
  "getServer",
  "listClips",
  "prepareClip",
  "requestClip",
  "redeemInvite",
  "setKey",
  "setServer",
  "shareLink",
  "waitForClip",
]);

const flush = () => new Promise((resolve) => setImmediate(resolve));

let storage;
let requests;
// Handles each request that the script sends.
let respond;

beforeEach(() => {
  storage = new Map([["key", "secret"]]);
  requests = [];
  globalThis.GM_getValue = (name, fallback) =>
    storage.has(name) ? storage.get(name) : fallback;
  globalThis.GM_setValue = (name, value) => storage.set(name, value);
  globalThis.GM_xmlhttpRequest = (request) => {
    requests.push(request);
    respond(request);
  };
});

function reply(request, status, body) {
  request.onload({ status, responseText: JSON.stringify(body) });
}

/** Make a clip while the server lists these jobs, one after each wait. */
async function clip(...lists) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const progress = [];
  respond = (request) => reply(request, 202, { id: "a" });
  const id = await requestClip({ mode: "video" });
  const finished = waitForClip(id, (n) => progress.push(n));
  const settled = finished.then(
    (job) => ({ link: shareLink(job) }),
    ({ message }) => ({ message }),
  );
  await flush();
  const delays = [];
  for (const list of lists) {
    respond = (request) =>
      list instanceof Function
        ? list(request)
        : reply(request, 200, { jobs: [{ id: "other" }, ...list] });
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

test("requests go to the default server with the key", async () => {
  respond = (request) => reply(request, 200, { jobs: [] });
  await listClips();
  const [{ method, url, headers, data }] = requests;
  assert.equal(method, "GET");
  assert.equal(url, "https://ytclip.i2n.duckdns.org/api/jobs?limit=100");
  assert.equal(headers.Authorization, "Bearer secret");
  assert.equal(data, undefined);
});

test("existing saved server choices and keys survive an upgrade", async () => {
  storage.set("server", "https://clips.example");
  respond = (request) => reply(request, 200, { jobs: [] });
  await listClips();
  assert.equal(requests[0].url, "https://clips.example/api/jobs?limit=100");
  assert.equal(requests[0].headers.Authorization, "Bearer secret");
  assert.equal(storage.has("credentials"), false);
  setKey("replacement");
  assert.deepEqual(storage.get("credentials"), {
    origin: "https://clips.example",
    key: "replacement",
  });
});

test("another server never receives the previous one's key", () => {
  const saved = [];
  globalThis.GM_setValue = (...entry) => {
    saved.push(entry);
    storage.set(...entry);
  };
  setServer(" https://clips.example/ ");
  assert.deepEqual(saved, [
    ["credentials", { origin: "https://clips.example", key: "" }],
  ]);
  setServer("https://clips.example");
  assert.equal(saved.length, 1);
});

test("only trusted server origins are accepted", () => {
  for (const origin of ["http://127.0.0.1:8080", "http://localhost"]) {
    setServer(origin);
    assert.equal(getServer(), origin);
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
    assert.throws(() => setServer(value));
  }
  assert.equal(getServer(), "http://localhost");
});

test("a rejected key is forgotten, unless it was replaced", async () => {
  const error = { error: "invalid API key" };
  respond = (request) => {
    setKey("newer");
    reply(request, 401, error);
  };
  await assert.rejects(prepareClip("url"), /invalid API key/);
  assert.equal(getKey(), "newer");
  respond = (request) => reply(request, 401, error);
  await assert.rejects(prepareClip("url"), /invalid API key/);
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

test("a clip is followed until its link works", async () => {
  const result = await clip(
    [{ id: "a", state: "queued", progress: null }],
    [{ id: "a", state: "running", progress: 42 }],
    [{ id: "a", state: "completed", progress: 100, share_url: "/c/a" }],
  );
  assert.equal(result.link, "https://ytclip.i2n.duckdns.org/c/a");
  assert.deepEqual(result.progress, [42]);
  assert.deepEqual(result.delays, [1, 1, 1]);
  assert.deepEqual(JSON.parse(requests[0].data), { mode: "video" });
});

test("failed and deleted clips say so", async () => {
  const failed = { id: "a", state: "failed", error: "No longer public" };
  assert.equal((await clip([failed])).message, "No longer public");
  assert.equal((await clip([])).message, "The clip was deleted");
});

test("temporary failures are retried less and less often", async () => {
  const offline = (request) => request.onerror();
  const down = (request) =>
    request.onload({ status: 502, responseText: "<html>" });
  const busy = (request) => reply(request, 429, { error: "busy" });
  const running = [{ id: "a", state: "running", progress: 1 }];
  const done = [{ id: "a", state: "completed", share_url: "/c/a" }];
  const recovered = await clip(offline, down, busy, running, done);
  assert.deepEqual(recovered.delays, [1, 2, 4, 8, 1]);
  assert.match(recovered.link, /\/c\/a$/);

  const lost = await clip(down, down, down, down, down, down);
  assert.deepEqual(lost.delays, [1, 2, 4, 8, 16, 32]);
  assert.equal(lost.message, "Server error (HTTP 502)");
});

test("a refusal ends the wait", async () => {
  const revoked = (request) =>
    reply(request, 401, { error: "invalid API key" });
  assert.equal((await clip(revoked)).message, "invalid API key");
});

test("another key is not used to look for the clip", async () => {
  const replaced = (request) => {
    setKey("newer");
    request.onerror();
  };
  const { message } = await clip(replaced, []);
  assert.equal(message, "The API key has changed");
  assert.equal(requests.length, 2);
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
  assert.equal(storage.get("invite"), null);
});

test("an older server's own key is used instead", async () => {
  const key = "b".repeat(64);
  respond = (request) => reply(request, 201, { key });
  await redeemInvite("https://clips.example", "a".repeat(64));
  assert.equal(getServer(), "https://clips.example");
  assert.equal(getKey(), key);
});

test("an invite can be tried again with the same key", async () => {
  const origin = "https://clips.example";
  const code = "a".repeat(64);
  for (const fail of [
    (request) => request.onerror(),
    (request) => request.ontimeout(),
    (request) => request.onload({ status: 502, responseText: "<html>" }),
    (request) => reply(request, 503, { error: "server is busy" }),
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
