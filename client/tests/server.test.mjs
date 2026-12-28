import { createRequire } from "node:module";
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

const ClipServer = createRequire(import.meta.url)("../src/server.js");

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
  const id = await ClipServer.create({ mode: "video" });
  const finished = ClipServer.finish(id, (n) => progress.push(n));
  const settled = finished.then(
    (job) => ({ link: ClipServer.link(job) }),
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
  await ClipServer.request("GET", "/api/jobs");
  const [{ method, url, headers, data }] = requests;
  assert.equal(method, "GET");
  assert.equal(url, "https://ytclip.i2n.duckdns.org/api/jobs");
  assert.equal(headers.Authorization, "Bearer secret");
  assert.equal(data, undefined);
});

test("another server never receives the previous one's key", () => {
  const saved = [];
  globalThis.GM_setValue = (...entry) => saved.push(entry);
  ClipServer.setOrigin(" https://clips.example/ ");
  assert.deepEqual(saved, [
    ["key", ""],
    ["server", "https://clips.example"],
  ]);
  storage.set("server", "https://clips.example");
  ClipServer.setOrigin("https://clips.example");
  assert.equal(saved.length, 2);
});

test("only trusted server origins are accepted", () => {
  for (const origin of ["http://127.0.0.1:8080", "http://localhost"]) {
    ClipServer.setOrigin(origin);
    assert.equal(ClipServer.origin(), origin);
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
    assert.throws(() => ClipServer.setOrigin(value));
  }
  assert.equal(ClipServer.origin(), "http://localhost");
});

test("a rejected key is forgotten, unless it was replaced", async () => {
  const error = { error: "invalid API key" };
  respond = (request) => {
    storage.set("key", "newer");
    reply(request, 401, error);
  };
  await assert.rejects(ClipServer.prepare("url"), /invalid API key/);
  assert.equal(ClipServer.key(), "newer");
  respond = (request) => reply(request, 401, error);
  await assert.rejects(ClipServer.prepare("url"), /invalid API key/);
  assert.equal(ClipServer.key(), "");
});

test("clips do not depend on lookups", async () => {
  respond = (request) => reply(request, 429, { error: "too many lookups" });
  await ClipServer.prepare("url");
  respond = (request) => request.onerror();
  await ClipServer.prepare("url");
  assert.equal(ClipServer.key(), "secret");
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
  const revoked = (request) => reply(request, 401, { error: "invalid API key" });
  assert.equal((await clip(revoked)).message, "invalid API key");
});

test("another key is not used to look for the clip", async () => {
  const replaced = (request) => {
    storage.set("key", "newer");
    request.onerror();
  };
  const { message } = await clip(replaced, []);
  assert.equal(message, "The API key has changed");
  assert.equal(requests.length, 2);
});
