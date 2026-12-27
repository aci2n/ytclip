import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const source = ["core.js", "app.js"]
  .map((p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8"))
  .join("\n");
function setup(saved = {}, respond) {
  const storage = new Map(Object.entries(saved)),
    requests = [],
    copied = [],
    timers = new Map(),
    listeners = {};
  let menu,
    next = 0,
    removed = 0;
  let dialog;
  let video = { currentTime: 42.8 };
  // Model the small DOM surface used by the userscript, with Trusted Types enforced.
  function createElement(tag) {
    return {
      tag,
      children: [],
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      textContent: "",
      set innerHTML(_value) {
        throw new TypeError("Trusted Types: HTML injection blocked");
      },
      append(...children) {
        this.children.push(...children);
        if (tag === "select" && children.length) this.value = children[0].value;
      },
      setAttribute(name, value) {
        this[name] = value;
      },
      removeAttribute(name) {
        delete this[name];
      },
      descendants() {
        return this.children
          .filter((child) => typeof child !== "string")
          .flatMap((child) => [child, ...child.descendants()]);
      },
      get elements() {
        return Object.fromEntries(
          this.descendants()
            .filter((node) => node.name)
            .map((node) => [node.name, node]),
        );
      },
      querySelector(tag) {
        return this.descendants().find((node) => node.tag === tag);
      },
      showModal() {},
      remove() {
        removed++;
      },
    };
  }
  const context = {
    URL,
    GM_setClipboard: (value) => copied.push(value),
    document: {
      createElement,
      body: {
        append(node) {
          dialog = node;
        },
      },
      querySelector: () => video,
      addEventListener: (name, fn) => (listeners[name] = fn),
    },
    location: { href: "https://www.youtube.com/watch?v=abcdefghijk" },
    GM_registerMenuCommand: (_, fn) => (menu = fn),
    GM_getValue: (k, d) => (storage.has(k) ? storage.get(k) : d),
    GM_setValue: (k, v) => storage.set(k, v),
    GM_xmlhttpRequest: (r) => {
      requests.push(r);
      if (respond) return respond(r);
      const data =
        r.method === "POST"
          ? { id: "job" }
          : {
              state: "completed",
              phase: "completed",
              progress: 100,
              download_url: "/api/jobs/job/clip",
            };
      r.onload({ status: 200, responseText: JSON.stringify(data) });
    },
    setTimeout: (fn) => {
      timers.set(++next, fn);
      return next;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  vm.runInNewContext(source, context);
  return {
    open: () => menu(),
    setPlaybackTime: (currentTime) => {
      video.currentTime = currentTime;
    },
    get form() {
      return dialog.querySelector("form");
    },
    get status() {
      return dialog.descendants().find((node) => node.role === "status");
    },
    get openClip() {
      return dialog
        .descendants()
        .find((node) => node.textContent === "Open clip");
    },
    get share() {
      return dialog
        .descendants()
        .find((node) => node.textContent === "Copy share link");
    },
    copied,
    requests,
    storage,
    listeners,
    timers,
    get removed() {
      return removed;
    },
  };
}
test("menu initializes playback and submits key only on creation", async () => {
  const s = setup({ key: "secret" });
  s.open();
  assert.equal(s.form.elements.start.value, "00:42");
  s.form.elements.end.value = "00:50";
  await s.form.onsubmit({ preventDefault() {} });
  await Promise.resolve();
  assert.equal(s.requests[0].headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(s.requests[0].data).start_ms, 42000);
  assert.equal(s.requests[1].headers.Authorization, undefined);
  assert.equal(s.openClip.hidden, false);
  assert.equal(s.openClip.href, "https://ytclip.i2n.duckdns.org/api/jobs/job/clip");
  assert.equal(s.openClip.target, "_blank");
  assert.equal(s.openClip.rel, "noopener noreferrer");
  s.share.onclick();
  assert.equal(s.copied[0], s.openClip.href);
  assert.equal(s.requests.length, 2);
  assert.equal(
    s.form.descendants().find((node) => node.type === "submit").disabled,
    false,
  );
});
test("invalid range sends no request", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.form.elements.end.value = "00:01";
  await s.form.onsubmit({ preventDefault() {} });
  assert.equal(s.requests.length, 0);
  assert.match(s.status.textContent, /End/);
});
test("restores public status without submitting or using a key", async () => {
  const s = setup({
    lastJob: { base: "https://clips.example", id: "old" },
    key: "secret",
  });
  s.open();
  await Promise.resolve();
  assert.equal(s.requests[0].method, "GET");
  assert.equal(s.requests[0].headers.Authorization, undefined);
});
test("navigation removes active UI", () => {
  const s = setup();
  s.open();
  s.listeners["yt-navigate-start"]();
  assert.equal(s.removed, 1);
  assert.equal(s.timers.size, 0);
});

test("superseded status response cannot replace a new clip", async () => {
  let stale;
  const s = setup(
    { key: "secret", lastJob: { base: "https://clips.example", id: "old" } },
    (r) => {
      if (r.url.endsWith("/old")) {
        stale = r;
        return;
      }
      const data =
        r.method === "POST"
          ? { id: "new" }
          : {
              state: "completed",
              phase: "completed",
              mode: "video",
              download_url: "/api/jobs/new/clip",
            };
      r.onload({ status: 200, responseText: JSON.stringify(data) });
    },
  );
  s.open();
  s.form.elements.end.value = "00:50";
  await s.form.onsubmit({ preventDefault() {} });
  await Promise.resolve();
  stale.onload({
    status: 200,
    responseText: JSON.stringify({
      state: "completed",
      phase: "old",
      download_url: "/api/jobs/old/clip",
    }),
  });
  await Promise.resolve();
  assert.ok(s.openClip.href.endsWith("/new/clip"));
  s.share.onclick();
  assert.equal(s.copied[0], s.openClip.href);
  assert.equal(s.timers.size, 0);
});
test("expired saved job stops polling and clears saved state", async () => {
  const s = setup(
    { lastJob: { base: "https://clips.example", id: "old" } },
    (r) =>
      r.onload({
        status: 404,
        responseText: JSON.stringify({ error: "job not found" }),
      }),
  );
  s.open();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(s.timers.size, 0);
  assert.equal(s.storage.get("lastJob"), null);
});

test("an accepted job is saved even if the user navigates away", async () => {
  let pending;
  const s = setup({ key: "secret" }, (request) => {
    pending = request;
  });
  s.open();
  s.form.elements.end.value = "00:50";
  const submitting = s.form.onsubmit({ preventDefault() {} });
  s.listeners["yt-navigate-start"]();
  pending.onload({
    status: 202,
    responseText: JSON.stringify({ id: "accepted" }),
  });
  await submitting;
  assert.equal(s.storage.get("lastJob").id, "accepted");
  assert.equal(s.requests.length, 1);
});

test("an older accepted submission cannot replace a newer saved job", async () => {
  const pending = [];
  const s = setup({ key: "secret" }, (request) => {
    if (request.method === "POST") {
      pending.push(request);
    } else {
      request.onload({
        status: 200,
        responseText: JSON.stringify({ state: "failed", phase: "failed" }),
      });
    }
  });
  s.open();
  s.form.elements.end.value = "00:50";
  const older = s.form.onsubmit({ preventDefault() {} });
  s.open();
  s.form.elements.end.value = "01:00";
  const newer = s.form.onsubmit({ preventDefault() {} });
  pending[1].onload({
    status: 202,
    responseText: JSON.stringify({ id: "newer" }),
  });
  await newer;
  pending[0].onload({
    status: 202,
    responseText: JSON.stringify({ id: "older" }),
  });
  await older;
  assert.equal(s.storage.get("lastJob").id, "newer");
});

test("capture buttons and blur formatting use valid timestamps", () => {
  const s = setup();
  s.open();
  const buttons = s.form
    .descendants()
    .filter((node) => node.textContent === "Use current time");
  s.setPlaybackTime(3723.9);
  buttons[1].onclick();
  assert.equal(s.form.elements.end.value, "01:02:03");
  s.setPlaybackTime(25.9);
  buttons[0].onclick();
  assert.equal(s.form.elements.start.value, "00:25");
  const start = s.form.elements.start;
  start.value = "00:00:25";
  start.onblur();
  assert.equal(start.value, "00:25");
  start.value = "25";
  start.onblur();
  const error = s.form.descendants().find((node) => node.role === "alert");
  assert.match(error.textContent, /MM:SS/);
});

test("raw seconds are rejected before sending a job", async () => {
  const s = setup({ key: "secret" });
  s.open();
  s.form.elements.end.value = "50";
  await s.form.onsubmit({ preventDefault() {} });
  assert.equal(s.requests.length, 0);
  assert.match(s.status.textContent, /MM:SS/);
});
