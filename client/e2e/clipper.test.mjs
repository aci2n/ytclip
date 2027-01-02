// Test the userscript in real Firefox with a mock YouTube page and clip server.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { launch } from "./firefox.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("page.html");
const script = read("../dist/ytclip.user.js");
const invitePage = read("../../server/templates/invite.html");
const manager = read("manager.js");
const inviteCode = "a".repeat(64);
let scriptInstalled = false;
// The key that is stored before the script starts.
let savedKey = "";
let inviteRefusal;

let firefox;
let origin;
let requests;
// What the server answers: its jobs, or an error instead of accepting a clip.
let jobs;
let refusal;
// Whether it fails to list them.
let down;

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
  if (url === "/invite") {
    response.setHeader("content-type", "text/html");
    const injected = scriptInstalled
      ? '<script src="/manager.js"></script><script src="/ytclip.user.js"></script>'
      : "";
    return response.end(invitePage.replace("</body>", injected + "</body>"));
  }
  if (url === "/invite/clipper.webp" || url === "/invite/clip.webp") {
    response.setHeader("content-type", "image/webp");
    return response.end(
      readFileSync(new URL("../../doc/" + url.split("/").pop(), import.meta.url)),
    );
  }
  if (method === "POST" && url === "/api/invites/redeem") {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push({
      method,
      url,
      key: request.headers.authorization,
      body: JSON.parse(body),
    });
    if (inviteRefusal) {
      const { status, error } = inviteRefusal;
      return response.writeHead(status).end(JSON.stringify({ error }));
    }
    return response.writeHead(201).end("{}");
  }
  if (url === "/manager.js") {
    response.setHeader("content-type", "text/javascript");
    return response.end(`${manager}
storage.credentials.key = "${savedKey}";`);
  }
  if (url === "/ytclip.user.js") {
    response.setHeader("content-type", "text/javascript");
    return response.end(script);
  }
  if (url.endsWith("/image.jpg")) {
    if (url.includes("missing")) return response.writeHead(404).end();
    response.setHeader("content-type", "image/svg+xml");
    return response.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"/>',
    );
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
    const share_url = `/c/${id}`;
    const job = { id, share_url, state: "running", progress: 42 };
    jobs.unshift({ ...job, ...JSON.parse(body) });
    return response.writeHead(202).end(JSON.stringify({ id, share_url }));
  }
  if (method === "POST" && url === "/api/invites") {
    const link = `${origin}/invite#${inviteCode}`;
    return response.writeHead(201).end(JSON.stringify({ url: link }));
  }
  if (url === "/api/jobs" || url.startsWith("/api/jobs?from=")) {
    if (down) return response.writeHead(502).end();
    // Ten at a time.
    const from = Number(url.split("=")[1] ?? 0);
    const next = from + 10 < jobs.length ? from + 10 : null;
    const page = jobs.slice(from, from + 10);
    return response.end(JSON.stringify({ jobs: page, next }));
  }
  const index = jobs.findIndex(({ id }) => url === `/api/jobs/${id}`);
  if (index < 0) {
    return response.writeHead(404).end('{"error":"The clip was deleted"}');
  }
  response.end(JSON.stringify(jobs[index]));
  if (method === "DELETE") jobs.splice(index, 1);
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
  await firefox.run(() => {
    storage.credentials = { origin: location.origin, key: "secret" };
  });
}

beforeEach(async () => {
  requests = [];
  jobs = [];
  refusal = "";
  down = false;
  firefox.answer(undefined);
  await open("/watch?v=abcdefghijk");
});

const complete = (id) => {
  const job = jobs.find((job) => job.id === id);
  Object.assign(job, { state: "completed", views: 0 });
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

const find = (selector) =>
  firefox.run((selector) => document.querySelector(selector), selector);

const clickButton = async () => firefox.click(await find("#ytclip-button"));

/** Expand the list above the trimmer, or collapse it. */
const toggleList = async () =>
  firefox.click(await find("#ytclip-list summary"));

/** Click something in the trimmer or in the list. */
const click = async (text) =>
  firefox.click(
    await firefox.wait(
      (text) =>
        [...document.querySelectorAll("[id^=ytclip] button")].find(
          (node) => node.textContent === text && node.checkVisibility(),
        ),
      text,
    ),
  );

/** Wait until a function returns this. */
async function becomes(read, expected) {
  const deadline = Date.now() + 5000;
  let actual;
  do {
    actual = await read();
    if (isDeepStrictEqual(actual, expected)) return;
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected);
}

/** Wait until this is on the button. */
const marks = (expected) =>
  becomes(
    () =>
      firefox.run(() => {
        const badge = document.querySelector("#ytclip-badge");
        return badge.checkVisibility() ? badge.textContent : "";
      }),
    expected,
  );

/** Wait until the trimmer shows this start, end and length, or is closed. */
const selects = (...expected) =>
  becomes(
    () =>
      firefox.run(() => {
        const trimmer = document.querySelector("#ytclip-trimmer");
        if (!trimmer.checkVisibility()) return [];
        const times = trimmer.querySelectorAll("input");
        const preview = trimmer.querySelector("#ytclip-preview");
        return [...[...times].map(({ value }) => value), preview.textContent];
      }),
    expected,
  );

/** Wait until the list shows these clips and errors, or is collapsed. */
const lists = (...expected) =>
  becomes(
    () =>
      firefox.run(() =>
        [...document.querySelectorAll("#ytclip-problem, .ytclip-clip, #ytclip-empty")]
          .filter((row) => row.checkVisibility())
          .map((row) => {
            const progress = row.querySelector("progress");
            return row.textContent + (progress ? ` ${progress.value}%` : "");
          }),
      ),
    expected,
  );

/** Wait until the trimmer gives this reason for not making the clip. */
const refuses = (reason) =>
  becomes(
    () =>
      firefox.run(() => {
        const refusal = document.querySelector("#ytclip-refusal");
        return refusal.checkVisibility() ? refusal.textContent : "";
      }),
    reason,
  );

/** Wait until the handles and the playback position are here on the bar. */
const draws = (...expected) =>
  becomes(
    () =>
      firefox.run(() => {
        const box = (selector) =>
          document.querySelector(selector).getBoundingClientRect();
        const track = box("#ytclip-track");
        return [
          box(".ytclip-start").right,
          box(".ytclip-end").left,
          box("#ytclip-playhead").left,
        ].map((x) => Math.round(((x - track.left) * 150) / track.width));
      }),
    expected,
  );

/** Ask for a clip and close the trimmer before the server can answer. */
const clipAndClose = () =>
  firefox.run(() => {
    document.querySelector("#ytclip-clip-button").click();
    const press = new KeyboardEvent("keydown", { key: "x", bubbles: true });
    document.body.dispatchEvent(press);
  });

/** Drag a handle. The bar shows 150 seconds. */
async function drag(edge, seconds) {
  const width = await firefox.run(
    () => document.querySelector("#ytclip-track").clientWidth,
  );
  const pixels = Math.round((seconds * width) / 150);
  await firefox.drag(await find(`.ytclip-${edge}`), pixels);
}

/** Type a time as the start (0) or the end (1). */
const type = async (index, text) => {
  const input = await firefox.run((index) => {
    const input = document.querySelectorAll("#ytclip-times input")[index];
    input.select();
    return input;
  }, index);
  await firefox.click(input);
  await firefox.run(() => document.activeElement.select());
  await firefox.type(text);
};

/** Wait until this is the tooltip of the button, and its name. */
const explains = (expected) =>
  becomes(
    () =>
      firefox.run(() => {
        const { title, ariaLabel } = document.querySelector("#ytclip-button");
        return [title, ariaLabel];
      }),
    [expected, expected],
  );

const isAt = (seconds) =>
  becomes(() => firefox.run(() => video.currentTime), seconds);

const posted = (path) =>
  requests.filter(({ method, url }) => method === "POST" && url === path);

const ranges = () =>
  posted("/api/jobs").map(({ body }) => [body.start_ms, body.end_ms]);

test("the trimmer clips the current moment and copies the link", async () => {
  await seek(55.4);
  await explains("Clip (X)");
  await clickButton();
  await explains("Close (X)");
  await selects("0:35", "1:05", "30 s");
  await lists("No clips yet");
  // The video goes on from there.
  await isAt(55.4);
  assert.equal(posted("/api/lookups").length, 1);
  // Another click only closes it.
  await clickButton();
  await selects();
  await explains("Clip (X)");
  await clickButton();
  await click("Clip");
  await marks("1");
  await selects();
  await isAt(55.4);
  assert.deepEqual(posted("/api/jobs"), [
    {
      method: "POST",
      url: "/api/jobs",
      key: "Bearer secret",
      body: {
        url: `${origin}/watch?v=abcdefghijk`,
        title: "Example video",
        start_ms: 35000,
        end_ms: 65000,
      },
    },
  ]);

  // The link can be shared before the clip is ready, and is copied only once.
  const link = `${origin}/c/clip1`;
  assert.deepEqual(await firefox.run(() => copied), [link]);
  complete("clip1");
  await marks("✓");
  assert.deepEqual(await firefox.run(() => copied), [link]);
  assert.deepEqual(await firefox.run(() => notified), [
    ["Link copied", `Example video\n${link}`],
    ["Clip ready", `Example video\n${link}`],
  ]);
  await firefox.run(() => notificationClicks.at(-1)());
  assert.deepEqual(await firefox.run(() => opened), [`${origin}/c/clip1`]);
  // It glows the first time that the user sees it.
  const glowing = () =>
    [...document.querySelectorAll(".ytclip-clip")].map(
      (row) => row.getAnimations().length,
    );
  await clickButton();
  assert.deepEqual(await firefox.run(glowing), [1]);
  await clickButton();
  await clickButton();
  assert.deepEqual(await firefox.run(glowing), [0]);
  assert.deepEqual(firefox.errors, []);
});

test("the handles move the ends and show their frames", async () => {
  await seek(91);
  // YouTube's shortcuts would not work on another control that takes the focus.
  await firefox.run(() => movie_player.focus());
  const focused = () => firefox.run(() => document.activeElement.id);
  await clickButton();
  assert.equal(await focused(), "movie_player");
  await selects("1:11", "1:41", "30 s");
  await drag("start", -20);
  await selects("0:51", "1:41", "50 s");
  await isAt(51);
  // They are easier to hit than they look.
  const reach = await firefox.run(() => {
    const { left, y, height } = document
      .querySelector(".ytclip-start")
      .getBoundingClientRect();
    const hit = (x) => document.elementFromPoint(x, y + height / 2).className;
    return [hit(left - 15), hit(left - 17)];
  });
  assert.deepEqual(reach, ["ytclip-handle ytclip-start", ""]);
  // The bar starts at 0:11.
  await draws(40, 90, 40);
  await seek(61);
  await draws(40, 90, 50);
  await drag("end", 9);
  await selects("0:51", "1:50", "59 s");
  await isAt(110);
  // They stop at each other, and at the edge of the bar until it moves on.
  await drag("start", 100);
  await selects("1:49", "1:50", "1 s");
  await drag("start", -100);
  await selects("0:11", "1:50", "99 s");
  await drag("start", -10);
  await selects("0:01", "1:50", "109 s");
  await drag("end", 50);
  await selects("0:01", "2:01", "120 s max");
  assert.equal(await focused(), "movie_player");
});

test("handles pause a playing video, which then plays the change", async () => {
  await seek(51);
  await clickButton();
  await firefox.run(async () => {
    await video.play();
    video.dataset.events = "";
    for (const type of ["pause", "play"]) {
      video.addEventListener(type, () => (video.dataset.events += `${type} `));
    }
  });
  await drag("end", -10);
  await selects("0:31", "0:51", "20 s");
  await firefox.wait(() => video.dataset.events === "pause play ");
  // This is what leads to the new end.
  await firefox.wait(() => video.currentTime > 48 && video.currentTime < 50);
  await drag("start", 5);
  await selects("0:36", "0:51", "15 s");
  await firefox.wait(() => video.currentTime > 36 && video.currentTime < 38);
  // One that has paused at the end of the clip stays paused.
  await seek(50.7);
  await firefox.wait(() => video.paused);
  await drag("end", 5);
  await isAt(56);
  assert.equal(await firefox.run(() => video.paused), true);
  // The user can play on from there.
  await firefox.run(() => video.play());
  await firefox.wait(() => video.currentTime > 56.3);
});

test("times can be typed", async () => {
  await seek(91);
  await clickButton();
  // In fullscreen, the trimmer is in the player, which has its own shortcuts.
  await firefox.run(() => {
    document.body.onkeydown = ({ key }) => (document.body.dataset.key = key);
  });
  await type(0, "1:03.5");
  await firefox.press("Enter");
  await selects("1:03.5", "1:41", "37.5 s");
  await isAt(63.5);
  await type(1, "2:");
  await firefox.press("Enter");
  await selects("1:03.5", "1:41", "37.5 s");
  await type(1, "2:00");
  // Space plays and pauses instead of being typed.
  for (const paused of [false, true]) {
    await firefox.press(" ");
    assert.equal(await firefox.run(() => video.paused), paused);
  }
  const typed = await firefox.run(() => document.activeElement.value);
  assert.equal(typed, "2:00");
  await firefox.press("Escape");
  await selects("1:03.5", "1:41", "37.5 s");
  // The other end follows if it is too far away.
  await type(1, "3:20");
  await firefox.press("ArrowDown");
  await selects("2:42.5", "3:19", "36.5 s");
  // Steps add up exactly, so leaving the field changes nothing.
  for (let i = 0; i < 3; i++) await firefox.press("Shift", "ArrowUp");
  await selects("2:42.5", "3:19.3", "36.8 s");
  await seek(170);
  await firefox.press("Enter");
  await isAt(170);
  // Taking a handle or clicking a button ends typing.
  await type(0, "3:00");
  await drag("end", -3);
  await selects("3:00", "3:16", "16 s");
  await type(0, "3:05");
  await click("Clip");
  await marks("1");
  assert.deepEqual(ranges(), [[185000, 196000]]);
  assert.equal(await firefox.run(() => document.body.dataset.key), undefined);
});

test("shortcuts work while typing times", async () => {
  await seek(91);
  await clickButton();
  await selects("1:11", "1:41", "30 s");
  // The start that was typed counts, and so does where the video was.
  await seek(90.5);
  await type(0, "1:20");
  await firefox.press("e");
  await selects("1:20", "1:31", "11 s");
  await seek(83.5);
  await type(0, "1:0");
  await firefox.press("s");
  await selects("1:23", "1:31", "8 s");
  await type(1, "1:35");
  await firefox.press("Control", "e");
  await selects("1:23", "1:35", "8 s");
  // The video can be moved without losing what was typed.
  await type(0, "1:2");
  await seek(90);
  await firefox.press("Shift", "ArrowRight");
  await isAt(95);
  for (let i = 0; i < 2; i++) await firefox.press("Shift", "ArrowLeft");
  await isAt(85);
  // With Ctrl, the browser selects text.
  await firefox.press("Control", "Shift", "ArrowLeft");
  const selected = () => {
    const { selectionStart, selectionEnd } = document.activeElement;
    return selectionEnd - selectionStart;
  };
  assert.ok(await firefox.run(selected));
  await firefox.press("Control", "ArrowDown");
  await isAt(85);
  await selects("1:2", "1:35", "12 s");
  await firefox.press("Escape");
  // P plays what was typed as either end.
  for (const [index, text, ...times] of [
    [0, "1:27", "1:27", "1:35", "8 s"],
    [1, "1:33", "1:27", "1:33", "6 s"],
  ]) {
    await type(index, text);
    await firefox.press("p");
    await selects(...times);
    await firefox.wait(
      () => !video.paused && video.currentTime > 87 && video.currentTime < 89,
    );
    await firefox.run(() => video.pause());
  }
  await type(1, "1:39");
  // Holding Escape only ends typing.
  await firefox.run(() => {
    for (const repeat of [false, true]) {
      const init = { key: "Escape", repeat, bubbles: true };
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", init));
    }
  });
  await selects("1:27", "1:33", "6 s");
  await type(1, "1:35");
  await firefox.press("x");
  await selects();
  // The field no longer has the focus.
  await seek(105);
  await firefox.press("x");
  await selects("1:25", "1:55", "30 s");
});

test("X, S, E and Escape work from the keyboard", async () => {
  await seek(60.6);
  await firefox.press("s");
  await selects();
  await firefox.press("x");
  await selects("0:41", "1:11", "30 s");
  await firefox.press("s");
  await selects("1:00", "1:11", "11 s");
  await seek(71.2);
  await firefox.press("e");
  await selects("1:00", "1:12", "12 s");
  await seek(68.25);
  await firefox.press("Shift", "E");
  await selects("1:00", "1:08.25", "8.25 s");
  await seek(61.5);
  await firefox.press("Shift", "S");
  await selects("1:01.5", "1:08.25", "6.75 s");
  // Another X only closes the trimmer.
  await firefox.press("x");
  await selects();
  assert.deepEqual(ranges(), []);
  await isAt(61.5);
  assert.equal(await firefox.run(() => video.paused), true);
  await firefox.press("x");
  await selects("0:42", "1:12", "30 s");
  await firefox.press("Escape");
  await selects();
});

test("closing the trimmer leaves the video where it is", async () => {
  await seek(65.5);
  await clickButton();
  await drag("end", 5);
  await selects("0:46", "1:21", "35 s");
  await isAt(81);
  await click("Cancel");
  await isAt(81);
  assert.equal(await firefox.run(() => video.paused), true);
  await clickButton();
  await seek(0.2);
  await click("Cancel");
  await isAt(0.2);
  // The user can go elsewhere, inside the clip or outside.
  for (const place of [50, 70, 20]) {
    await clickButton();
    await drag("start", -5);
    await seek(place);
    await click("Cancel");
    await isAt(place);
  }
  // A playing preview keeps playing from its current position.
  await seek(65);
  await clickButton();
  await click("30 s");
  await firefox.wait(() => video.currentTime > 45 && video.currentTime < 47);
  const before = await firefox.run(() => video.currentTime);
  await clickButton();
  await selects();
  const after = await firefox.run(() => video.currentTime);
  assert.ok(after >= before && after < before + 1, `${before} -> ${after}`);
  assert.equal(await firefox.run(() => video.paused), false);
  // A preview that reached the end stays paused there.
  await firefox.run(() => video.pause());
  await seek(65);
  await clickButton();
  await click("30 s");
  await seek(74.8);
  await firefox.wait(() => video.paused);
  const end = await firefox.run(() => video.currentTime);
  await firefox.press("Escape");
  await selects();
  assert.equal(await firefox.run(() => video.paused), true);
  await isAt(end);
});

test("a click outside the video closes the trimmer", async () => {
  await seek(65);
  await clickButton();
  await selects("0:45", "1:15", "30 s");
  // The player and the trimmer itself do not count as outside.
  await firefox.click(await find("video"));
  await firefox.click(await find("#ytclip-times input"));
  await drag("end", 5);
  await selects("0:45", "1:20", "35 s");
  await firefox.click(await find("#search"));
  await selects();
  assert.equal(await firefox.run(() => document.activeElement.id), "search");
  await isAt(80);
});

test("letters can still be typed and used in browser shortcuts", async () => {
  for (const field of ["#search", "#comment"]) {
    await firefox.click(await find(field));
    await firefox.press("x");
  }
  assert.equal(await firefox.run(() => search.value), "x");
  assert.equal(await firefox.run(() => comment.textContent), "x");
  await firefox.run(() => comment.blur());
  await firefox.press("Alt", "x");
  await firefox.press("Control", "x");
  await selects();
});

test("the preview plays the clip once", async () => {
  await firefox.run(() => {
    video.addEventListener("ended", () => (video.dataset.ended = true));
  });
  await seek(200.1);
  await firefox.run(() => video.play());
  await clickButton();
  await selects("2:50", "3:20", "30 s");
  // Reaching the end of the video would make YouTube play the next one.
  await firefox.wait(() => video.paused);
  assert.equal(await firefox.run(() => video.dataset.ended), undefined);
  await click("30 s");
  await firefox.wait(() => video.currentTime > 170 && video.currentTime < 172);
  await seek(180);
  // With Shift, the key is YouTube's.
  await firefox.press("Shift", "P");
  assert.ok(await firefox.run(() => video.currentTime >= 180));
  await firefox.press("p");
  await firefox.wait(() => video.currentTime > 170 && video.currentTime < 172);
  await seek(174.5);
  await firefox.press("e");
  await selects("2:50", "2:55", "5 s");
  // Updates of the playback position are too rare to pause on time.
  await seek(174.7);
  await firefox.wait(() => video.paused);
  const end = await firefox.run(() => video.currentTime);
  assert.ok(end >= 175 && end < 175.1, `${end}`);
  // The user can play on from there, to look for another end.
  await firefox.run(() => video.play());
  await firefox.wait(() => video.currentTime > 175.5);
  await click("Cancel");
  await selects();
  assert.ok(await firefox.run(() => !video.paused && video.currentTime > 175));
  // A paused video stays where it is, even after the end of the clip.
  await firefox.run(() => video.pause());
  await seek(200.4);
  await firefox.press("x");
  await selects("2:50", "3:20", "30 s");
  await firefox.press("x");
  await selects();
  await isAt(200.4);
});

test("the trimmer is above the button while that is in view", async () => {
  await clickButton();
  /** Wait until it is this far from the button or the corner of the window. */
  const near = (place, right, bottom) =>
    firefox.wait(
      (place, right, bottom) => {
        const box = (selector) =>
          document.querySelector(selector).getBoundingClientRect();
        const trimmer = box("#ytclip-trimmer");
        const button = box("#ytclip-button");
        const { clientWidth, clientHeight } = document.documentElement;
        const [x, y] =
          place === "button"
            ? [button.right, button.top]
            : [clientWidth, clientHeight];
        const { left, top } = trimmer;
        const seen = document.elementFromPoint(left + 20, top + 9);
        return (
          seen?.closest("#ytclip-trimmer") &&
          Math.round(x - trimmer.right) === right &&
          Math.round(y - trimmer.bottom) === bottom
        );
      },
      place,
      right,
      bottom,
    );
  await near("button", 0, 20);
  await firefox.click(await find("#fullscreen"));
  await firefox.wait(() => document.fullscreenElement);
  await near("button", 0, 20);
  await firefox.run(() => document.exitFullscreen());
  await firefox.wait(() => !document.fullscreenElement);
  const scrollButtonTo = (top) =>
    firefox.run((top) => {
      const button = document.querySelector("#ytclip-button");
      scrollBy(0, button.getBoundingClientRect().top - top);
    }, top);
  await scrollButtonTo(200);
  await near("button", 0, 20);
  // The trimmer would not fit there with an error.
  await scrollButtonTo(180);
  await near("corner", 16, 20);
  await firefox.run(() => scrollTo(0, 2000));
  await near("corner", 16, 20);
  await firefox.run(() => scrollTo(0, 0));
  await near("button", 0, 20);
  // It is narrower where there is less space.
  const sides = () =>
    firefox.run(() => {
      const trimmer = document.querySelector("#ytclip-trimmer");
      const { left, width } = trimmer.getBoundingClientRect();
      return [Math.round(left), Math.round(width)];
    });
  await becomes(sides, [120, 480]);
  await firefox.run(() => (movie_player.style.width = "400px"));
  await becomes(sides, [16, 344]);
  await near("button", 0, 20);
});

test("the Tab key goes from the button to the trimmer", async () => {
  await clickButton();
  for (const fullscreen of [false, true]) {
    if (fullscreen) {
      await firefox.click(await find("#fullscreen"));
      await firefox.wait(() =>
        document.fullscreenElement?.querySelector("#ytclip-trimmer"),
      );
    }
    await firefox.run(() => document.querySelector("#ytclip-button").focus());
    await firefox.press("Tab");
    const inside = () => document.activeElement.closest("#ytclip-trimmer");
    assert.ok(await firefox.run(inside));
  }
});

test("clips being made are counted, and listed above the trimmer", async () => {
  // Only this element is visible then.
  await firefox.click(await find("#fullscreen"));
  await firefox.wait(() => document.fullscreenElement);
  for (const [time, start, end, count] of [
    [31, "0:11", "0:41", "1"],
    [41, "0:21", "0:51", "2"],
    [51, "0:31", "1:01", "3"],
  ]) {
    await seek(time);
    await firefox.press("x");
    await selects(start, end, "30 s");
    await click("Clip");
    await marks(count);
  }
  const first = "Example video0:11–0:41";
  const second = "Example video0:21–0:51";
  const third = "Example video0:31–1:01";
  await firefox.press("x");
  await lists(`${third} 42%`, `${second} 42%`, `${first} 42%`);
  await clickButton();
  complete("clip1");
  await marks("2");
  await clickButton();
  const buttons = "CopyDelete";
  await lists(`${third} 42%`, `${second} 42%`, first + buttons);
  await clickButton();
  const error = "The clip took too long";
  Object.assign(jobs[1], { state: "failed", error });
  await marks("1");
  const failure = await firefox.run(() => notified.at(-1));
  assert.deepEqual(failure, ["Clip failed", error]);
  complete("clip3");
  await marks("!");
  // The list is as the user left it. The reason stays until it was there.
  await lists();
  await clickButton();
  await marks("");
  await lists(second + error, third + buttons, first + buttons);
  await clickButton();
  await lists();
  await clickButton();
  await lists(third + buttons, first + buttons);
  await toggleList();
  await lists();
  await clickButton();
  await clickButton();
  await selects("0:31", "1:01", "30 s");
  await lists();
});

test("the list has the latest clips and what to do with them", async () => {
  const clip = { state: "completed", title: "Boats", views: 1 };
  jobs = ["a", "b"].map((id, index) => {
    const start_ms = index * 60000;
    const end_ms = start_ms + 10500;
    return { ...clip, id, start_ms, end_ms, share_url: `/c/${id}` };
  });
  // Another page is waiting for this one, so the number does not count it.
  const times = { start_ms: 0, end_ms: 9000 };
  const other = { ...clip, ...times, id: "c", share_url: "/c/c" };
  jobs.unshift({ ...other, state: "running", progress: 7 });
  jobs.push({ ...other, id: "d", state: "failed", error: "Too long" });
  await clickButton();
  const rows = ["Boats0:00–0:10.5CopyDelete", "Boats1:00–1:10.5CopyDelete"];
  await lists("Boats0:00–0:09 7%", ...rows);
  await marks("");
  // It disappears, like others that failed elsewhere.
  Object.assign(jobs[0], { state: "failed", error: "Too long" });
  await lists(...rows);
  assert.deepEqual(await firefox.run(() => notified), []);
  const arrow = () =>
    document.querySelector("#ytclip-list summary").getBoundingClientRect().top;
  const before = await firefox.run(arrow);
  await toggleList();
  await lists();
  assert.equal(await firefox.run(arrow), before);
  await toggleList();
  await lists(...rows);
  // It expands upwards, so the pointer is still there to collapse it.
  assert.equal(await firefox.run(arrow), before);
  // It stays in the window while the page scrolls.
  const top = () =>
    document.querySelector("#ytclip-trimmer").getBoundingClientRect().top;
  const free = await firefox.run(top);
  await firefox.run((free) => scrollTo(0, free + 40), free);
  await becomes(async () => (await firefox.run(top)) >= 0, true);
  await firefox.run(() => scrollTo(0, 0));
  await becomes(() => firefox.run(top), free);
  const link = await firefox.run(() => {
    const { href, title } = document.querySelector("#ytclip-list a");
    return { href, title };
  });
  assert.deepEqual(link, { href: `${origin}/c/a`, title: "Boats (1 view)" });
  // Screen readers tell the buttons apart.
  const descriptions = await firefox.run(() =>
    [...document.querySelectorAll(".ytclip-clip button")].map(
      ({ ariaDescription }) => ariaDescription,
    ),
  );
  const [boats, later] = ["Boats (0:00–0:10.5)", "Boats (1:00–1:10.5)"];
  assert.deepEqual(descriptions, [boats, boats, later, later]);
  const preview = await firefox.run(
    () => document.querySelector("#ytclip-preview").ariaLabel,
  );
  assert.equal(preview, "Preview, 30 s");
  await click("Copy");
  assert.deepEqual(await firefox.run(() => copied), [`${origin}/c/a`]);
  // YouTube's shortcuts would not work on a link or button with the focus.
  const focusable = () => {
    const press = () => new MouseEvent("mousedown", { cancelable: true });
    const nodes = "[id^=ytclip] :is(a, button, summary)";
    return [...document.querySelectorAll(nodes)]
      .filter((node) => node.dispatchEvent(press()))
      .map((node) => node.textContent);
  };
  assert.deepEqual(await firefox.run(focusable), []);

  // Deleting needs a confirmation.
  await click("Delete");
  assert.match(firefox.dialogs.at(-1), /Boats \(0:00–0:10.5\)/);
  assert.equal(jobs.length, 4);
  firefox.answer("");
  await click("Delete");
  await lists(rows[1]);
  assert.equal(jobs.length, 3);
  // It can also be gone already.
  jobs = [];
  await click("Delete");
  await lists("No clips yet");
  assert.equal(firefox.dialogs.at(-1), "The clip was deleted");
});

test("the list is loaded once, before the trimmer opens", async (t) => {
  const listed = () =>
    requests.filter(({ url }) => url === "/api/jobs").length;
  assert.equal(listed(), 0);
  const times = { start_ms: 0, end_ms: 9000 };
  const clip = { ...times, id: "a", title: "Boats", share_url: "/c/a" };
  jobs = [{ ...clip, state: "running", progress: 42 }];
  savedKey = "secret";
  t.after(() => (savedKey = ""));
  await open("/watch?v=abcdefghijk");
  const rows = () =>
    [...document.querySelectorAll(".ytclip-clip")].map(
      (row) => row.textContent,
    );
  await becomes(() => firefox.run(rows), ["Boats0:00–0:09"]);
  await selects();
  complete("a");
  await becomes(() => firefox.run(rows), ["Boats0:00–0:09CopyDelete"]);
  assert.deepEqual(await firefox.run(() => notified), []);
  // Nothing is being made anymore, so there is nothing to ask.
  requests = [];
  await clickButton();
  await lists("Boats0:00–0:09CopyDelete");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests.filter(({ method }) => method === "GET").length, 0);
});

test("older clips are loaded when asked for", async () => {
  jobs = Array.from({ length: 22 }, (_, index) => ({
    id: `clip${index}`,
    share_url: `/c/clip${index}`,
    state: "completed",
    title: `Clip ${index}`,
    views: 0,
    start_ms: 0,
    end_ms: 9000,
  }));
  const rows = jobs.map(({ title }) => `${title}0:00–0:09CopyDelete`);
  await clickButton();
  await lists(...rows.slice(0, 10));
  // Only the images of the clips in view are loaded.
  const image = (row) =>
    document.querySelector(`.ytclip-clip:nth-child(${row}) img[src]`);
  await firefox.wait(image, 1);
  assert.equal(await firefox.run(image, 10), null);
  const showMore = async () => {
    await firefox.run(() =>
      document.querySelector("#ytclip-more").scrollIntoView(),
    );
    await click("Show more");
  };
  // It can be tried again after a failure.
  down = true;
  await showMore();
  await lists(...rows.slice(0, 10), "Server error (HTTP 502)");
  down = false;
  await showMore();
  await lists(...rows.slice(0, 20));
  // Without the loaded ones, the list is not empty yet.
  await firefox.run(() =>
    document.querySelectorAll(".ytclip-clip").forEach((row) => row.remove()),
  );
  await lists();
  await showMore();
  await lists(...rows.slice(20));
  const more = () => document.querySelector("#ytclip-more").checkVisibility();
  assert.equal(await firefox.run(more), false);
});

test("the image of a clip is beside the clipper on hover", async () => {
  jobs = ["a", "missing"].map((id) => ({
    id,
    share_url: `/c/${id}`,
    state: "completed",
    title: "Boats",
    views: 0,
    start_ms: 0,
    end_ms: 9000,
  }));
  await clickButton();
  await firefox.wait(() => document.querySelector(".ytclip-clip img[src]"));
  const more = () => document.querySelector("#ytclip-more").checkVisibility();
  assert.equal(await firefox.run(more), false);
  const visible = () => {
    const trimmer = document.querySelector("#ytclip-trimmer");
    const { left, bottom } = trimmer.getBoundingClientRect();
    return [...document.querySelectorAll(".ytclip-clip img")]
      .filter((image) => image.checkVisibility())
      .map((image) => {
        const box = image.getBoundingClientRect();
        const gaps = [box.left, left - box.right, bottom - box.bottom];
        return [image.src.split(":")[0], ...gaps];
      });
  };
  assert.deepEqual(await firefox.run(visible), []);
  await firefox.hover(await find('.ytclip-clip a[href$="/a"]'));
  // It fills the space between the window and the clipper.
  await becomes(() => firefox.run(visible), [["blob", 8, 8, 0]]);
  await firefox.hover(await find('.ytclip-clip a[href$="/missing"]'));
  await becomes(() => firefox.run(visible), []);
});

test("a list that failed to load is requested again", async () => {
  down = true;
  const old = { id: "old", title: "Boats", share_url: "/c/old", views: 1 };
  jobs = [{ ...old, state: "completed", start_ms: 0, end_ms: 9000 }];
  await clickButton();
  await lists("Server error (HTTP 502)");
  await click("Clip");
  await marks("1");
  complete(jobs[0].id);
  await marks("✓");
  down = false;
  await clickButton();
  // The new one was already there.
  await becomes(
    () => firefox.run(() => document.querySelectorAll(".ytclip-clip").length),
    2,
  );
  const problem = await find("#ytclip-problem:empty");
  assert.ok(problem);
});

test("another video closes the trimmer but keeps the clips", async () => {
  await seek(31);
  await firefox.press("x");
  await click("Clip");
  await marks("1");
  // Another clip fails, which the user sees.
  const reason = "Too many clips";
  refusal = JSON.stringify({ error: reason });
  await firefox.press("x");
  await clipAndClose();
  await firefox.wait(() => notified.at(-1)?.[0] === "Clip failed");
  await firefox.press("x");
  await selects("0:11", "0:41", "30 s");
  const clip = "Example video0:11–0:41";
  await lists(`${clip} 42%`, clip + reason);
  // Leave a time half typed, which has no effect afterwards.
  await firefox.click(await find("#ytclip-times input"));
  await firefox.type("5");
  await firefox.run(() => {
    history.pushState(null, "", "/watch?v=lmnopqrstuv");
    video.load();
  });
  await selects();
  await firefox.click(await find("#search"));
  await marks("1");
  await clickButton();
  await lists(`${clip} 42%`);
  assert.deepEqual(firefox.errors, []);
  await firefox.run(() => {
    history.pushState(null, "", "/");
    document.dispatchEvent(new Event("yt-navigate-finish"));
  });
  await firefox.wait(() => document.querySelector("#ytclip-button").hidden);
  complete("clip1");
  await firefox.wait(() => notified.at(-1)[0] === "Clip ready");
});

test("a video is never clipped with the times of the one before", async () => {
  await seek(91);
  await clickButton();
  await selects("1:11", "1:41", "30 s");
  // The address changes first. The times of the new video are not known yet.
  await firefox.run(() => history.pushState(null, "", "/watch?v=lmnopqrstuv"));
  await selects();
  await clickButton();
  await selects("1:11", "1:41", "30 s");
  await firefox.run(
    () =>
      new Promise((resolve) => {
        video.addEventListener("loadedmetadata", resolve, { once: true });
        video.src = URL.createObjectURL(silence(20));
      }),
  );
  await click("Clip");
  await selects("0:00", "0:20", "20 s");
  assert.deepEqual(ranges(), []);
});

test("the preview leaves the next video alone", async () => {
  await seek(45);
  await clickButton();
  await selects("0:25", "0:55", "30 s");
  // It can start anywhere, which is not the end of the clip before.
  await firefox.run(async () => {
    await video.play();
    history.pushState(null, "", "/watch?v=lmnopqrstuv");
    video.src = URL.createObjectURL(silence(190));
    video.currentTime = 100;
    video.play();
    // The page has other work to do, so a frame is due before any event.
    const start = performance.now();
    while (performance.now() < start + 40);
  });
  await firefox.wait(() => video.currentTime > 100.2 && !video.paused);
  await selects();
});

test("ads and livestreams cannot be clipped", async () => {
  await seek(41);
  await clickButton();
  // An ad plays in the same element, with its own times.
  await firefox.run(() => {
    movie_player.classList.add("ad-showing");
    movie_player.onclick = () => (movie_player.dataset.clicked = true);
  });
  await seek(30);
  const disabled = () => document.querySelector("#ytclip-button").disabled;
  assert.equal(await firefox.run(disabled), true);
  await explains("Wait for the ad to end");
  for (const key of ["s", "e"]) await firefox.press(key);
  await click("Clip");
  await drag("end", -5);
  await selects("0:21", "0:51", "30 s");
  const clicked = () => movie_player.dataset.clicked;
  assert.equal(await firefox.run(clicked), undefined);
  await firefox.press("Escape");
  await selects();
  await isAt(30);

  await firefox.run(() => movie_player.classList.remove("ad-showing"));
  await seek(50);
  assert.equal(await firefox.run(disabled), false);
  await firefox.run(() =>
    Object.defineProperty(video, "duration", { value: Infinity }),
  );
  await seek(51);
  assert.equal(await firefox.run(disabled), true);
  await explains("Livestreams cannot be clipped");
  assert.deepEqual(ranges(), []);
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
  await firefox.wait(cornered);

  await open("/shorts/abcdefghijk");
  await firefox.wait(cornered);
  await clickButton();
  await selects("0:00", "0:30", "30 s");
  assert.equal(await firefox.run(cornered), true);
  // The trimmer is above it, also in fullscreen.
  const between = () => {
    const [trimmer, button] = ["#ytclip-trimmer", "#ytclip-button"].map((id) =>
      document.querySelector(id).getBoundingClientRect(),
    );
    return Math.round(button.top - trimmer.bottom);
  };
  await becomes(() => firefox.run(between), 20);
  await firefox.click(await find("#fullscreen"));
  await firefox.wait(() =>
    document.fullscreenElement?.querySelector("#ytclip-button"),
  );
  await clickButton();
  await becomes(() => firefox.run(between), 20);
  await click("Clip");
  await marks("1");
});

test("without a working key, the trimmer says how to get one", async () => {
  const reason = "Open an invite link to set up ytclip";
  const dialogs = firefox.dialogs.length;
  const use = (key) =>
    firefox.run((key) => {
      storage.credentials = { origin: location.origin, key };
    }, key);
  await use("");
  requests = [];
  await firefox.press("x");
  await refuses(reason);
  await lists();
  await click("Clip");
  await refuses(reason);
  assert.equal(requests.length, 0);
  await firefox.press("Escape");
  await use("wrong");
  await firefox.press("x");
  await refuses(reason);
  await lists();
  assert.equal(await firefox.run(() => storage.credentials.key), "");
  // Activating an invite in another tab is enough.
  await use("secret");
  await click("Clip");
  await marks("1");
  assert.equal(posted("/api/jobs")[0].key, "Bearer secret");
  assert.equal(firefox.dialogs.length, dialogs);
});

test("the menu copies a link for another device", async () => {
  await firefox.run(() => menu["Add a device"]());
  const link = `${origin}/invite#${inviteCode}`;
  assert.deepEqual(await firefox.run(() => copied), [link]);
  const [[title]] = await firefox.run(() => notified);
  assert.equal(title, "Device link copied");
  assert.equal(posted("/api/invites")[0].key, "Bearer secret");
});

test("the menu copies what the script finds on the page", async () => {
  await firefox.run(() => menu["Report a problem"]());
  const [text] = await firefox.run(() => copied);
  assert.match(text, /^ytclip 1\.2\.3\n/);
  assert.match(text, /^\.ytp-right-controls: 1$/m);
  assert.match(text, /^Buttons in: .*div\.ytp-right-controls$/m);
  assert.match(text, /^Video in: video < div#movie_player < body < html$/m);
});

test("a refused clip stays selected with the reason", async () => {
  const reason = "API key quota reached: 5 clips per minute";
  refusal = JSON.stringify({ error: reason });
  await seek(41);
  await firefox.press("x");
  await click("Clip");
  await refuses(reason);
  await selects("0:21", "0:51", "30 s");
  await marks("");
  await firefox.press("Escape");
  await firefox.press("x");
  await refuses("");
  await click("Clip");
  await refuses(reason);
  refusal = "";
  // Clicking twice asks for one clip.
  await firefox.run(() => {
    const button = document.querySelector("#ytclip-clip-button");
    button.click();
    button.click();
  });
  await marks("1");
  await selects();
  await refuses("");
  // Without the trimmer, the reason is where the clip would have been.
  refusal = JSON.stringify({ error: reason });
  await firefox.press("x");
  await clipAndClose();
  await firefox.wait(() => notified.at(-1)?.[0] === "Clip failed");
  await selects();
  assert.equal(ranges().length, 4);
  await firefox.press("x");
  const clip = "Example video0:21–0:51";
  await lists(`${clip} 42%`, clip + reason);
});

test("the invite page shows what to do next, and activates on a real click", async () => {
  const redeemed = () =>
    requests.filter(({ url }) => url === "/api/invites/redeem");
  const savedKey = () => firefox.run(() => storage.credentials.key);
  const activate = async () => firefox.click(await find("#activate"));
  // The visible section and the problem.
  const shows = (...expected) =>
    becomes(
      () =>
        firefox.run(() => [
          document.querySelector("section:not([hidden])")?.id,
          document.querySelector("#problem")?.textContent,
        ]),
      expected,
    );
  scriptInstalled = false;
  inviteRefusal = null;
  await firefox.open(`${origin}/invite#${inviteCode}`);
  await shows("install", "");
  await becomes(
    () => firefox.run(() =>
      [...document.querySelectorAll("#guide img")].map(
        (image) => image.complete && image.naturalWidth > 0,
      ),
    ),
    [true, true],
  );
  assert.equal(
    await firefox.run(() => document.querySelector("#guide").getClientRects().length),
    1,
  );
  // Coming back after installing the script is enough.
  scriptInstalled = true;
  await firefox.run(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await shows("ready", "");
  assert.equal(
    await firefox.run(() => document.querySelector("#guide").getClientRects().length),
    1,
  );
  await firefox.run(() => document.querySelector("#activate").click());
  assert.equal(redeemed().length, 0);
  // Declining replacement keeps the invite and the previous credentials.
  await firefox.run(() => {
    storage.credentials = { origin: location.origin, key: "previous" };
  });
  await activate();
  assert.equal(redeemed().length, 0);
  await shows("ready", "");
  firefox.answer("");
  inviteRefusal = { status: 503, error: "The server is busy" };
  await activate();
  await shows("ready", "The server is busy. Try again.");
  assert.equal(await savedKey(), "previous");
  assert.equal(await firefox.run(() => location.hash), `#${inviteCode}`);
  inviteRefusal = null;
  await activate();
  await shows("done", "");
  assert.equal(
    await firefox.run(() => document.querySelector("#guide").getClientRects().length),
    1,
  );
  const key = await savedKey();
  assert.match(key, /^[a-f0-9]{64}$/);
  // Trying again sends the same key.
  const request = {
    method: "POST",
    url: "/api/invites/redeem",
    key: undefined,
    body: { code: inviteCode, key },
  };
  assert.deepEqual(redeemed(), [request, request]);
  assert.equal(await firefox.run(() => storage.credentials.origin), origin);
  assert.equal(await firefox.run(() => location.hash), "");
  const html = await firefox.run(() => document.documentElement.outerHTML);
  assert.equal(html.includes(key), false);
  // Another link in the same tab, which cannot work.
  inviteRefusal = { status: 410, error: "This invite has expired" };
  await firefox.run(() => (location.hash = "b".repeat(64)));
  await shows("ready", "");
  await activate();
  await shows(null, "This invite has expired. Ask for a new link.");
  assert.equal(
    await firefox.run(() => document.querySelector("#guide").getClientRects().length),
    0,
  );
  await firefox.run(() => (location.hash = "incomplete"));
  await shows(
    null,
    "This link is incomplete. Open the whole link you received.",
  );
  assert.deepEqual(firefox.errors, []);
});
