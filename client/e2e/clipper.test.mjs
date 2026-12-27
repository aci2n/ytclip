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
let requests;
// What the server answers: its jobs, or an error instead of accepting a clip.
let jobs;
let refusal;

const server = createServer(async (request, response) => {
  const { method, url } = request;
  if (url.startsWith("/watch") || url.startsWith("/shorts")) {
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
  if (key === "Bearer wrong") {
    return response.writeHead(401).end('{"error":"invalid API key"}');
  }
  if (method === "POST" && url === "/api/jobs") {
    if (refusal) return response.writeHead(429).end(refusal);
    const id = `clip${jobs.length + 1}`;
    jobs.unshift({ id, state: "running", progress: 42 });
    return response.writeHead(202).end(JSON.stringify({ id }));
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

async function open(path) {
  await firefox.open(origin + path);
  await firefox.wait(() => video.readyState >= 1);
  await firefox.run(() => (storage.key = "secret"));
}

beforeEach(async () => {
  requests = [];
  jobs = [];
  refusal = "";
  await open("/watch?v=abcdefghijk");
});

const complete = (id) => {
  const job = jobs.find((job) => job.id === id);
  Object.assign(job, { state: "completed", share_url: `/c/${id}` });
};

const seek = (seconds) =>
  firefox.run(
    (seconds) =>
      new Promise((resolve) => {
        video.addEventListener("seeked", resolve, { once: true });
        video.currentTime = seconds;
      }),
    seconds,
  );

const button = () =>
  firefox.run(() => document.querySelector("#ytclip-button"));

const clickButton = async () => firefox.click(await button());

/** Click something in the bubble. */
const click = async (text) =>
  firefox.click(
    await firefox.wait(
      (text) =>
        [...document.querySelectorAll(".ytclip-row > *")].find(
          (node) => node.textContent === text,
        ),
      text,
    ),
  );

/** The text of each visible row, without spaces between its parts. */
const rows = () =>
  firefox.run(() =>
    [...document.querySelectorAll(".ytclip-row")]
      .filter((row) => row.checkVisibility())
      .map((row) => row.textContent),
  );

const selecting = (length) => `${length}ClipAudio onlyCancel`;

/** Wait until the bubble has exactly these rows. */
async function shows(...expected) {
  const deadline = Date.now() + 5000;
  let actual;
  do {
    actual = await rows();
    if (JSON.stringify(actual) === JSON.stringify(expected)) return;
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected);
}

const posted = (path) =>
  requests.filter(({ method, url }) => method === "POST" && url === path);

const ranges = () =>
  posted("/api/jobs").map(({ body }) => [body.start_ms, body.end_ms]);

test("two clicks make a clip and copy its link", async () => {
  await seek(50.4);
  await clickButton();
  await shows(selecting("0:00"));
  await seek(70.2);
  await shows(selecting("0:19"));
  const marked = await firefox.run(() => {
    const range = document.querySelector("#ytclip-range").getBoundingClientRect();
    const bar = range.width && document.querySelector(".ytp-progress-bar");
    const { left, width } = bar.getBoundingClientRect();
    return [(range.left - left) / width, range.width / width];
  });
  assert.ok(Math.abs(marked[0] - 50.4 / 200.5) < 0.01, `starts at ${marked}`);
  assert.ok(Math.abs(marked[1] - 19.8 / 200.5) < 0.01, `lasts ${marked}`);

  await clickButton();
  await shows("Clipping 42%");
  assert.equal(posted("/api/lookups").length, 1);
  assert.deepEqual(posted("/api/jobs"), [
    {
      method: "POST",
      url: "/api/jobs",
      key: "Bearer secret",
      body: {
        url: `${origin}/watch?v=abcdefghijk`,
        title: "Example video",
        mode: "video",
        start_ms: 50000,
        end_ms: 71000,
      },
    },
  ]);

  complete("clip1");
  await shows("Link copiedOpen");
  const link = `${origin}/c/clip1`;
  assert.deepEqual(await firefox.run(() => copied), [link]);
  const opens = () => document.querySelector(".ytclip-row a").href;
  assert.equal(await firefox.run(opens), link);
  await shows();
  assert.deepEqual(firefox.errors, []);
});

test("X clips like the button", async () => {
  await seek(10);
  await firefox.press("x");
  await seek(15);
  await shows(selecting("0:05"));
  await firefox.press("x");
  await shows("Clipping 42%");
  assert.deepEqual(ranges(), [[10000, 15000]]);
});

test("the bubble is above the button while that is in view", async () => {
  await clickButton();
  /** Its distances to the button and to the corner of the window. */
  const position = () =>
    firefox.run(() => {
      const box = (selector) =>
        document.querySelector(selector).getBoundingClientRect();
      const bubble = box(".ytclip-row");
      const button = box("#ytclip-button");
      const { clientWidth, clientHeight } = document.documentElement;
      const seen = document.elementFromPoint(bubble.left + 20, bubble.top + 5);
      return {
        visible: Boolean(seen?.closest(".ytclip-row")),
        button: [button.right - bubble.right, button.top - bubble.bottom],
        corner: [clientWidth - bubble.right, clientHeight - bubble.bottom],
      };
    });
  const near = async (name, expected) => {
    const { visible, [name]: actual } = await position();
    assert.equal(visible, true);
    assert.deepEqual(actual.map(Math.round), expected);
  };
  await near("button", [0, 20]);
  const fullscreen = () => document.querySelector("#fullscreen");
  await firefox.click(await firefox.run(fullscreen));
  await firefox.wait(() => document.fullscreenElement);
  await near("button", [0, 20]);
  await firefox.run(() => document.exitFullscreen());
  await firefox.wait(() => !document.fullscreenElement);
  // Firefox moves the bubble when it draws the scrolled page.
  await firefox.run(async () => {
    scrollTo(0, 2000);
    for (let frames = 0; frames < 2; frames++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
  await near("corner", [16, 20]);
});

test("X can still be typed and used in browser shortcuts", async () => {
  const search = () => document.querySelector("#search");
  await firefox.click(await firefox.run(search));
  await firefox.press("x");
  assert.equal(await firefox.run(() => search.value), "x");
  await firefox.run(() => search.blur());
  await firefox.press("Alt", "x");
  await shows();
});

test("a clip can be audio only", async () => {
  await seek(5);
  await clickButton();
  await seek(9);
  await click("Audio only");
  await shows("Clipping 42%");
  assert.equal(posted("/api/jobs")[0].body.mode, "audio");
});

test("the start can be moved back or dropped", async () => {
  await seek(40);
  await clickButton();
  await seek(30);
  await shows(selecting("0:00"));
  await clickButton();
  await seek(35);
  await shows(selecting("0:05"));
  await click("Cancel");
  await shows();
  await clickButton();
  await seek(38);
  await click("Clip");
  await shows("Clipping 42%");
  assert.deepEqual(ranges(), [[35000, 38000]]);
});

test("a double click only starts a clip", async () => {
  // The second click comes just after a whole second.
  await seek(20.95);
  await clickButton();
  await seek(21.1);
  await clickButton();
  await shows(selecting("0:00"));
  assert.deepEqual(ranges(), []);
});

test("clips end after two minutes or with the video", async () => {
  await seek(10.3);
  await clickButton();
  await seek(190);
  await shows(selecting("2:00 max"));
  await clickButton();
  await shows("Clipping 42%");
  await clickButton();
  await seek(200.4);
  await clickButton();
  await shows("Clipping 42%", "Clipping 42%");
  assert.deepEqual(ranges(), [
    [10000, 130000],
    [190000, 200500],
  ]);
});

test("another video drops the selection but not the clips", async () => {
  await clickButton();
  await seek(5);
  await clickButton();
  await clickButton();
  await shows("Clipping 42%", selecting("0:00"));
  await firefox.run(() => {
    history.pushState(null, "", "/watch?v=lmnopqrstuv");
    video.load();
  });
  await shows("Clipping 42%");
  await firefox.run(() => {
    history.pushState(null, "", "/");
    document.dispatchEvent(new Event("yt-navigate-finish"));
  });
  await firefox.wait(() => document.querySelector("#ytclip-button").hidden);
  complete("clip1");
  await shows("Link copiedOpen");
});

test("ads and livestreams cannot be clipped", async () => {
  await seek(20);
  await clickButton();
  await seek(26);
  await shows(selecting("0:06"));
  // An ad plays in the same element, with its own times.
  await firefox.run(() => movie_player.classList.add("ad-showing"));
  await seek(100);
  const disabled = () => document.querySelector("#ytclip-button").disabled;
  assert.equal(await firefox.run(disabled), true);
  await shows(selecting("0:06"));
  await click("Clip");
  await shows("Clipping 42%");
  assert.deepEqual(ranges(), [[20000, 26000]]);
  await firefox.press("x");
  await shows("Clipping 42%");

  await firefox.run(() => movie_player.classList.remove("ad-showing"));
  await seek(50);
  assert.equal(await firefox.run(disabled), false);
  await firefox.run(() =>
    Object.defineProperty(video, "duration", { value: Infinity }),
  );
  await seek(51);
  assert.equal(await firefox.run(disabled), true);
});

test("without a control bar, the button is in the corner", async () => {
  const cornered = () => {
    const button = document.querySelector("#ytclip-button");
    const { right, bottom } = button.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    return clientWidth - right === 16 && clientHeight - bottom === 20;
  };
  assert.equal(await firefox.run(cornered), false);
  await firefox.run(() => {
    document.querySelector(".ytp-right-controls").style.display = "none";
  });
  await seek(5);
  assert.equal(await firefox.run(cornered), true);

  await open("/shorts/abcdefghijk");
  assert.equal(await firefox.run(cornered), true);
  await seek(5);
  await clickButton();
  await seek(8);
  await shows(selecting("0:03"));
  await clickButton();
  await shows("Clipping 42%");
});

test("the key is requested when it is missing or wrong", async () => {
  await firefox.run(() => (storage.key = ""));
  await clickButton();
  await shows();
  firefox.answer("wrong");
  await clickButton();
  await shows(selecting("0:00"), "invalid API key");
  firefox.answer("secret");
  await seek(5);
  await clickButton();
  await shows("invalid API key", "Clipping 42%");
  assert.equal(posted("/api/jobs")[0].key, "Bearer secret");
});

test("the reason for a failure is shown until it can be seen", async () => {
  refusal = '{"error":"API key quota reached: 5 clips per minute"}';
  await clickButton();
  await seek(5);
  await firefox.run(() =>
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    }),
  );
  await clickButton();
  await shows("API key quota reached: 5 clips per minute");
  // Results stay for 8 seconds, here 0.4, once the tab is visible.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await shows("API key quota reached: 5 clips per minute");
  await firefox.run(() => {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await shows();
  assert.deepEqual(await firefox.run(() => copied), []);
});
