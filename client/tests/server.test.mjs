import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  createDeviceLink,
  followClips,
  getKey,
  getServer,
  listClips,
  prepareClip,
  requestClip,
  redeemInvite,
  validateOrigin,
} = load("server.js", [
  "createDeviceLink",
  "followClips",
  "getKey",
  "getServer",
  "listClips",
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
 * Follow the clips while the server answers like this. Returns the second of each
 * request with what it asked for, and what the list was told.
 */
async function follow(answers, id) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const asked = [];
  const told = [];
  let second = 0;
  const refresh = followClips({
    show: (jobs) => told.push(["show", ...jobs.map(({ id }) => id)]),
    advance: ([{ progress }]) => told.push(["advance", progress]),
    fail: ({ message }, final) => told.push([message, final]),
  });
  respond = (request) => {
    const { pathname } = new URL(request.url);
    asked.push([second, pathname === "/api/jobs" ? "all" : "pending"]);
    answers.shift()?.(request, refresh);
  };
  refresh(id);
  for (; second < 100; second++) {
    await flush();
    mock.timers.tick(1000);
  }
  mock.timers.reset();
  return { asked, told };
}

const lists =
  (...jobs) =>
  (request) =>
    reply(request, 200, { jobs });
const down = (request) =>
  request.onload({ status: 502, responseText: "<html>" });
const running = { id: "a", state: "running" };
const completed = { id: "a", state: "completed" };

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

test("only unfinished clips are followed, by their progress", async () => {
  const idle = await follow([lists(completed, { id: "b", state: "failed" })]);
  assert.deepEqual(idle.asked, [[0, "all"]]);

  const { asked, told } = await follow([
    lists({ id: "a", state: "queued" }),
    lists({ id: "a", progress: 1 }),
    lists({ id: "a", progress: 42 }),
    // It is gone, and only the whole list tells why.
    lists(),
    lists(completed),
  ]);
  assert.deepEqual(asked, [
    [0, "all"],
    [1, "pending"],
    [2, "pending"],
    [3, "pending"],
    [3, "all"],
  ]);
  assert.deepEqual(told, [
    ["show", "a"],
    ["advance", 1],
    ["advance", 42],
    ["show", "a"],
  ]);
});

test("outdated answers and failures are ignored", async () => {
  for (const outdated of [lists(), down]) {
    const { asked, told } = await follow([
      (request, refresh) => {
        // The server accepts a clip before this answer arrives.
        refresh("a");
        assert.equal(requests.at(-1), request);
        outdated(request);
      },
      lists(running),
      lists(),
      lists(completed),
    ]);
    assert.deepEqual(asked.slice(0, 3), [
      [0, "all"],
      [0, "all"],
      [1, "pending"],
    ]);
    assert.deepEqual(told, [
      ["show", "a"],
      ["show", "a"],
    ]);
  }
});

test("failures are retried less and less often for a minute", async () => {
  const offline = (request) => request.onerror();
  const busy = (request) => reply(request, 429, { error: "busy" });
  const recovered = await follow([
    lists(running),
    offline,
    down,
    busy,
    lists(running),
    lists(),
    lists(completed),
  ]);
  assert.deepEqual(
    recovered.asked.map(([second]) => second),
    [0, 1, 3, 7, 15, 16, 16],
  );
  // More than the progress can have changed.
  assert.deepEqual(recovered.asked[4], [15, "all"]);

  const lost = await follow([lists(running), ...Array(9).fill(down)]);
  const error = "Server error (HTTP 502)";
  assert.deepEqual(
    lost.asked.map(([second]) => second),
    [0, 1, 3, 7, 15, 31, 63].slice(0, 7),
  );
  assert.deepEqual(lost.told.slice(-2), [
    [error, false],
    [error, true],
  ]);
});

test("a new clip does not wait for the next retry", async () => {
  let again;
  const { asked, told } = await follow([
    (request, refresh) => {
      again = refresh;
      lists(running)(request);
    },
    down,
    down,
    (request) => {
      down(request);
      setImmediate(() => again("b"));
    },
    lists(completed),
  ]);
  // The next one would be at 15.
  assert.deepEqual(asked.at(-1), [8, "all"]);
  assert.deepEqual(told.at(-1), ["show", "a"]);
});

test("a refusal ends the wait, also for a clip not listed yet", async () => {
  const revoked = (request) =>
    reply(request, 401, { error: "invalid API key" });
  const { asked, told } = await follow([down, revoked], "a");
  assert.deepEqual(
    asked.map(([second]) => second),
    [0, 2],
  );
  const [[, retried], [message, final]] = told;
  assert.deepEqual([retried, final], [false, true]);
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
