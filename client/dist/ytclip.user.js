// ==UserScript==
// @name         YouTube clipper
// @namespace    ytclip
// @version      0.3.0
// @description  Export short YouTube video or audio clips
// @updateURL    https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @downloadURL  https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @match        https://www.youtube.com/*
// @noframes
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @sandbox      DOM
// @inject-into  content
// @connect      ytclip.i2n.duckdns.org
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==
const ClipCore = {
  server(value) {
    const u = new URL(value.trim());
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/" ||
      (u.protocol !== "https:" &&
        !(
          u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
        ))
    ) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    return u.origin;
  },
  time(value) {
    if (
      (value.length !== 5 && value.length !== 8) ||
      !/^(?:[0-9]{2}:)?[0-5][0-9]:[0-5][0-9]$/.test(value)
    ) {
      throw Error("Use MM:SS or HH:MM:SS");
    }
    return (
      value
        .split(":")
        .reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000
    );
  },
  formatTime(seconds) {
    const total = Math.floor(seconds);
    if (!Number.isFinite(total) || total < 0 || total >= 100 * 3600) {
      throw Error("Playback time is outside the supported range");
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [minutes, total % 60];
    if (hours > 0) parts.unshift(hours);
    return parts.map((part) => String(part).padStart(2, "0")).join(":");
  },
  request(url, start, end, mode) {
    const start_ms = this.time(start),
      end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    return { url, start_ms, end_ms, mode };
  },
  isPending(job) {
    return job.state !== "completed" && job.state !== "failed";
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
// Applied inside the panel's shadow root, isolated from YouTube's styles.
const ClipStyles = `
  /* Reset here: YouTube can still style the host, and its text styles inherit. */
  .root {
    all: initial;
    display: block;
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 9999;
    color: #f1f1f1;
    color-scheme: dark;
    font: 13px/1.4 Roboto, Arial, sans-serif;
  }

  [hidden] {
    display: none !important;
  }

  * {
    box-sizing: border-box;
  }

  button,
  input,
  select {
    height: 32px;
    padding: 0 12px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: #3a3a3a;
    color: inherit;
    font: inherit;
  }

  button {
    cursor: pointer;
  }

  button:hover {
    background: #4d4d4d;
  }

  button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  :focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: 1px;
  }

  input {
    width: 100%;
    border-color: #4d4d4d;
    background: #121212;
    font-variant-numeric: tabular-nums;
  }

  .pill,
  .panel {
    border: 1px solid #4d4d4d;
    background: #212121;
    box-shadow: 0 4px 16px rgb(0 0 0 / 40%);
  }

  .pill {
    height: 36px;
    padding: 0 16px;
    border-radius: 18px;
    font-weight: 500;
  }

  .pill.busy {
    border-color: #3ea6ff;
  }

  .pill.ready {
    border-color: #2ba640;
  }

  .pill.failed {
    border-color: #ff6b6b;
  }

  .panel {
    display: grid;
    gap: 12px;
    width: 320px;
    padding: 16px;
    border-radius: 12px;
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 15px;
    font-weight: 500;
  }

  .collapse {
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
  }

  .times {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 12px;
  }

  label,
  .details,
  .heading {
    color: #aaa;
    font-size: 12px;
  }

  label input {
    margin-top: 4px;
    color: #f1f1f1;
    font-size: 14px;
  }

  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .primary {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  .primary:hover {
    background: #d9d9d9;
  }

  .error {
    color: #ff8a8a;
  }

  .error:empty,
  .status:empty {
    display: none;
  }

  .recent {
    display: grid;
    gap: 8px;
    max-height: 260px;
    overflow-y: auto;
  }

  .job {
    display: grid;
    gap: 6px;
    min-width: 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: #2c2c2c;
  }

  .title {
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title:hover {
    text-decoration: underline;
  }

  .details {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 2px 10px;
    overflow-wrap: anywhere;
  }

  .details .error {
    flex-basis: 100%;
  }

  .range {
    flex: none;
    margin-right: auto;
    font-variant-numeric: tabular-nums;
  }

  .link {
    flex: none;
    height: auto;
    padding: 0;
    background: none;
    color: #3ea6ff;
    font: inherit;
    text-decoration: none;
  }

  .link:hover {
    background: none;
    text-decoration: underline;
  }

  progress {
    width: 100%;
    height: 4px;
    border: 0;
    border-radius: 2px;
    overflow: hidden;
    background: #4d4d4d;
    accent-color: #3ea6ff;
  }

  progress::-moz-progress-bar {
    background: #3ea6ff;
  }

  progress:indeterminate::-moz-progress-bar {
    background: transparent;
  }
`;
(() => {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
  const MIN_DELAY = 1000;
  const MAX_DELAY = 15000;
  const MAX_LISTED = 100;
  const api = (base, path, method = "GET", data, key) =>
    new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        url: base + path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        data: data ? JSON.stringify(data) : undefined,
        timeout: 15000,
        onload: (r) => {
          let body;
          try {
            body = JSON.parse(r.responseText);
          } catch {
            // Proxies and routing errors do not always return JSON.
          }
          if (r.status < 400 && body) return resolve(body);
          const message = body?.error || `Server error (HTTP ${r.status})`;
          reject(Object.assign(Error(message), { status: r.status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  function configure() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      GM_getValue("server", DEFAULT_SERVER),
    );
    if (server === null) return;
    let base;
    try {
      base = ClipCore.server(server);
    } catch (e) {
      alert(e.message);
      return;
    }
    const key = prompt(
      "API key (stored privately by Tampermonkey)",
      GM_getValue("key", ""),
    );
    if (key === null) return;
    GM_setValue("server", base);
    GM_setValue("key", key.trim());
    // Clips belong to the previous key or server.
    jobs = [];
    notice = "";
    setPending([]);
    render();
    refresh();
  }
  // Construct the form using DOM APIs so it works with Trusted Types enforced.
  function element(tag, properties = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    node.append(...children);
    return node;
  }

  function button(textContent, onclick, className = "") {
    return element("button", {
      type: "button",
      textContent,
      onclick,
      className,
    });
  }

  const timeField = (name) =>
    element("input", {
      name,
      required: true,
      placeholder: "MM:SS",
      title: "MM:SS or HH:MM:SS",
    });
  const start = timeField("start");
  const end = timeField("end");
  const mode = element(
    "select",
    { name: "mode" },
    element("option", { value: "video", textContent: "Video + audio" }),
    element("option", { value: "audio", textContent: "Audio" }),
  );
  mode.setAttribute("aria-label", "Clip type");
  const submit = element("button", {
    type: "submit",
    textContent: "Clip",
    className: "primary",
  });
  const status = element("div", { className: "status" });
  status.setAttribute("role", "status");
  const timeError = element("div", { className: "error" });
  timeError.setAttribute("role", "alert");
  const recentTitle = element("div", {
    className: "heading",
    textContent: "Recent",
    hidden: true,
  });
  const recent = element("div", { className: "recent" });
  const recentError = element("div", { className: "error" });
  const showMore = button("Show more", () => {
    limit = MAX_LISTED;
    refresh();
  });
  const collapseButton = button("–", collapse, "collapse");
  collapseButton.setAttribute("aria-label", "Collapse");

  const form = element(
    "form",
    { className: "panel", onsubmit: submitClip },
    element("div", { className: "header" }, "YouTube clipper", collapseButton),
    element(
      "div",
      { className: "times" },
      element("label", {}, "Start", start),
      element("label", {}, "End", end),
      button("Set start", () => capture(start)),
      button("Set end", () => capture(end)),
    ),
    timeError,
    element("div", { className: "actions" }, mode, submit),
    status,
    recentTitle,
    recentError,
    recent,
    showMore,
  );
  const pill = button("Clip", expand, "pill");
  const root = element("div", { className: "root" }, pill, form);
  const host = element("div");
  host
    .attachShadow({ mode: "open" })
    .append(element("style", { textContent: ClipStyles }), root);
  // Keep typing in the form from triggering YouTube's keyboard shortcuts.
  for (const type of ["keydown", "keypress", "keyup"]) {
    root.addEventListener(type, (event) => {
      event.stopPropagation();
      if (type === "keydown" && event.key === "Escape") collapse();
    });
  }

  const rows = new Map();
  let jobs = [];
  let limit = 20;
  // Remembered across page loads to resume polling and announce results.
  let pendingIds = new Set(storedPending());
  let expanded = false;
  let startFresh = true;
  let notice = "";
  let page = currentPage();
  let timer;
  let loading = false;
  let reload = false;
  let delay = MIN_DELAY;

  function currentPage() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
    if (url.pathname.startsWith("/shorts/")) return url.pathname;
    return "";
  }

  function capture(field) {
    // YouTube can keep the hidden watch player around while showing a Short.
    const player = page.startsWith("/shorts/")
      ? "#shorts-player"
      : "#movie_player";
    const video =
      document.querySelector(`${player} video`) ||
      document.querySelector("video");
    if (!video) {
      timeError.textContent = "No video playing";
      return;
    }
    try {
      field.value = ClipCore.formatTime(video.currentTime);
      startFresh = false;
      timeError.textContent = "";
    } catch (error) {
      timeError.textContent = error.message;
    }
  }

  for (const field of [start, end]) {
    field.oninput = () => {
      startFresh = false;
      timeError.textContent = "";
    };
    field.onblur = () => {
      if (!field.value) return;
      try {
        field.value = ClipCore.formatTime(ClipCore.time(field.value) / 1000);
        timeError.textContent = "";
      } catch (error) {
        timeError.textContent = error.message;
      }
    };
  }

  function expand() {
    handleNavigation();
    const opening = !expanded;
    expanded = true;
    notice = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
    }
    render();
    refresh();
  }

  function collapse() {
    expanded = false;
    render();
  }

  // YouTube also reports navigation on initial load and for the same video.
  function handleNavigation() {
    const next = currentPage();
    if (next !== page) {
      page = next;
      expanded = false;
      startFresh = true;
      start.value = "";
      end.value = "";
      timeError.textContent = "";
      status.textContent = "";
    }
    render();
  }

  // Tabs share this list, so read it again before changing it.
  function storedPending() {
    return GM_getValue("pending", []);
  }

  function setPending(ids) {
    pendingIds = new Set(ids);
    GM_setValue("pending", [...pendingIds]);
  }

  function createRow(job) {
    const url = () => job.base + job.download_url;
    const state = element("span");
    const openClip = element("a", {
      className: "link",
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Open",
    });
    const share = button(
      "Copy link",
      () => {
        GM_setClipboard(url());
        status.textContent = "Share link copied";
      },
      "link",
    );
    const progress = element("progress", { max: 100 });
    const title = job.title || "Untitled video";
    const range = [job.start_ms, job.end_ms]
      .map((ms) => ClipCore.formatTime(ms / 1000))
      .join("–");
    const node = element(
      "div",
      { className: "job" },
      element("a", {
        className: "title",
        href: `${job.url}&t=${Math.floor(job.start_ms / 1000)}s`,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: title,
        title: `Open on YouTube: ${title}`,
      }),
      element(
        "div",
        { className: "details" },
        element("span", { className: "range", textContent: range }),
        state,
        openClip,
        share,
      ),
      progress,
    );
    return {
      node,
      update(next) {
        job = next;
        const completed = job.state === "completed";
        state.textContent = completed ? "" : describe(job);
        state.className = job.state === "failed" ? "error" : "";
        progress.hidden = !ClipCore.isPending(job);
        // Without a value, the bar stays empty.
        if (job.progress == null) progress.removeAttribute("value");
        else progress.value = job.progress;
        openClip.hidden = !completed;
        share.hidden = !completed;
        if (completed) openClip.href = url();
      },
    };
  }

  function describe(job) {
    if (job.state === "failed") return job.error || "failed";
    const progress = job.progress == null ? "" : ` ${job.progress.toFixed(0)}%`;
    return `${job.phase}${progress}`;
  }

  // Update rows in place so polling never interrupts a click on another clip.
  function renderJobs() {
    for (const [id, row] of rows) {
      if (jobs.some((job) => job.id === id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    let next = null;
    for (const job of [...jobs].reverse()) {
      let row = rows.get(job.id);
      if (!row) {
        row = createRow(job);
        rows.set(job.id, row);
        recent.insertBefore(row.node, next);
      }
      next = row.node;
      row.update(job);
    }
    recentTitle.hidden = jobs.length === 0;
    showMore.hidden = jobs.length < limit || limit === MAX_LISTED;
  }

  function render() {
    if (pendingIds.size > 0) {
      const active = jobs.find(
        (job) => ClipCore.isPending(job) && job.progress != null,
      );
      pill.textContent = active
        ? `Clipping ${active.progress.toFixed(0)}%`
        : "Clipping…";
      pill.className = "pill busy";
    } else {
      pill.textContent = notice || "Clip";
      pill.className = `pill ${notice.replace("Clip ", "")}`;
    }
    pill.hidden = expanded;
    form.hidden = !expanded;
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || pendingIds.size > 0 || notice);
    renderJobs();
  }

  async function loadJobs() {
    const key = GM_getValue("key", "");
    if (!key) {
      jobs = [];
      setPending([]);
      return;
    }
    const base = ClipCore.server(GM_getValue("server", DEFAULT_SERVER));
    const path = `/api/jobs?limit=${limit}`;
    const before = new Set(storedPending());
    const list = await api(base, path, "GET", undefined, key);
    if (
      key !== GM_getValue("key", "") ||
      base !== GM_getValue("server", DEFAULT_SERVER)
    ) {
      return;
    }
    jobs = list.jobs.map((job) => ({ ...job, base }));
    for (const job of jobs) {
      if (!pendingIds.has(job.id) || ClipCore.isPending(job)) continue;
      notice = job.state === "completed" ? "Clip ready" : "Clip failed";
    }
    // The list can predate clips accepted while it was loading.
    const added = storedPending().filter((id) => !before.has(id));
    const listed = jobs.filter(ClipCore.isPending).map((job) => job.id);
    setPending([...listed, ...added]);
  }

  // Load the clip list, then keep polling while any clip is pending.
  async function refresh() {
    clearTimeout(timer);
    if (loading) {
      reload = true;
      return;
    }
    loading = true;
    try {
      await loadJobs();
      recentError.textContent = "";
      delay = MIN_DELAY;
    } catch (error) {
      recentError.textContent = `Could not load clips: ${error.message}`;
      delay = Math.min(delay * 2, MAX_DELAY);
      const { status } = error;
      if (status >= 400 && status < 500 && status !== 429) setPending([]);
    }
    loading = false;
    render();
    if (reload) {
      reload = false;
      refresh();
    } else if (pendingIds.size > 0) {
      timer = setTimeout(refresh, delay);
    }
  }

  async function submitClip(event) {
    event.preventDefault();
    if (submit.disabled) return;
    if (currentPage() !== page) {
      handleNavigation();
      return;
    }
    submit.disabled = true;
    const submittedPage = page;
    try {
      const key = GM_getValue("key", "");
      if (!key) {
        throw Error(
          "Configure your API key through the userscript manager's menu first",
        );
      }
      const base = ClipCore.server(GM_getValue("server", DEFAULT_SERVER));
      const body = ClipCore.request(
        location.href,
        start.value,
        end.value,
        mode.value,
      );
      const title = document.title
        .replace(/^\(\d+\+?\) /, "")
        .replace(/ - YouTube$/, "");
      status.textContent = "Submitting";
      const { id } = await api(
        base,
        "/api/jobs",
        "POST",
        { ...body, title },
        key,
      );
      // Track accepted jobs even if the user has moved on.
      setPending([...storedPending(), id]);
      render();
      if (page === submittedPage) {
        startFresh = true;
        status.textContent = "";
      }
      refresh();
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        notice = "Clip failed";
        render();
      }
    } finally {
      submit.disabled = false;
    }
  }

  GM_registerMenuCommand("Configure clip server and API key", configure);
  GM_registerMenuCommand("Clip this video", expand);
  document.addEventListener("yt-navigate-finish", handleNavigation);
  document.addEventListener("fullscreenchange", render);
  document.body.append(host);
  render();
  if (pendingIds.size > 0) refresh();
})();
