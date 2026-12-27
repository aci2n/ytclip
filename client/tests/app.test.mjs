import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const bundle = new URL("../dist/ytclip.user.js", import.meta.url);
const source = readFileSync(bundle, "utf8");
const BASE = "https://ytclip.i2n.duckdns.org";
// A key press. Tests can check whether the script handled it.
const press = (key, details = {}) => ({
  key,
  handled: false,
  target: { matches: () => false },
  preventDefault() {
    this.handled = true;
  },
  stopPropagation() {},
  ...details,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

function reply(request, body, status = 200) {
  request.onload({ status, responseText: JSON.stringify(body) });
}

function job(id, state = "running", details = {}) {
  return {
    id,
    state,
    phase: state,
    title: id,
    url: "https://www.youtube.com/watch?v=abcdefghijk",
    start_ms: 42000,
    end_ms: 50000,
    share_url: state === "completed" ? `/c/${id}` : null,
    views: state === "completed" ? 3 : null,
    ...details,
  };
}

// `server` is the job list the fake server returns; tests may change it.
function setup(saved = {}, server = [], respond) {
  const storage = new Map(Object.entries(saved));
  // What the user enters in the native dialogs; null cancels.
  const answers = { key: "other", server: "https://clips.example" };
  const requests = [];
  const lookups = [];
  const copied = [];
  const timers = new Map();
  const listeners = {};
  const menu = {};
  const video = {
    currentTime: 42.8,
    duration: 4000,
    paused: true,
    listeners: new Set(),
    addEventListener: (_name, listener) => video.listeners.add(listener),
    removeEventListener: (_name, listener) => video.listeners.delete(listener),
    play: async () => (video.paused = false),
    pause: () => (video.paused = true),
    playTo(time) {
      video.currentTime = time;
      for (const listener of video.listeners) listener();
    },
  };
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
      insertBefore(child, next) {
        const index = next ? this.children.indexOf(next) : this.children.length;
        this.insert([child], index);
      },
      insert(children, index) {
        this.children.splice(index, 0, ...children);
        for (const child of children) {
          if (typeof child !== "string") child.parent = this;
        }
      },
      remove() {
        if (!this.parent) return;
        this.parent.children.splice(this.parent.children.indexOf(this), 1);
      },
      attachShadow() {
        this.shadow = createElement("shadow");
        return this.shadow;
      },
      removeAttribute(name) {
        delete this[name];
      },
      focus() {
        document.activeElement = this;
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
    };
  }

  const document = {
    title: "(2) Example video - YouTube",
    fullscreenElement: null,
    createElement,
    createElementNS: (_namespace, tag) => createElement(tag),
    body: {
      append(node) {
        host = node;
      },
    },
    ad: false,
    querySelector(selector) {
      if (selector === "#movie_player.ad-showing") return this.ad ? {} : null;
      if (selector === "#shorts-player.ad-showing") return null;
      if (selector.includes("controls")) return null;
      return selector === "#shorts-player video" ? shortsVideo : video;
    },
    addEventListener: (name, listener) => (listeners[name] = listener),
  };
  const location = { href: "https://www.youtube.com/watch?v=abcdefghijk" };
  const context = {
    URL,
    document,
    location,
    prompt: (message) =>
      message.startsWith("API") ? answers.key : answers.server,
    confirm: () => true,
    GM_setClipboard: (value) => copied.push(value),
    GM_registerMenuCommand: (name, listener) => (menu[name] = listener),
    GM_getValue: (key, fallback) =>
      storage.has(key) ? storage.get(key) : fallback,
    GM_setValue: (key, value) => storage.set(key, value),
    GM_xmlhttpRequest: (request) => {
      requests.push(request);
      if (request.url.endsWith("/api/lookups")) {
        lookups.push(requests.pop());
        return request.onerror();
      }
      if (respond) return respond(request);
      if (request.method === "POST") {
        const id = `job${++nextJob}`;
        const { title } = JSON.parse(request.data);
        server.unshift(job(id, "completed", { title }));
        return reply(request, { id }, 202);
      }
      if (request.method === "DELETE") {
        const id = request.url.split("/").at(-1);
        server.splice(
          server.findIndex((job) => job.id === id),
          1,
        );
        return reply(request, { id });
      }
      reply(request, { jobs: server });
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
  const byLabel = (label) => find((node) => node["aria-label"] === label);
  return {
    root: find((node) => node.className === "root"),
    document,
    location,
    video,
    storage,
    answers,
    requests,
    lookups,
    copied,
    timers,
    listeners,
    find,
    byText,
    byLabel,
    form: find((node) => node.tag === "form"),
    pill: find((node) => node.className?.startsWith("pill")),
    status: find((node) => node.className === "status"),
    preview: find((node) => node.title?.startsWith("Play the selected")),
    field: (name) => find((node) => node.name === name),
    links: (text) =>
      host.shadow
        .descendants()
        .filter((node) => node.tag === "a" && node.textContent === text),
    titles: () =>
      host.shadow
        .descendants()
        .filter((node) => node.className === "title")
        .map((node) => node.textContent),
    pending: () => Array.from(storage.get("pending") ?? []),
    open: () => menu["Clip this video"](),
    setKey: () => menu["Set API key"](),
    setServer: () => menu["Set clip server"](),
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
  s.byLabel("Now: set start").onclick();
  s.video.currentTime = 3723.9;
  s.byLabel("Now: set end").onclick();
  s.byText("–").onclick();
  assert.equal(s.form.hidden, true);
  s.open();
  assert.equal(s.field("start").value, "00:25");
  assert.equal(s.field("end").value, "01:02:04");
});

test("blur normalizes valid times and reports invalid ones", () => {
  const s = setup();
  s.open();
  const start = s.field("start");
  start.value = "1:25";
  start.onblur();
  assert.equal(start.value, "01:25");
  start.value = "25";
  start.onblur();
  assert.match(s.find((node) => node.role === "alert").textContent, /M:SS/);
});

test("completed clip can be opened, shared and traced to its video", async () => {
  const s = setup({ key: "secret" });
  s.open();
  await flush();
  s.field("end").value = "00:50";
  await s.submit();
  await flush();
  const creation = s.requests.find((request) => request.method === "POST");
  assert.equal(creation.headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(creation.data).start_ms, 42000);
  assert.equal(JSON.parse(creation.data).title, "Example video");
  assert.equal(s.requests.at(-1).url, `${BASE}/api/jobs?limit=20`);
  assert.equal(s.requests.at(-1).headers.Authorization, "Bearer secret");
  const [link] = s.links("Open");
  assert.equal(link.hidden, false);
  assert.equal(link.href, `${BASE}/c/job1`);
  assert.equal(link.rel, "noopener noreferrer");
  const [source] = s.links("Example video");
  assert.equal(
    source.href,
    "https://www.youtube.com/watch?v=abcdefghijk&t=42s",
  );
  assert.ok(s.byText("00:42–00:50"));
  assert.deepEqual(s.copied, [link.href]);
  s.byText("Copy link").onclick();
  assert.deepEqual(s.copied, [link.href, link.href]);
  assert.equal(s.timers.size, 0);
  // The panel closed when the clip was accepted.
  assert.equal(s.pill.hidden, false);
  assert.equal(s.pill.textContent, "Link copied");
});

test("the newest of several finished clips stays copied", async () => {
  const server = [];
  const s = setup({ key: "secret" }, server, (request) => {
    if (request.method !== "POST") return reply(request, { jobs: server });
    const id = `job${server.length}`;
    server.unshift(job(id));
    reply(request, { id }, 202);
  });
  for (const length of ["15s", "30s"]) {
    s.open();
    await s.byText(length).onclick();
    await flush();
  }
  assert.deepEqual(s.copied, []);
  server[0] = job("job1", "completed");
  server[1] = job("job0", "completed");
  s.open();
  await flush();
  assert.equal(s.copied.at(-1), `${BASE}/c/job1`);
  assert.match(s.status.textContent, /link copied/);
  assert.equal(s.pending().length, 0);
  // Later lists do not copy again.
  const copies = s.copied.length;
  s.byText("–").onclick();
  s.open();
  await flush();
  assert.equal(s.copied.length, copies);
  assert.equal(s.status.textContent, "");
});

test("the pill shows the latest of a failure and a copied link", async () => {
  for (const [first, second, text] of [
    ["failed", "completed", "Link copied"],
    ["completed", "failed", "Clip failed"],
  ]) {
    const server = [];
    const s = setup({ key: "secret" }, server, (request) => {
      if (request.method !== "POST") return reply(request, { jobs: server });
      const id = `job${server.length}`;
      server.unshift(job(id));
      reply(request, { id }, 202);
    });
    for (const length of ["15s", "30s"]) {
      s.open();
      await s.byText(length).onclick();
      await flush();
    }
    server[1] = job("job0", first);
    await s.tick();
    server[0] = job("job1", second);
    await s.tick();
    assert.equal(s.pill.textContent, text);
  }
});

test("a link is copied even if another tab saw the clip finish first", async () => {
  let created = 0;
  const server = [];
  const s = setup({ key: "secret" }, server, (request) => {
    if (request.method !== "POST") return reply(request, { jobs: server });
    const id = `job${created++}`;
    server.unshift(job(id));
    reply(request, { id }, 202);
  });
  s.open();
  await s.byText("15s").onclick();
  await flush();
  server[0] = job("job0", "completed");
  s.storage.set("pending", []);
  await s.byText("30s").onclick();
  await flush();
  assert.deepEqual(s.copied, [`${BASE}/c/job0`]);
  assert.deepEqual(s.pending(), ["job1"]);
});

test("invalid input and missing keys send no request", async () => {
  for (const [key, end, message] of [
    ["secret", "00:01", /End/],
    ["secret", "50", /M:SS/],
    ["secret", "2:00:00", /end of the video/],
    ["", "00:50", /API key/],
  ]) {
    const s = setup({ key });
    s.open();
    s.field("end").value = end;
    await s.submit();
    assert.ok(s.requests.every((request) => request.method === "GET"));
    assert.match(s.status.textContent, message);
    assert.equal(s.find((node) => node.type === "submit").disabled, false);
  }
});

test("times are not submitted for a different video", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("end").value = "00:50";
  s.location.href = "https://www.youtube.com/watch?v=lmnopqrstuv";
  await s.submit();
  assert.ok(s.requests.every((request) => request.method === "GET"));
  assert.equal(s.field("end").value, "");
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
  const event = (key) => press(key, { stopPropagation: () => stopped++ });
  s.root.listeners.keydown(event("k"));
  assert.equal(s.form.hidden, false);
  s.root.listeners.keydown(event("Escape"));
  assert.equal(s.form.hidden, true);
  assert.equal(stopped, 2);
});

test("letters control the panel but leave browser shortcuts alone", async () => {
  const s = setup();
  s.open();
  s.video.currentTime = 50;
  const save = press("s", { ctrlKey: true });
  s.root.listeners.keydown(save);
  assert.equal(save.handled, false);
  assert.equal(s.field("start").value, "00:42");
  s.root.listeners.keydown(press("s"));
  s.video.currentTime = 60;
  s.root.listeners.keydown(press("E"));
  assert.equal(s.field("start").value, "00:50");
  assert.equal(s.field("end").value, "01:00");
  s.root.listeners.keydown(press("p"));
  await flush();
  assert.equal(s.video.currentTime, 50);
  assert.equal(s.video.paused, false);
});

test("holding a shortcut runs it once", async () => {
  const s = setup();
  const repeated = press("c", { altKey: true, repeat: true });
  s.listeners.keydown(repeated);
  assert.equal(repeated.handled, true);
  assert.equal(s.form.hidden, true);
  s.open();
  s.video.currentTime = 50;
  s.root.listeners.keydown(press("s", { repeat: true }));
  assert.equal(s.field("start").value, "00:42");
});

test("Alt+C toggles the panel on videos, except while typing", () => {
  const s = setup();
  const altC = (details) => {
    const event = press("c", { altKey: true, ...details });
    s.listeners.keydown(event);
    return event.handled;
  };
  assert.equal(altC({ altKey: false }), false);
  assert.equal(altC({ target: { matches: () => true } }), false);
  const comment = { isContentEditable: true, matches: () => false };
  assert.equal(altC({ target: comment }), false);
  assert.equal(s.form.hidden, true);
  assert.equal(altC(), true);
  assert.equal(s.form.hidden, false);
  assert.equal(s.document.activeElement, s.field("start"));
  assert.equal(altC({ key: "ç" }), true);
  assert.equal(s.form.hidden, true);
  s.document.fullscreenElement = {};
  assert.equal(altC(), false);
  s.document.fullscreenElement = null;
  s.navigate("https://www.youtube.com/");
  assert.equal(altC(), false);
});

test("arrow keys move a time and the video", () => {
  const s = setup({ key: "secret" });
  s.open();
  s.video.paused = false;
  const start = s.field("start");
  start.onkeydown(press("ArrowUp"));
  assert.equal(start.value, "00:43");
  assert.equal(s.video.currentTime, 43);
  assert.equal(s.video.paused, false);
  assert.equal(s.lookups.length, 1);
  start.onkeydown(press("ArrowDown", { shiftKey: true }));
  assert.equal(start.value, "00:42.9");
  const left = press("ArrowLeft");
  start.onkeydown(left);
  assert.equal(left.handled, false);
  assert.equal(start.value, "00:42.9");

  // A paused video stays paused.
  s.video.paused = true;
  start.onkeydown(press("ArrowUp", { shiftKey: true }));
  start.onkeydown(press("ArrowDown", { shiftKey: true }));
  assert.equal(s.video.paused, true);

  // An empty field starts at the playback position.
  const end = s.field("end");
  end.onkeydown(press("ArrowUp"));
  assert.equal(end.value, "00:43");
  end.value = "x";
  end.onkeydown(press("ArrowUp"));
  assert.equal(end.value, "x");
  assert.match(s.find((node) => node.role === "alert").textContent, /M:SS/);

  // An ad must not be moved.
  s.document.ad = true;
  s.video.currentTime = 3;
  start.onkeydown(press("ArrowUp"));
  assert.equal(start.value, "00:43.9");
  assert.equal(s.video.currentTime, 3);
});

test("nudging takes over from a preview", async () => {
  const s = setup();
  s.open();
  s.field("end").value = "0:50";
  await s.preview.onclick();
  s.field("end").onkeydown(press("ArrowUp"));
  assert.equal(s.video.listeners.size, 0);
  assert.equal(s.video.currentTime, 51);

  // Pausing a preview that is still loading is not an error.
  s.video.play = async () => {
    throw Object.assign(Error("Aborted by the browser"), { name: "AbortError" });
  };
  await s.preview.onclick();
  assert.equal(s.find((node) => node.role === "alert").textContent, "");
});

test("Shorts capture time from the Shorts player", () => {
  const s = setup();
  s.navigate("https://www.youtube.com/shorts/abcdefghijk");
  s.open();
  assert.equal(s.field("start").value, "00:07");
});

test("history follows server order and progress keeps existing rows", async () => {
  const server = [job("b", "running", { progress: 10 }), job("a", "queued")];
  const s = setup({ key: "secret" }, server);
  s.open();
  await flush();
  assert.deepEqual(s.titles(), ["b", "a"]);
  const before = s.links("Open");
  server[0].progress = 42;
  server.unshift(job("c", "completed"));
  server.push(job("old", "failed", { title: null, error: "Broken" }));
  await s.tick();
  assert.deepEqual(s.titles(), ["c", "b", "a", "Untitled video"]);
  assert.ok(s.links("Open")[1] === before[0]);
  assert.ok(s.byText("running 42%"));
  assert.ok(s.byText("Broken"));
  assert.equal(s.pill.textContent, "Clipping 42%");
  assert.equal(s.timers.size, 1);
});

test("recent clips stay collapsed unless there is one to follow", async () => {
  const server = [job("a", "completed")];
  const s = setup({ key: "secret" }, server);
  const history = s.find((node) => node.tag === "details");
  assert.equal(history.hidden, true);
  s.open();
  await flush();
  assert.equal(history.hidden, false);
  assert.equal(history.open, false);
  await s.byText("30s").onclick();
  s.open();
  assert.equal(history.open, true);
  await flush();
  s.byText("–").onclick();
  s.open();
  assert.equal(history.open, false);
  s.root.listeners.keydown(press("r"));
  assert.equal(history.open, true);
  s.root.listeners.keydown(press("r"));
  assert.equal(history.open, false);
});

test("a full page of clips can be extended", async () => {
  const server = Array.from({ length: 20 }, (_, i) => job(`${i}`, "completed"));
  const s = setup({ key: "secret" }, server);
  s.open();
  await flush();
  const more = s.byText("Show more");
  assert.equal(more.hidden, false);
  more.onclick();
  await flush();
  assert.match(s.requests.at(-1).url, /limit=100$/);
  assert.equal(more.hidden, true);
});

test("the server looks up a video once its times are being chosen", async () => {
  const s = setup({ key: "secret" });
  s.open();
  await flush();
  // Opening the panel can also be for copying a link.
  assert.equal(s.lookups.length, 0);
  s.field("end").oninput();
  s.field("end").oninput();
  s.byLabel("Now: set start").onclick();
  await flush();
  assert.equal(s.lookups.length, 1);
  const [{ url, data, headers }] = s.lookups;
  assert.equal(url, `${BASE}/api/lookups`);
  assert.deepEqual(JSON.parse(data), {
    url: "https://www.youtube.com/watch?v=abcdefghijk",
  });
  assert.equal(headers.Authorization, "Bearer secret");
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  s.open();
  await s.preview.onclick();
  assert.equal(s.lookups.length, 2);

  const keyless = setup();
  keyless.open();
  keyless.field("end").oninput();
  assert.equal(keyless.lookups.length, 0);
});

test("the pill shows a result until the panel is opened", async () => {
  for (const [states, text] of [
    [["completed"], "Clip ready"],
    [["failed"], "Clip failed"],
    [["completed", "failed"], "Clip failed"],
    [["failed", "completed"], "Clip failed"],
  ]) {
    const jobs = states.map((state, i) => job(`${i}`, state));
    const s = setup({ key: "secret", pending: jobs.map(({ id }) => id) }, jobs);
    await flush();
    assert.equal(s.pill.textContent, text);
    s.pill.onclick();
    await flush();
    assert.equal(s.pill.hidden, true);
    s.byText("–").onclick();
    assert.equal(s.pill.textContent, "Clip");
    assert.deepEqual(s.copied, []);
  }
});

test("a page load contacts the server only while clips are pending", async () => {
  const idle = setup({ key: "secret" }, [job("done", "completed")]);
  await flush();
  assert.equal(idle.requests.length, 0);

  const s = setup({ key: "secret", pending: ["done"] }, [
    job("done", "completed"),
  ]);
  await flush();
  assert.equal(s.requests.length, 1);
  assert.equal(s.pill.textContent, "Clip ready");
  assert.deepEqual(s.pending(), []);
  assert.equal(s.timers.size, 0);
});

test("navigation clears times but keeps tracking the clip", async () => {
  const s = setup({ key: "secret", pending: ["a"] }, [job("a")]);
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

test("a job accepted after navigation is tracked", async () => {
  let creation;
  const s = setup({ key: "secret" }, [], (request) => {
    if (request.method === "POST") creation = request;
    else reply(request, { jobs: creation ? [job("accepted")] : [] });
  });
  s.open();
  await flush();
  s.field("end").value = "00:50";
  const submitting = s.submit();
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  reply(creation, { id: "accepted" }, 202);
  await submitting;
  await flush();
  assert.deepEqual(s.pending(), ["accepted"]);
  assert.equal(s.pill.textContent, "Clipping…");
});

test("a clip created while the list loads is fetched right after", async () => {
  const lists = [];
  const s = setup({ key: "secret" }, [], (request) => {
    if (request.method === "POST") reply(request, { id: "new" }, 202);
    else lists.push(request);
  });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  assert.equal(lists.length, 1);
  reply(lists[0], { jobs: [] });
  await flush();
  assert.equal(lists.length, 2);
  // The outdated list and a failed reload must not stop tracking the clip.
  lists[1].onerror();
  await flush();
  assert.deepEqual(s.pending(), ["new"]);
  await s.tick();
  reply(lists[2], { jobs: [job("new", "completed")] });
  await flush();
  assert.deepEqual(s.titles(), ["new"]);
  assert.equal(s.pill.textContent, "Link copied");
});

test("rejected keys and unsupported servers stop polling", async () => {
  for (const [status, responseText, message] of [
    [401, '{"error":"invalid API key"}', /invalid API key/],
    [405, "", /HTTP 405/],
  ]) {
    const s = setup({ key: "secret", pending: ["a"] }, [], (request) =>
      request.onload({ status, responseText }),
    );
    await flush();
    assert.equal(s.timers.size, 0);
    assert.deepEqual(s.pending(), []);
    assert.ok(s.find((node) => message.test(node.textContent)));
  }
});

test("temporary failures back off and recover", async () => {
  let failing = true;
  const s = setup({ key: "secret", pending: ["a"] }, [], (request) => {
    if (failing) return request.onload({ status: 502, responseText: "<html>" });
    reply(request, { jobs: [job("a")] });
  });
  await flush();
  const delays = [];
  for (let i = 0; i < 5; i++) delays.push(await s.tick());
  assert.deepEqual(delays, [2000, 4000, 8000, 15000, 15000]);
  failing = false;
  await s.tick();
  assert.equal(await s.tick(), 1000);
});

test("times entered after submitting survive reopening", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("end").value = "00:50";
  await s.submit();
  await flush();
  s.open();
  assert.equal(s.field("end").value, "");
  s.field("end").value = "01:10";
  s.field("end").oninput();
  s.byText("–").onclick();
  s.open();
  assert.equal(s.field("end").value, "01:10");
});

test("a submission rejected after navigation is reported", async () => {
  let creation;
  const s = setup({ key: "secret" }, [], (request) => {
    if (request.method === "POST") creation = request;
    else reply(request, { jobs: [] });
  });
  s.open();
  s.field("end").value = "00:50";
  const submitting = s.submit();
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  reply(creation, { error: "API key quota exceeded" }, 429);
  await submitting;
  assert.equal(s.pill.textContent, "Clip failed");
  s.open();
  assert.match(s.status.textContent, /quota exceeded/);
});

test("changing the key discards the previous key's clips", async () => {
  const lists = [];
  const s = setup({ key: "secret", pending: ["mine"] }, [], (request) =>
    lists.push(request),
  );
  reply(lists[0], { jobs: [job("mine")] });
  await flush();
  assert.deepEqual(s.titles(), ["mine"]);
  await s.tick();
  s.setKey();
  assert.deepEqual(s.titles(), []);
  // This response still belongs to the previous key.
  reply(lists[1], { jobs: [job("mine")] });
  await flush();
  assert.deepEqual(s.titles(), []);
  assert.equal(lists[2].headers.Authorization, "Bearer other");
  reply(lists[2], { jobs: [job("theirs", "completed")] });
  await flush();
  assert.deepEqual(s.titles(), ["theirs"]);
  assert.deepEqual(s.pending(), []);
});

test("a clip added by another tab stays pending", async () => {
  const lists = [];
  const s = setup({ key: "secret", pending: ["a"] }, [], (request) =>
    lists.push(request),
  );
  s.storage.set("pending", ["a", "b"]);
  reply(lists[0], { jobs: [job("a")] });
  await flush();
  assert.deepEqual(s.pending(), ["a", "b"]);
});

test("a missing key is requested in the panel", async () => {
  const s = setup();
  s.open();
  const prompt = s.find((node) => node.className === "setup");
  assert.equal(prompt.hidden, false);
  s.byText("Set API key").onclick();
  await flush();
  assert.equal(prompt.hidden, true);
  assert.equal(s.storage.get("key"), "other");
  assert.equal(s.requests.at(-1).headers.Authorization, "Bearer other");
});

test("a rejected key can be replaced from the panel", async () => {
  const s = setup({ key: "secret" }, [], (request) =>
    request.headers.Authorization === "Bearer secret"
      ? reply(request, { error: "invalid API key" }, 401)
      : reply(request, { jobs: [] }),
  );
  s.open();
  const prompt = s.find((node) => node.className === "setup");
  assert.equal(prompt.hidden, true);
  await flush();
  assert.equal(prompt.hidden, false);
  assert.ok(s.byText("The server did not accept your API key."));
  s.byText("Set API key").onclick();
  await flush();
  assert.equal(prompt.hidden, true);
  assert.equal(s.storage.get("key"), "other");
});

test("one click clips the last seconds", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.field("start").value = "0:10";
  s.field("start").oninput();
  s.find((node) => node.value === "audio").checked = true;
  await s.byText("30s").onclick();
  const creation = s.requests.find(({ method }) => method === "POST");
  const { start_ms, end_ms, mode } = JSON.parse(creation.data);
  assert.deepEqual([start_ms, end_ms, mode], [12800, 42800, "audio"]);
  assert.equal(s.form.hidden, true);
  // Times being chosen for another clip are kept.
  s.open();
  assert.equal(s.field("start").value, "0:10");
});

test("an unchosen start follows playback after a quick clip", async () => {
  const s = setup({ key: "secret" });
  s.open();
  await s.byText("30s").onclick();
  s.video.currentTime = 300;
  s.open();
  assert.equal(s.field("start").value, "05:00");
});

test("only the current key's responses decide whether it was rejected", async () => {
  const requests = [];
  const s = setup({ key: "secret" }, [], (request) => requests.push(request));
  const prompt = s.find((node) => node.className === "setup");
  s.open();
  s.setKey();
  reply(requests[0], { error: "invalid API key" }, 401);
  await flush();
  assert.equal(prompt.hidden, true);
  reply(requests[1], { error: "invalid API key" }, 401);
  await flush();
  assert.equal(prompt.hidden, false);
  s.byText("–").onclick();
  s.open();
  requests[2].onload({ status: 502, responseText: "<html>" });
  await flush();
  assert.equal(prompt.hidden, false);
});

test("quick clips refuse ads and livestreams", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.document.ad = true;
  await s.byText("15s").onclick();
  assert.match(s.status.textContent, /ad to finish/);
  s.document.ad = false;
  s.video.duration = Infinity;
  await s.byText("15s").onclick();
  assert.match(s.status.textContent, /Livestreams/);
  assert.ok(s.requests.every(({ method }) => method === "GET"));
  assert.equal(s.byText("15s").disabled, false);
});

test("only one clip is submitted at a time", async () => {
  const creations = [];
  const s = setup({ key: "secret" }, [], (request) => {
    if (request.method === "POST") creations.push(request);
    else reply(request, { jobs: [] });
  });
  s.open();
  const submitting = s.byText("15s").onclick();
  assert.equal(s.byText("60s").disabled, true);
  await s.byText("60s").onclick();
  assert.equal(creations.length, 1);
  reply(creations[0], { id: "new" }, 202);
  await submitting;
  assert.equal(s.byText("60s").disabled, false);
});

test("a key is never sent to another server", async () => {
  const s = setup({ key: "secret" });
  s.setServer();
  await flush();
  assert.ok(s.requests.length > 0);
  for (const request of s.requests) {
    assert.match(request.url, /^https:\/\/clips\.example\//);
    assert.equal(request.headers.Authorization, "Bearer other");
  }
});

test("an unusable saved server can be replaced", async () => {
  const s = setup({ key: "secret", server: "broken", pending: ["a"] }, [
    job("a", "failed"),
  ]);
  await flush();
  assert.equal(s.requests.length, 0);
  s.answers.key = null;
  s.setServer();
  assert.equal(s.storage.get("server"), "https://clips.example");
  assert.equal(s.storage.get("key"), "");
});

test("changing the server forgets the last result", async () => {
  const s = setup({ key: "secret", pending: ["a"] }, [job("a", "failed")]);
  await flush();
  assert.equal(s.pill.textContent, "Clip failed");
  s.answers.key = null;
  s.setServer();
  assert.equal(s.pill.textContent, "Clip");
});

test("times are not captured from ads", () => {
  const s = setup();
  s.document.ad = true;
  s.open();
  assert.equal(s.field("start").value, "");
  const alert = s.find((node) => node.role === "alert");
  assert.match(alert.textContent, /ad to finish/);
  s.document.ad = false;
  s.byText("–").onclick();
  s.open();
  assert.equal(s.field("start").value, "00:42");
  assert.equal(alert.textContent, "");
});

test("preview plays the range once and lets the user leave it", async () => {
  const s = setup();
  s.open();
  s.field("end").value = "0:50";
  await s.preview.onclick();
  assert.equal(s.video.currentTime, 42);
  s.video.playTo(49.9);
  assert.equal(s.video.paused, false);
  s.video.playTo(50.1);
  assert.equal(s.video.paused, true);
  assert.equal(s.video.listeners.size, 0);

  await s.preview.onclick();
  s.video.playTo(300);
  assert.equal(s.video.paused, false);
  assert.equal(s.video.listeners.size, 0);

  // An ad's own times must not end the preview.
  await s.preview.onclick();
  s.document.ad = true;
  s.video.playTo(0);
  s.document.ad = false;
  s.video.playTo(45);
  s.video.playTo(50);
  assert.equal(s.video.paused, true);

  await s.preview.onclick();
  s.navigate("https://www.youtube.com/watch?v=lmnopqrstuv");
  assert.equal(s.video.listeners.size, 0);
});

test("clips can be deleted and pending ones cancelled", async () => {
  const s = setup({ key: "secret", pending: ["a"] }, [
    job("a"),
    job("b", "completed"),
  ]);
  s.open();
  await flush();
  s.byText("Cancel").onclick();
  await flush();
  const request = s.requests.find(({ method }) => method === "DELETE");
  assert.equal(request.url, `${BASE}/api/jobs/a`);
  assert.equal(request.headers.Authorization, "Bearer secret");
  assert.deepEqual(s.titles(), ["b"]);
  assert.deepEqual(s.pending(), []);
  s.byText("Delete").onclick();
  await flush();
  assert.deepEqual(s.titles(), []);
});

test("previewing a whole looping video plays it once", async () => {
  const s = setup();
  s.open();
  s.field("start").value = "0:00";
  s.field("end").value = "0:10";
  await s.preview.onclick();
  s.video.playTo(5);
  s.video.playTo(9.9);
  assert.equal(s.video.paused, false);
  s.video.playTo(0.1);
  assert.equal(s.video.paused, true);
});

test("a watch page ad does not block Shorts", () => {
  const s = setup();
  s.document.ad = true;
  s.navigate("https://www.youtube.com/shorts/abcdefghijk");
  s.open();
  assert.equal(s.field("start").value, "00:07");
});

test("deleting never sends the key to a previous server", async () => {
  const s = setup({ key: "secret" }, [job("a", "completed")]);
  s.open();
  await flush();
  s.storage.set("server", "https://clips.example");
  s.storage.set("key", "other");
  s.byText("Delete").onclick();
  await flush();
  assert.ok(s.requests.every(({ method }) => method !== "DELETE"));
  assert.match(s.status.textContent, /server has changed/);
});
