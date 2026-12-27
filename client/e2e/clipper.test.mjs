// Test the userscript in real Firefox with a mock YouTube page and clip server.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { launch } from "./firefox.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("page.html");
const script = read("../dist/ytclip.user.js");

let firefox;
let origin;
let jobs;
let requests;

const server = createServer(async (request, response) => {
  const { method, url } = request;
  if (url.startsWith("/watch")) {
    response.setHeader("content-type", "text/html");
    // Like YouTube, reject HTML injection.
    response.setHeader(
      "content-security-policy",
      "require-trusted-types-for 'script'",
    );
    return response.end(html);
  }
  if (url === "/ytclip.user.js") {
    response.setHeader("content-type", "text/javascript");
    return response.end(script);
  }
  if (!url.startsWith("/api/")) return response.writeHead(404).end();
  let body = "";
  for await (const chunk of request) body += chunk;
  const key = request.headers.authorization;
  requests.push({ method, url, key, body: body && JSON.parse(body) });
  if (method === "POST" && url === "/api/jobs") {
    const { title, start_ms, end_ms } = JSON.parse(body);
    const source = "https://www.youtube.com/watch?v=abcdefghijk";
    const job = { id: "new", title, url: source, start_ms, end_ms };
    jobs = [{ ...job, state: "running", phase: "downloading", progress: 42 }];
    return response.writeHead(202).end('{"id":"new"}');
  }
  response.end(JSON.stringify({ jobs }));
});

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  firefox = await launch();
});

after(async () => {
  await firefox?.close();
  server.closeAllConnections();
  server.close();
});

beforeEach(async () => {
  jobs = [];
  requests = [];
  await firefox.open(`${origin}/watch?v=abcdefghijk`);
  await firefox.wait(() => video.readyState >= 1);
});

/** Wait for a visible control with this text or field name. */
const control = (name) =>
  firefox.wait((name) => {
    const { shadowRoot } = document.body.lastElementChild;
    return [...shadowRoot.querySelectorAll("button, a, input, span, summary")].find(
      (node) =>
        node.checkVisibility() &&
        (node.textContent === name || node.name === name),
    );
  }, name);

const click = async (name) => firefox.click(await control(name));

const playerButton = () =>
  firefox.run(() => document.querySelector("#movie_player [title*=ytclip]"));

const openPanel = async () => firefox.click(await playerButton());

const pillVisible = () =>
  firefox.run(() => {
    const { shadowRoot } = document.body.lastElementChild;
    return shadowRoot.querySelector(".pill").checkVisibility();
  });

const posted = (path) =>
  requests.filter(({ method, url }) => method === "POST" && url === path);

test("a clip can be created, followed and shared", async () => {
  await firefox.run(() => (video.currentTime = 5));
  assert.equal(await pillVisible(), false);
  await openPanel();
  firefox.answer("secret");
  await click("Set API key");
  await firefox.wait(() => storage.key === "secret");

  // Firefox itself rejects the empty end time.
  await click("Clip");
  await click("end");
  await firefox.type("0:12");
  assert.deepEqual(await firefox.run(() => shortcuts), []);
  await click("Clip");
  await control("Clipping 42%");
  assert.equal(posted("/api/lookups").length, 1);
  assert.deepEqual(posted("/api/jobs"), [
    {
      method: "POST",
      url: "/api/jobs",
      key: "Bearer secret",
      body: {
        url: `${origin}/watch?v=abcdefghijk`,
        start_ms: 5000,
        end_ms: 12000,
        mode: "video",
        title: "Example video",
      },
    },
  ]);

  jobs = [{ ...jobs[0], state: "completed", share_url: "/c/new", views: 0 }];
  const link = `${origin}/c/new`;
  await control("Link copied");
  assert.deepEqual(await firefox.run(() => copied), [link]);
  await click("Link copied");
  await click("Copy link");
  assert.deepEqual(await firefox.run(() => copied), [link, link]);
  assert.deepEqual(firefox.errors, []);
});

test("one click clips the last seconds", async () => {
  await firefox.run(() => {
    storage.key = "secret";
    video.currentTime = 40;
  });
  await openPanel();
  await click("Audio");
  await click("30s");
  await control("Clipping 42%");
  const [{ body }] = posted("/api/jobs");
  assert.deepEqual(
    [body.start_ms, body.end_ms, body.mode],
    [10000, 40000, "audio"],
  );
  assert.deepEqual(firefox.errors, []);
});

test("a clip can be made with the keyboard alone", async () => {
  await firefox.run(() => {
    storage.key = "secret";
    video.currentTime = 40;
  });
  await firefox.press("Alt", "c");
  await control("start");
  await firefox.press("ArrowDown");
  await firefox.press("Shift", "ArrowDown");
  await firefox.wait(() => video.currentTime === 38.9);
  await firefox.run(() => (video.currentTime = 45));
  await firefox.press("e");
  await firefox.press("Enter");
  await control("Clipping 42%");
  const [{ body }] = posted("/api/jobs");
  assert.deepEqual([body.start_ms, body.end_ms], [38900, 45000]);
  // Only the modifier itself, pressed outside the panel, reached YouTube.
  assert.deepEqual(await firefox.run(() => shortcuts), ["Alt"]);
  assert.deepEqual(firefox.errors, []);
});

test("C clips once the times are complete", async () => {
  await firefox.run(() => {
    storage.key = "secret";
    video.currentTime = 40;
  });
  await firefox.press("Alt", "c");
  await control("start");
  await firefox.press("c");
  assert.equal(posted("/api/jobs").length, 0);
  await firefox.run(() => (video.currentTime = 45));
  await firefox.press("e");
  await firefox.press("c");
  await control("Clipping 42%");
  const [{ body }] = posted("/api/jobs");
  assert.deepEqual([body.start_ms, body.end_ms], [40000, 45000]);
});

test("V and A choose the clip type", async () => {
  await firefox.press("Alt", "c");
  await control("start");
  const mode = () =>
    document.body.lastElementChild.shadowRoot.querySelector("[name=mode]:checked")
      .value;
  assert.equal(await firefox.run(mode), "video");
  await firefox.press("a");
  assert.equal(await firefox.run(mode), "audio");
  await firefox.press("v");
  assert.equal(await firefox.run(mode), "video");
});

test("Tab goes straight from the start to the end time", async () => {
  await firefox.press("Alt", "c");
  await control("start");
  await firefox.press("Tab");
  const focused = () => document.body.lastElementChild.shadowRoot.activeElement;
  assert.equal(await firefox.run(`() => (${focused})().name`), "end");
});

test("preview plays the selected range", async () => {
  await openPanel();
  await click("end");
  await firefox.type("0:01");
  await click("Preview");
  await firefox.wait(() => !video.paused);
  await firefox.wait(() => video.paused);
  const stopped = await firefox.run(() => video.currentTime);
  assert.ok(stopped >= 1 && stopped < 2, `stopped at ${stopped}`);
});

test("a new video closes the panel without YouTube's own event", async () => {
  await openPanel();
  await click("end");
  await firefox.type("0:12");
  await firefox.run(() => {
    history.pushState(null, "", "/watch?v=lmnopqrstuv");
    video.load();
  });
  await firefox.wait(() => {
    const { shadowRoot } = document.body.lastElementChild;
    return !shadowRoot.querySelector("form").checkVisibility();
  });
  await openPanel();
  const value = () =>
    document.body.lastElementChild.shadowRoot.querySelector("[name=end]").value;
  assert.equal(await firefox.run(value), "");
});

test("nudging to the end does not finish the video", async () => {
  await firefox.run(() => {
    window.ended = 0;
    video.addEventListener("ended", () => window.ended++);
    video.currentTime = 58;
    return video.play();
  });
  await firefox.press("Alt", "c");
  await control("start");
  await firefox.press("ArrowUp");
  await firefox.press("ArrowUp");
  await firefox.press("ArrowUp");
  await firefox.wait(() => !video.seeking && video.currentTime > 59.8);
  assert.equal(await firefox.run(() => video.paused), true);
  const start = () =>
    document.body.lastElementChild.shadowRoot.querySelector("[name=start]");
  const field = await firefox.run(`() => (${start})().value`);
  assert.equal(field, "01:00");
  assert.equal(await firefox.run(() => window.ended), 0);
});

test("the player button toggles the panel", async () => {
  const state = () =>
    document
      .querySelector("#movie_player [title*=ytclip]")
      .getAttribute("aria-expanded");
  await openPanel();
  await control("start");
  assert.equal(await firefox.run(state), "true");
  await openPanel();
  assert.equal(await firefox.run(state), "false");
  // Opened with the keyboard, it moves the focus into the panel.
  await firefox.press("Enter");
  await control("end");
  await firefox.press("e");
  await firefox.wait(
    () =>
      document.body.lastElementChild.shadowRoot.querySelector("[name=end]")
        .value === "00:00",
  );
});

test("the button hides in fullscreen", async () => {
  const visible = () =>
    document.querySelector("#movie_player [title*=ytclip]").checkVisibility();
  assert.equal(await firefox.run(visible), true);
  const fullscreen = () => document.querySelector("#fullscreen");
  await firefox.click(await firefox.run(fullscreen));
  await firefox.wait(
    () =>
      !document.querySelector("#movie_player [title*=ytclip]").checkVisibility(),
  );
  assert.equal(await pillVisible(), false);
  await firefox.run(() => document.exitFullscreen());
  await firefox.wait(visible);
});

test("the corner button replaces a missing player button", async () => {
  await firefox.run(() => {
    document.querySelector(".ytp-right-controls").remove();
    document.dispatchEvent(new Event("yt-navigate-finish"));
  });
  await click("Clip");
  await control("start");
});
