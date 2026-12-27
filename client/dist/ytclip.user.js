// ==UserScript==
// @name         YouTube clipper
// @namespace    ytclip
// @version      0.5.4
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
    const text = value.trim();
    if (
      !/^(?:\d{1,2}:[0-5]\d|[0-5]?\d):[0-5]\d(?:\.\d{1,3})?$/.test(text)
    ) {
      throw Error("Use M:SS or H:MM:SS, such as 1:23 or 1:23.5");
    }
    const seconds = text
      .split(":")
      .reduce((total, part) => total * 60 + Number(part), 0);
    return Math.round(seconds * 1000);
  },
  formatTime(seconds) {
    const ms = Math.round(seconds * 1000);
    if (!Number.isFinite(ms) || ms < 0 || ms >= 100 * 3600 * 1000) {
      throw Error("Playback time is outside the supported range");
    }
    const total = Math.floor(ms / 1000);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [minutes, total % 60];
    if (hours > 0) parts.unshift(hours);
    const time = parts.map((part) => String(part).padStart(2, "0")).join(":");
    const fraction = String(ms % 1000).padStart(3, "0").replace(/0+$/, "");
    return fraction ? `${time}.${fraction}` : time;
  },
  // `duration` is the video length in seconds, if known.
  range(start, end, duration) {
    const start_ms = this.time(start);
    const end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    if (Number.isFinite(duration) && end_ms > Math.ceil(duration * 1000)) {
      const length = this.formatTime(Math.floor(duration));
      throw Error(`End is after the end of the video (${length})`);
    }
    return { start_ms, end_ms };
  },
  // The last `length` seconds before `now`, or fewer near the start of a video.
  lastRange(length, now) {
    const end_ms = Math.round(now * 1000);
    if (end_ms < 1000) throw Error("Play the video first");
    return { start_ms: Math.max(0, end_ms - length * 1000), end_ms };
  },
  // A playback position in whole seconds, up to the end of the video.
  wholeSeconds(seconds, round, duration) {
    const last = Number.isFinite(duration)
      ? Math.floor(duration * 1000) / 1000
      : Infinity;
    return Math.min(round(seconds), last);
  },
  // Move a time in milliseconds, staying within the video if its length is known.
  nudge(ms, step, duration) {
    const last = Number.isFinite(duration)
      ? Math.floor(duration * 1000)
      : Infinity;
    return Math.max(0, Math.min(ms + step, last));
  },
  isPending(job) {
    return job.state !== "completed" && job.state !== "failed";
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
// Everything that depends on YouTube's pages. When YouTube changes, fix it here.
const YouTube = {
  player: {
    watch: "#movie_player",
    shorts: "#shorts-player",
  },
  adClass: "ad-showing",
  // Groups of buttons in the watch player's control bar, best first.
  controls: [".ytp-right-controls-left", ".ytp-right-controls"],

  // Identifies the video of a watch or Shorts page. Empty elsewhere.
  page() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
    if (url.pathname.startsWith("/shorts/")) return url.pathname;
    return "";
  },

  // YouTube can keep the hidden watch player around while showing a Short.
  playerSelector() {
    const shorts = this.page().startsWith("/shorts/");
    return shorts ? this.player.shorts : this.player.watch;
  },

  // Without a known player, use the largest video on the page.
  video() {
    const known = document.querySelector(`${this.playerSelector()} video`);
    if (known) return known;
    const area = (video) => {
      const { width, height } = video.getBoundingClientRect();
      return width * height;
    };
    const [largest] = [...document.querySelectorAll("video")]
      .filter((video) => area(video) > 0)
      .sort((a, b) => area(b) - area(a));
    return largest ?? null;
  },

  // Ads play in the same element as the video, with their own times.
  adPlaying() {
    const selector = `${this.playerSelector()}.${this.adClass}`;
    return Boolean(document.querySelector(selector));
  },

  // The video title, without the notification count and site name.
  title() {
    return document.title
      .replace(/^\(\d+\+?\) /, "")
      .replace(/ - YouTube$/, "");
  },

  // A button that looks like the player's own, with scissors as its icon.
  createButton(label, onclick) {
    const svg = (tag, attributes, ...children) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attributes)) {
        node.setAttribute(name, value);
      }
      node.append(...children);
      return node;
    };
    const icon = svg(
      "svg",
      {
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
      },
      svg("circle", { cx: "6", cy: "6", r: "3" }),
      svg("circle", { cx: "6", cy: "18", r: "3" }),
      svg("path", { d: "M8.5 8.5 20 20M8.5 15.5 20 4" }),
    );
    Object.assign(icon.style, { width: "24px", height: "24px", flex: "none" });
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ytp-button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = onclick;
    Object.assign(button.style, {
      alignItems: "center",
      justifyContent: "center",
      verticalAlign: "top",
    });
    button.append(icon);
    return button;
  },

  // Keep the button in the watch player's control bar. Returns whether it is
  // there and can be seen, so that the caller can offer another way.
  mountButton(button) {
    const watching = this.page().startsWith("watch:");
    const find = (group) =>
      document.querySelector(`${this.player.watch} ${group}`);
    const controls = watching && this.controls.map(find).find(Boolean);
    if (!controls) {
      button.remove();
      return false;
    }
    if (button.parentElement !== controls) controls.prepend(button);
    // Only fullscreen hides it: the panel is not available there. YouTube's
    // styles would override the hidden attribute.
    const fullscreen = Boolean(document.fullscreenElement);
    button.style.display = fullscreen ? "none" : "inline-flex";
    return button.getClientRects().length > 0;
  },

  // YouTube changes pages without loading them. It also reports navigation on
  // initial load and for the same video. A new video loading is a second sign,
  // in case YouTube's own event goes away; media events do not bubble.
  onNavigate(callback) {
    document.addEventListener("yt-navigate-finish", callback);
    document.addEventListener("loadedmetadata", callback, true);
  },
};
if (typeof module !== "undefined") module.exports = YouTube;
// The clip server, its API key and the clips made with it. `onChange` is called
// when there is something new to show, and `onFinished` once for each pending
// clip that completes or fails.
function createClips({ onChange, onFinished }) {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
  const MIN_DELAY = 1000;
  const MAX_DELAY = 15000;
  const MAX_LISTED = 100;

  let jobs = [];
  let error = "";
  let keyRejected = false;
  let limit = 20;
  // Remembered across page loads to resume polling and announce results.
  let pendingIds = new Set(storedPending());
  let timer;
  let loading = false;
  let reload = false;
  let delay = MIN_DELAY;

  const key = () => GM_getValue("key", "");
  const server = () => GM_getValue("server", DEFAULT_SERVER);

  function request(path, method = "GET", data) {
    return new Promise((resolve, reject) => {
      const authorization = key();
      if (!authorization) throw Error("Set your API key first");
      GM_xmlhttpRequest({
        url: ClipCore.server(server()) + path,
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authorization}`,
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
          // The key can have changed since. Other errors say nothing about it.
          if (authorization === key() && (r.status < 400 || r.status === 401)) {
            keyRejected = r.status === 401;
          }
          if (r.status < 400 && body) return resolve(body);
          const message = body?.error || `Server error (HTTP ${r.status})`;
          reject(Object.assign(Error(message), { status: r.status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  }

  // Tabs share this list, so read it again before changing it.
  function storedPending() {
    return GM_getValue("pending", []);
  }

  function setPending(ids) {
    pendingIds = new Set(ids);
    GM_setValue("pending", [...pendingIds]);
  }

  // Clips belong to the previous key or server.
  function reset() {
    jobs = [];
    keyRejected = false;
    setPending([]);
    onChange();
    refresh();
  }

  function setKey(value) {
    GM_setValue("key", value);
    reset();
  }

  function setServer(base) {
    // Clear the key first: other tabs must not send it to the new server.
    GM_setValue("key", "");
    GM_setValue("server", base);
    reset();
  }

  async function load() {
    const usedKey = key();
    if (!usedKey) {
      jobs = [];
      setPending([]);
      return;
    }
    const base = server();
    const before = new Set(storedPending());
    const list = await request(`/api/jobs?limit=${limit}`);
    if (usedKey !== key() || base !== server()) return;
    jobs = list.jobs.map((job) => ({ ...job, base }));
    // Oldest first, so that the newest clip has the last word.
    for (const job of [...jobs].reverse()) {
      if (pendingIds.has(job.id) && !ClipCore.isPending(job)) onFinished(job);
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
      await load();
      error = "";
      delay = MIN_DELAY;
    } catch (failure) {
      error = `Could not load clips: ${failure.message}`;
      delay = Math.min(delay * 2, MAX_DELAY);
      const { status } = failure;
      if (status >= 400 && status < 500 && status !== 429) setPending([]);
    }
    loading = false;
    onChange();
    if (reload) {
      reload = false;
      refresh();
    } else if (pendingIds.size > 0) {
      timer = setTimeout(refresh, delay);
    }
  }

  const shareLink = (job) => job.base + job.share_url;

  return {
    key,
    server,
    setKey,
    setServer,
    refresh,
    shareLink,
    jobs: () => jobs,
    error: () => error,
    keyRejected: () => keyRejected,
    hasPending: () => pendingIds.size > 0,

    // Let the server look up a video before it is clipped. Clips work without
    // this, so ignore failures.
    lookup(url) {
      request("/api/lookups", "POST", { url }).catch(() => {});
    },

    // The caller refreshes the list once it has reacted to the accepted clip.
    async create(clip) {
      const { id } = await request("/api/jobs", "POST", clip);
      // Another tab can have removed clips whose results are not shown here yet.
      setPending([...pendingIds, ...storedPending(), id]);
      return id;
    },

    async remove(job) {
      // Another tab can have switched to a different server and key.
      if (job.base !== server()) throw Error("The clip server has changed");
      await request(`/api/jobs/${job.id}`, "DELETE");
    },

    canShowMore: () => jobs.length >= limit && limit < MAX_LISTED,
    showMore() {
      limit = MAX_LISTED;
      refresh();
    },
  };
}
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
  input {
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

  .pill.ready,
  .pill.copied {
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

  .icon {
    flex: none;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
  }

  .times {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .time {
    position: relative;
  }

  .time input {
    padding: 0 44px 0 8px;
  }

  /* Inside the end of the field. */
  .time button {
    position: absolute;
    right: 4px;
    bottom: 4px;
    height: 24px;
    padding: 0 6px;
    border-radius: 5px;
    font-size: 11px;
  }

  u {
    text-underline-offset: 2px;
  }

  .quick {
    display: grid;
    grid-template-columns: auto 1fr 1fr 1fr;
    align-items: center;
    gap: 8px;
  }

  .quick button {
    color: #f1f1f1;
  }

  .mode {
    display: grid;
    grid-template-columns: 1fr 1fr;
    padding: 2px;
    border-radius: 8px;
    background: #121212;
  }

  .mode label {
    position: relative;
    text-align: center;
  }

  .mode input {
    position: absolute;
    inset: 0;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .mode span {
    display: block;
    padding: 5px;
    border-radius: 6px;
  }

  .mode input:checked + span {
    background: #3a3a3a;
    color: #f1f1f1;
  }

  .mode input:focus-visible + span {
    outline: 2px solid #3ea6ff;
  }

  label,
  .quick,
  .details,
  .history > summary {
    color: #aaa;
    font-size: 12px;
  }

  .time input {
    margin-top: 4px;
    color: #f1f1f1;
    font-size: 14px;
  }

  .setup {
    display: grid;
    gap: 8px;
    padding: 10px;
    border: 1px solid #3ea6ff;
    border-radius: 8px;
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

  .history > summary {
    cursor: pointer;
  }

  .history > button {
    width: 100%;
    margin-top: 8px;
  }

  .recent {
    display: grid;
    gap: 8px;
    /* About three clips. */
    max-height: 200px;
    margin-top: 8px;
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

  .summary {
    display: flex;
    align-items: baseline;
    gap: 10px;
    min-width: 0;
  }

  .views {
    flex: none;
    color: #aaa;
    font-size: 12px;
  }

  .title {
    margin-right: auto;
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
  // Lengths in seconds of the clips that a single click creates.
  const QUICK_CLIPS = [15, 30, 60];
  // How far the arrow keys move a time, in milliseconds.
  const STEP = 1000;
  const FINE_STEP = 100;

  const clips = createClips({
    onChange: () => render(),
    onFinished: finish,
  });

  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const key = prompt(
      "API key (stored privately by your userscript manager)",
      clips.key(),
    );
    if (key === null) return;
    status.textContent = "";
    forgetResults();
    clips.setKey(key.trim());
  }

  // Results and lookups belong to the previous key or server.
  function forgetResults() {
    result = "";
    prepared = "";
  }

  function setServer() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      clips.server(),
    );
    if (server === null) return;
    try {
      const base = ClipCore.server(server);
      if (base === clips.server()) return;
      forgetResults();
      clips.setServer(base);
    } catch (error) {
      alert(error.message);
      return;
    }
    setKey();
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

  // Underline the first letter, which is also the shortcut.
  const hinted = (text) => [
    element("u", { textContent: text[0] }),
    text.slice(1),
  ];

  const timeField = (name) =>
    element("input", {
      name,
      required: true,
      placeholder: "M:SS",
      title:
        "M:SS or H:MM:SS, with optional decimals. " +
        "Up and Down move it by 1 second, with Shift by 0.1",
    });
  const start = timeField("start");
  const end = timeField("end");

  // A time with a button that replaces it with the playback position.
  function timeControl(label, field, key) {
    const now = button("Now", () => setNow(field));
    now.title = `Set ${label.toLowerCase()} to the playback position (${key})`;
    // Tab goes from one time to the next. S and E do the same as these buttons.
    now.tabIndex = -1;
    now.setAttribute("aria-label", `Now: set ${label.toLowerCase()}`);
    return element(
      "div",
      { className: "time" },
      element("label", {}, ...hinted(label), field),
      now,
    );
  }

  const radio = (value) =>
    element("input", { type: "radio", name: "mode", value });
  const modeOption = (label, input) =>
    element(
      "label",
      { title: `${label} clip (${label[0]})` },
      input,
      element("span", {}, ...hinted(label)),
    );
  const video = radio("video");
  const audio = radio("audio");
  video.checked = true;
  const mode = element(
    "div",
    { className: "mode" },
    modeOption("Video", video),
    modeOption("Audio", audio),
  );
  mode.setAttribute("role", "radiogroup");
  mode.setAttribute("aria-label", "Clip type");
  const quickButtons = QUICK_CLIPS.map((length) => {
    const quick = button(`${length}s`, () => clipLast(length));
    quick.title = `Clip the last ${length} seconds`;
    return quick;
  });
  const submit = element(
    "button",
    {
      type: "submit",
      className: "primary",
      title: "Clip the selected range (C, or Enter in a time field)",
    },
    ...hinted("Clip"),
  );
  const setupReason = element("div");
  const setup = element(
    "div",
    { className: "setup" },
    setupReason,
    button("Set API key", setKey, "primary"),
  );
  const status = element("div", { className: "status" });
  status.setAttribute("role", "status");
  const timeError = element("div", { className: "error" });
  timeError.setAttribute("role", "alert");
  const recent = element("div", { className: "recent" });
  const recentError = element("div", { className: "error" });
  const showMore = button("Show more", clips.showMore);
  const history = element(
    "details",
    { className: "history", hidden: true },
    element("summary", { title: "Show or hide your clips (R)" }, ...hinted("Recent")),
    recent,
    showMore,
  );
  const collapseButton = button("–", collapse, "icon");
  collapseButton.setAttribute("aria-label", "Collapse");
  collapseButton.title = "Collapse (Esc or Alt+C)";
  const previewButton = button("", preview);
  previewButton.append(...hinted("Preview"));
  previewButton.title = "Play the selected range (P)";

  const form = element(
    "form",
    { className: "panel", onsubmit: clipSelection },
    element("div", { className: "header" }, "Clip this video", collapseButton),
    setup,
    element("div", { className: "quick" }, "Last", ...quickButtons),
    element(
      "div",
      { className: "times" },
      timeControl("Start", start, "S"),
      timeControl("End", end, "E"),
    ),
    timeError,
    mode,
    element(
      "div",
      { className: "actions" },
      previewButton,
      submit,
    ),
    status,
    recentError,
    history,
  );
  const pill = button("Clip", expand, "pill");
  pill.title = "Clip this video (Alt+C)";
  const playerButton = YouTube.createButton(
    "Clip with ytclip (Alt+C)",
    (event) => {
      if (expanded) return collapse();
      expand();
      // After a click, leave the keyboard to YouTube's own shortcuts.
      if (event.detail === 0) start.focus();
    },
  );
  const root = element("div", { className: "root" }, pill, form);
  const host = element("div");
  host
    .attachShadow({ mode: "open" })
    .append(element("style", { textContent: ClipStyles }), root);
  // Keep typing in the form from triggering YouTube's keyboard shortcuts.
  for (const type of ["keydown", "keypress", "keyup"]) {
    root.addEventListener(type, (event) => {
      event.stopPropagation();
      if (type === "keydown") panelShortcut(event);
    });
  }

  const rows = new Map();
  let expanded = false;
  let startFresh = true;
  // The last result: "ready", "copied" or "failed".
  let result = "";
  // Clips made since this page loaded. Only their own tab copies their links.
  const submitted = new Set();
  let page = YouTube.page();
  // The page whose video the server was last told to look up.
  let prepared = "";
  let stopPreview = () => {};

  function currentVideo() {
    if (YouTube.adPlaying()) throw Error("Wait for the ad to finish");
    const video = YouTube.video();
    if (!video) throw Error("No video playing");
    return video;
  }

  // Look the video up while the user chooses the times, so the clip starts faster.
  function prepare() {
    if (!clips.key() || !page || prepared === page) return;
    if (YouTube.page() !== page) return;
    prepared = page;
    clips.lookup(location.href);
  }

  // No time or button needs these letters, so they work throughout the panel.
  function panelShortcut(event) {
    if (!expanded || event.ctrlKey || event.altKey || event.metaKey) return;
    const actions = {
      escape: collapse,
      s: () => setNow(start),
      e: () => setNow(end),
      v: () => (video.checked = true),
      a: () => (audio.checked = true),
      p: preview,
      // Like Enter, this lets the browser check the fields first.
      c: () => form.requestSubmit(),
      r: () => (history.open = !history.open),
    };
    const action = actions[event.key.toLowerCase()];
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  }

  // Alt+C opens and closes the panel. On a Mac, it types "ç".
  function pageShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (!["c", "ç"].includes(event.key.toLowerCase())) return;
    const { target } = event;
    const typing =
      target.isContentEditable || target.matches("input, textarea, select");
    // The panel can only be used on video pages, outside fullscreen.
    const available = expanded || YouTube.page();
    if (typing || !available || document.fullscreenElement) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (expanded) return collapse();
    expand();
    start.focus();
  }

  function setNow(field) {
    capture(field);
    prepare();
  }

  // Move a time with the arrow keys and take the video there, playing or not.
  function nudge(field, event) {
    const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
    if (!direction || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (!field.value.trim()) return setNow(field);
    prepare();
    stopPreview();
    // An ad's position and length say nothing about the video.
    const player = YouTube.adPlaying() ? null : YouTube.video();
    try {
      const step = direction * (event.shiftKey ? FINE_STEP : STEP);
      const ms = ClipCore.time(field.value);
      const seconds = ClipCore.nudge(ms, step, player?.duration) / 1000;
      field.value = ClipCore.formatTime(seconds);
      startFresh = false;
      timeError.textContent = "";
      if (!player) return;
      // Reaching the end would make YouTube play the next video.
      const { duration } = player;
      if (seconds > duration - 1) player.pause();
      player.currentTime = Number.isFinite(duration)
        ? Math.max(0, Math.min(seconds, duration - 0.1))
        : seconds;
    } catch (error) {
      timeError.textContent = error.message;
    }
  }

  // Use whole seconds, and keep the current moment within the clip.
  function capture(field) {
    try {
      const { currentTime, duration } = currentVideo();
      const round = field === end ? Math.ceil : Math.floor;
      const seconds = ClipCore.wholeSeconds(currentTime, round, duration);
      field.value = ClipCore.formatTime(seconds);
      startFresh = false;
      timeError.textContent = "";
    } catch (error) {
      timeError.textContent = error.message;
    }
  }

  function selectedRange() {
    const duration = YouTube.adPlaying() ? undefined : YouTube.video()?.duration;
    return ClipCore.range(start.value, end.value, duration);
  }

  // Play the selected range once in YouTube's player.
  async function preview() {
    prepare();
    stopPreview();
    try {
      const video = currentVideo();
      const { start_ms, end_ms } = selectedRange();
      timeError.textContent = "";
      let previous = start_ms;
      const onTimeUpdate = () => {
        if (YouTube.adPlaying()) return;
        const ms = video.currentTime * 1000;
        // Shorts start over when they end.
        const looped = previous >= end_ms - 1000 && ms < previous - 1000;
        previous = ms;
        if (!looped && ms >= start_ms - 1000 && ms < end_ms) return;
        stopPreview();
        // Further away, the user has moved to another part of the video.
        if (looped || (ms >= end_ms && ms < end_ms + 1000)) video.pause();
      };
      stopPreview = () => {
        video.removeEventListener("timeupdate", onTimeUpdate);
        stopPreview = () => {};
      };
      video.currentTime = start_ms / 1000;
      video.addEventListener("timeupdate", onTimeUpdate);
      await video.play();
    } catch (error) {
      // Paused before it could start.
      if (error.name === "AbortError") return;
      stopPreview();
      timeError.textContent = error.message;
    }
  }

  for (const field of [start, end]) {
    field.oninput = () => {
      prepare();
      startFresh = false;
      timeError.textContent = "";
    };
    field.onkeydown = (event) => nudge(field, event);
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
    // Keep the panel small, unless there is a clip to follow or a result to see.
    if (opening) history.open = clips.hasPending() || Boolean(result);
    expanded = true;
    result = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
      // The user has not chosen this time, so replace it when opening again.
      startFresh = true;
    }
    render();
    clips.refresh();
  }

  // Copy the link only now: before, chat apps would preview a missing page.
  function finish(job) {
    if (job.state !== "completed") return announce("failed");
    if (!submitted.has(job.id)) return announce("ready");
    GM_setClipboard(clips.shareLink(job));
    announce("copied");
    if (expanded) status.textContent = "Clip ready, link copied";
  }

  // Shown by the pill until the panel is opened. The clip being ready is the
  // least important: it must not hide a failure or what the clipboard contains.
  function announce(outcome) {
    if (!expanded && (outcome !== "ready" || !result)) result = outcome;
  }

  function collapse() {
    expanded = false;
    status.textContent = "";
    render();
  }

  // Also called without a change of video.
  function handleNavigation() {
    const next = YouTube.page();
    if (next !== page) {
      page = next;
      stopPreview();
      expanded = false;
      startFresh = true;
      start.value = "";
      end.value = "";
      timeError.textContent = "";
      status.textContent = "";
    }
    render();
  }

  function createRow(job) {
    const state = element("span");
    const views = element("span", { className: "views" });
    const openClip = element("a", {
      className: "link",
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Open",
    });
    const share = button(
      "Copy link",
      () => {
        GM_setClipboard(clips.shareLink(job));
        status.textContent = "Share link copied";
      },
      "link",
    );
    const remove = button("Delete", () => deleteClip(job), "link");
    const progress = element("progress", { max: 100 });
    const title = job.title || "Untitled video";
    const range = [job.start_ms, job.end_ms]
      .map((ms) => ClipCore.formatTime(ms / 1000))
      .join("–");
    const node = element(
      "div",
      { className: "job" },
      element(
        "div",
        { className: "summary" },
        element("a", {
          className: "title",
          href: `${job.url}&t=${Math.floor(job.start_ms / 1000)}s`,
          target: "_blank",
          rel: "noopener noreferrer",
          textContent: title,
          title: `Open on YouTube: ${title}`,
        }),
        views,
      ),
      element(
        "div",
        { className: "details" },
        element("span", { className: "range", textContent: range }),
        state,
        openClip,
        share,
        remove,
      ),
      progress,
    );
    return {
      node,
      update(next) {
        job = next;
        const completed = job.state === "completed";
        state.textContent = completed ? "" : describe(job);
        views.hidden = !completed;
        views.textContent = job.views === 1 ? "1 view" : `${job.views} views`;
        state.className = job.state === "failed" ? "error" : "";
        progress.hidden = !ClipCore.isPending(job);
        // Without a value, the bar stays empty.
        if (job.progress == null) progress.removeAttribute("value");
        else progress.value = job.progress;
        openClip.hidden = !completed;
        share.hidden = !completed;
        remove.textContent = ClipCore.isPending(job) ? "Cancel" : "Delete";
        if (completed) openClip.href = clips.shareLink(job);
      },
    };
  }

  async function deleteClip(job) {
    const question = ClipCore.isPending(job)
      ? "Cancel this clip?"
      : "Delete this clip? Its share link will stop working.";
    if (!confirm(question)) return;
    try {
      await clips.remove(job);
      status.textContent = "";
    } catch (error) {
      status.textContent = `Could not delete the clip: ${error.message}`;
    }
    clips.refresh();
  }

  function describe(job) {
    if (job.state === "failed") return job.error || "failed";
    const progress = job.progress == null ? "" : ` ${job.progress.toFixed(0)}%`;
    return `${job.phase}${progress}`;
  }

  // Update rows in place so polling never interrupts a click on another clip.
  function renderJobs() {
    const jobs = clips.jobs();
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
    history.hidden = jobs.length === 0;
    showMore.hidden = !clips.canShowMore();
    recentError.textContent = clips.error();
  }

  function render() {
    const clipping = clips.hasPending();
    const active = clips.jobs().find(
      (job) => ClipCore.isPending(job) && job.progress != null,
    );
    const progress = active ? ` ${active.progress.toFixed(0)}%` : "…";
    const idle = result === "copied" ? "Link copied" : `Clip ${result}`.trim();
    pill.textContent = clipping ? `Clipping${progress}` : idle;
    pill.className = `pill ${clipping ? "busy" : result}`;
    // The pill reports progress and results, and replaces the player's button
    // where that is missing.
    const mounted = YouTube.mountButton(playerButton);
    playerButton.setAttribute("aria-expanded", String(expanded));
    pill.hidden = expanded || (mounted && !clipping && !result);
    form.hidden = !expanded;
    setup.hidden = Boolean(clips.key()) && !clips.keyRejected();
    setupReason.textContent = clips.keyRejected()
      ? "The server did not accept your API key."
      : "An API key is required to create clips.";
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || clipping || result);
    renderJobs();
  }

  async function clipSelection(event) {
    event.preventDefault();
    // Prefill new times next. Quick clips keep the ones the user chose.
    if (await submitClip(selectedRange)) startFresh = true;
  }

  function clipLast(length) {
    return submitClip(() => {
      const { currentTime, duration } = currentVideo();
      if (duration === Infinity) throw Error("Livestreams cannot be clipped");
      return ClipCore.lastRange(length, currentTime);
    });
  }

  function setSubmitting(submitting) {
    for (const node of [submit, ...quickButtons]) node.disabled = submitting;
  }

  // Returns whether the clip was accepted while its video is still open.
  async function submitClip(chooseRange) {
    if (submit.disabled) return false;
    if (YouTube.page() !== page) {
      handleNavigation();
      return false;
    }
    setSubmitting(true);
    const submittedPage = page;
    try {
      const range = chooseRange();
      status.textContent = "Submitting";
      // Accepted clips are tracked even if the user has moved on.
      const id = await clips.create({
        url: location.href,
        ...range,
        mode: audio.checked ? "audio" : "video",
        title: YouTube.title(),
      });
      submitted.add(id);
      render();
      const samePage = page === submittedPage;
      if (samePage) collapse();
      clips.refresh();
      return samePage;
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        announce("failed");
      }
      // The key can have been rejected.
      render();
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  GM_registerMenuCommand("Clip this video", expand);
  YouTube.onNavigate(handleNavigation);
  document.addEventListener("fullscreenchange", render);
  // Capture, to come before the panel and YouTube.
  document.addEventListener("keydown", pageShortcut, true);
  document.body.append(host);
  render();
  if (clips.hasPending()) clips.refresh();
})();
