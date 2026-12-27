import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const source = ["core.js", "styles.js", "app.js"]
  .map((p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8"))
  .join("\n");
const BASE = "https://ytclip.i2n.duckdns.org";
const flush = () => new Promise((resolve) => setImmediate(resolve));

function reply(request, body, status = 200) {
  request.onload({ status, responseText: JSON.stringify(body) });
}

function savedJob(id, state = "running") {
  return {
    base: BASE,
    id,
    title: id,
    range: "00:01–00:02",
    state,
    phase: state,
    download_url: `/api/jobs/${id}/clip`,
  };
}

function setup(saved = {}, respond) {
  const storage = new Map(Object.entries(saved));
  const requests = [];
  const copied = [];
  const timers = new Map();
  const listeners = {};
  const menu = {};
  const video = { currentTime: 42.8 };
  const shortsVideo = { currentTime: 7 };
  let nextTimer = 0;
  let nextJob = 0;
  let host;

  // Model the small DOM surface used by the userscript, with Trusted Types enforced.
  function createElement(tag) {
    return {
      tag,
      children: [],
      listeners: {},
      style: {},
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      textContent: "",
      set innerHTML(_value) {
        throw new TypeError("Trusted Types: HTML injection blocked");
      },
      append(...children) {
        this.insert(children, this.children.length);
        if (tag === "select" && children.length) this.value = children[0].value;
      },
      prepend(...children) {
        this.insert(children, 0);
      },
      insert(children, index) {
        this.children.splice(index, 0, ...children);
        for (const child of children) {
          if (typeof child !== "string") child.parent = this;
        }
      },
      remove() {
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
      },
      attachShadow() {
        this.shadow = createElement("shadow");
        return this.shadow;
      },
      removeAttribute(name) {
        delete this[name];
      },
      setAttribute(name, value) {
        this[name] = value;
      },
      addEventListener(name, listener) {
        this.listeners[name] = listener;
      },
      descendants() {
        return this.children
          .filter((child) => typeof child !== "string")
          .flatMap((child) => [child, ...child.descendants()]);
      },
      showModal() {
        throw Error("The panel must not block the page");
      },
    };
  }

  const document = {
    title: "(2) Example video - YouTube",
    fullscreenElement: null,
    createElement,
    body: {
      append(node) {
        host = node;
      },
    },
    querySelector: (selector) =>
      selector === "#shorts-player video" ? shortsVideo : video,
    addEventListener: (name, listener) => (listeners[name] = listener),
  };
  const location = { href: "https://www.youtube.com/watch?v=abcdefghijk" };
  const context = {
    URL,
    document,
    location,
    GM_setClipboard: (value) => copied.push(value),
    GM_registerMenuCommand: (name, listener) => (menu[name] = listener),
    GM_getValue: (key, fallback) =>
      storage.has(key) ? storage.get(key) : fallback,
    GM_setValue: (key, value) => storage.set(key, value),
    GM_xmlhttpRequest: (request) => {
      requests.push(request);
      if (respond) return respond(request);
      if (request.method === "POST") {
        return reply(request, { id: `job${++nextJob}` }, 202);
      }
      reply(request, {
        state: "completed",
        phase: "completed",
        progress: 100,
        download_url: `${new URL(request.url).pathname}/clip`,
      });
    },
    setTimeout: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  vm.runInNewContext(source, context);

  const find = (match) => host.shadow.descendants().find(match);
  const byText = (text) => find((node) => node.textContent === text);
  return {
    root: find((node) => node.className === "root"),
    document,
    location,
    video,
    storage,
    requests,
    copied,
    timers,
    listeners,
    find,
    byText,
    form: find((node) => node.tag === "form"),
    pill: find((node) => node.className?.startsWith("pill")),
    status: find((node) => node.role === "status"),
    field: (name) => find((node) => node.name === name),
    links: () => host.shadow.descendants().filter((node) => node.tag === "a"),
    jobs: () => storage.get("jobs") ?? [],
    open: () => menu["Clip this video"](),
    submit() {
      return this.form.onsubmit({ preventDefault() {} });
    },
    navigate(href) {
      location.href = href;
      listeners["yt-navigate-finish"]();
    },
    async tick() {
      const [id, timer] = [...timers][0];
      timers.delete(id);
      timer.callback();
      await flush();
      return timer.delay;
    },
  };
}

test("pill opens a non-modal form at the playback position", () => {
  const s = setup();
  assert.equal(s.root.hidden, false);
  assert.equal(s.form.hidden, true);
  s.pill.onclick();
  assert.equal(s.form.hidden, false);
  assert.equal(s.pill.hidden, true);
  assert.equal(s.field("start").value, "00:42");
  assert.equal(s.requests.length, 0);
});

test("set buttons capture times that survive collapsing", () => {
  const s = setup();
  s.open();
  s.video.currentTime = 25.9;
  s.byText("Set start").onclick();
  s.video.currentTime = 3723.9;
  s.byText("Set end").onclick();
  s.byText("–").onclick();
  assert.equal(s.form.hidden, true);
  s.open();
  assert.equal(s.field("start").value, "00:25");
  assert.equal(s.field("end").value, "01:02:03");
});

test("blur normalizes valid times and reports invalid ones", () => {
  const s = setup();
  s.open();
  const start = s.field("start");
  start.value = "00:00:25";
  start.onblur();
  assert.equal(start.value, "00:25");
  start.value = "25";
  start.onblur();
  assert.match(s.find((node) => node.role === "alert").textContent, /MM:SS/);
});

test("completed clip can be opened and shared; key is sent only on creation", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  await flush();
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[0].headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(s.requests[0].data).start_ms, 42000);
  assert.equal(s.requests[1].headers.Authorization, undefined);
  assert.equal(s.jobs()[0].title, "Example video");
  assert.equal(s.jobs()[0].range, "00:42–00:50");
  const [link] = s.links();
  assert.equal(link.hidden, false);
  assert.equal(link.href, `${BASE}/api/jobs/job1/clip`);
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  s.byText("Copy link").onclick();
  assert.equal(s.copied[0], link.href);
  assert.equal(s.timers.size, 0);
  s.byText("–").onclick();
  assert.equal(s.pill.textContent, "Clip ready");
});

test("invalid input and missing keys send no request", async () => {
  for (const [key, end, message] of [
    ["secret", "00:01", /End/],
    ["secret", "50", /MM:SS/],
    ["", "00:50", /API key/],
  ]) {
    const s = setup({ key });
    s.open();
    s.field("end").value = end;
    await s.submit();
    assert.equal(s.requests.length, 0);
    assert.match(s.status.textContent, message);
    assert.equal(s.find((node) => node.type === "submit").disabled, false);
  }
});

test("several clips are tracked and progress updates keep existing rows", async () => {
  let created = 0;
  let progress = 10;
  const s = setup({ key: "secret" }, (request) => {
    if (request.method === "POST") {
      return reply(request, { id: `job${++created}` }, 202);
    }
    reply(request, { state: "running", phase: "downloading", progress });
  });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  await s.submit();
  await flush();
  assert.deepEqual(
    Array.from(s.jobs(), (job) => job.id),
    ["job2", "job1"],
  );
  assert.equal(s.timers.size, 1);
  const before = s.links();
  progress = 42;
  await s.tick();
  assert.equal(s.pill.textContent, "Clipping 42%");
  assert.ok(s.byText("downloading 42%"));
  assert.deepEqual(
    s.links().map((link, index) => link === before[index]),
    [true, true],
  );
});

test("pending jobs resume on load while finished jobs need no request", async () => {
  const s = setup({
    jobs: [savedJob("pending"), savedJob("done", "completed")],
  });
  await flush();
  assert.deepEqual(
    s.requests.map((request) => request.url),
    [`${BASE}/api/jobs/pending`],
  );
  assert.equal(s.pill.textContent, "Clip ready");
  assert.equal(s.timers.size, 0);
});

test("navigation clears times but keeps tracking the clip", async () => {
  const s = setup({ jobs: [savedJob("pending")] }, (request) =>
    reply(request, { state: "running", phase: "extracting" }),
  );
  await flush();
  s.open();
  s.field("end").value = "00:50";
  // YouTube repeats this event for the current video.
  s.navigate(s.location.href);
  assert.equal(s.field("end").value, "00:50");
  s.navigate("https://www.youtube.com/");
  assert.equal(s.form.hidden, true);
  assert.equal(s.field("end").value, "");
  assert.equal(s.root.hidden, false);
  await flush();
  assert.equal(s.timers.size, 1);
});

test("times are not submitted for a different video", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("end").value = "00:50";
  s.location.href = "https://www.youtube.com/watch?v=lmnopqrstuv";
  await s.submit();
  assert.equal(s.requests.length, 0);
  assert.equal(s.field("end").value, "");
});

test("a job accepted after navigation is saved", async () => {
  let pending;
  const s = setup({ key: "secret" }, (request) => {
    pending = request;
  });
  s.open();
  s.field("end").value = "00:50";
  const submitting = s.submit();
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  reply(pending, { id: "accepted" }, 202);
  await submitting;
  assert.equal(s.jobs()[0].id, "accepted");
  assert.equal(s.jobs()[0].title, "Example video");
});

test("missing jobs are forgotten and other client errors are terminal", async () => {
  const s = setup(
    { jobs: [savedJob("missing"), savedJob("rejected")] },
    (request) =>
      reply(request, { error: "nope" }, request.url.endsWith("missing") ? 404 : 400),
  );
  await flush();
  assert.deepEqual(
    Array.from(s.jobs(), (job) => [job.id, job.state]),
    [["rejected", "failed"]],
  );
  assert.equal(s.timers.size, 0);
});

test("temporary failures back off and recover", async () => {
  let failing = true;
  const s = setup({ jobs: [savedJob("pending")] }, (request) => {
    if (failing) return request.onerror();
    reply(request, { state: "running", phase: "downloading" });
  });
  await flush();
  const delays = [];
  for (let i = 0; i < 5; i++) delays.push(await s.tick());
  assert.deepEqual(delays, [2000, 4000, 8000, 15000, 15000]);
  failing = false;
  await s.tick();
  assert.equal(await s.tick(), 1000);
});

test("control hides in fullscreen and away from videos", () => {
  const s = setup();
  s.document.fullscreenElement = {};
  s.listeners.fullscreenchange();
  assert.equal(s.root.hidden, true);
  s.document.fullscreenElement = null;
  s.listeners.fullscreenchange();
  assert.equal(s.root.hidden, false);
  s.navigate("https://www.youtube.com/");
  assert.equal(s.root.hidden, true);
  s.navigate("https://www.youtube.com/shorts/abcdefghijk");
  assert.equal(s.root.hidden, false);
});

test("keys stay inside the panel and Escape collapses it", () => {
  const s = setup();
  s.open();
  let stopped = 0;
  const event = (key) => ({ key, stopPropagation: () => stopped++ });
  s.root.listeners.keydown(event("k"));
  assert.equal(s.form.hidden, false);
  s.root.listeners.keydown(event("Escape"));
  assert.equal(s.form.hidden, true);
  assert.equal(stopped, 2);
});

test("a clip finished by another tab updates this tab", async () => {
  const s = setup({ jobs: [savedJob("shared")] }, (request) =>
    reply(request, { state: "running", phase: "downloading", progress: 42 }),
  );
  await flush();
  assert.equal(s.pill.textContent, "Clipping 42%");
  s.storage.set("jobs", [savedJob("shared", "completed")]);
  await s.tick();
  assert.equal(s.pill.textContent, "Clip ready");
  assert.equal(s.links()[0].hidden, false);
  assert.equal(s.timers.size, 0);
});

test("times entered after submitting survive reopening", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  await flush();
  s.open();
  assert.equal(s.field("end").value, "00:50");
  s.field("end").value = "01:10";
  s.field("end").oninput();
  s.byText("–").onclick();
  s.open();
  assert.equal(s.field("end").value, "01:10");
});

test("Shorts capture time from the Shorts player", () => {
  const s = setup();
  s.navigate("https://www.youtube.com/shorts/abcdefghijk");
  s.open();
  assert.equal(s.field("start").value, "00:07");
});

test("unreachable pending jobs eventually expire", async () => {
  const s = setup({ key: "secret" }, (request) => {
    if (request.method === "POST") return reply(request, { id: "job" }, 202);
    reply(request, { state: "queued", phase: "queued", expires_at: null });
  });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  await flush();
  const lifetime = Date.parse(s.jobs()[0].expires_at) - Date.now();
  assert.ok(lifetime > 0 && lifetime <= 24 * 60 * 60 * 1000);
});

test("a submission rejected after navigation is reported", async () => {
  let pending;
  const s = setup({ key: "secret" }, (request) => {
    pending = request;
  });
  s.open();
  s.field("end").value = "00:50";
  const submitting = s.submit();
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  reply(pending, { error: "API key quota exceeded" }, 429);
  await submitting;
  assert.equal(s.pill.textContent, "Clip failed");
  s.open();
  assert.match(s.status.textContent, /quota exceeded/);
});
