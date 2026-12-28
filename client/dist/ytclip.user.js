// ==UserScript==
// @name         YouTube clipper
// @namespace    ytclip
// @version      0.6.0
// @description  Share short clips of YouTube videos
// @updateURL    https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @downloadURL  https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @match        https://www.youtube.com/*
// @match        https://ytclip.i2n.duckdns.org/invite
// @match        http://localhost/invite
// @match        http://127.0.0.1/invite
// @noframes
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_notification
// @sandbox      DOM
// @inject-into  content
// @connect      ytclip.i2n.duckdns.org
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==
// Everything that depends on YouTube's pages. When YouTube changes, fix it here.
const YouTube = {
  player: {
    watch: "#movie_player",
    shorts: "#shorts-player",
  },
  adClass: "ad-showing",
  buttonClass: "ytp-button",
  // Groups of buttons in the watch player's control bar, best first.
  buttonGroups: [".ytp-right-controls-left", ".ytp-right-controls"],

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

  // The place for a button in the watch player's control bar, if it is visible.
  controls() {
    if (!this.page().startsWith("watch:")) return null;
    const groups = this.buttonGroups.map((group) =>
      document.querySelector(`${this.player.watch} ${group}`),
    );
    return groups.find((group) => group?.getClientRects().length > 0) ?? null;
  },

  // YouTube changes videos without loading the page. A new video loading is a
  // second sign, in case YouTube's own event goes away. Media events do not
  // bubble, so capture them.
  onChange(callback) {
    document.addEventListener("yt-navigate-finish", callback);
    for (const type of ["loadedmetadata", "seeking", "timeupdate"]) {
      document.addEventListener(type, callback, true);
    }
  },
};
if (typeof module !== "undefined") module.exports = YouTube;
// The clip server and the API key for it, both kept by the userscript manager.
const ClipServer = {
  // Store the server and its key together so simultaneous settings changes in
  // different tabs cannot associate one server's key with another origin.
  // Read the previous storage format until settings are first changed.
  credentials: () => GM_getValue("credentials", null) ?? {
    origin: GM_getValue("server", "https://ytclip.i2n.duckdns.org"),
    key: GM_getValue("key", ""),
  },
  key: () => ClipServer.credentials().key,
  setKey(key) {
    GM_setValue("credentials", { origin: this.origin(), key: key.trim() });
  },

  origin: () => ClipServer.credentials().origin,
  validateOrigin(value) {
    const url = new URL(value.trim());
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const secure =
      url.protocol === "https:" || (url.protocol === "http:" && loopback);
    if (!secure || url.href !== `${url.origin}/`) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    return url.origin;
  },
  setOrigin(value) {
    const origin = this.validateOrigin(value);
    if (origin === this.origin()) return;
    GM_setValue("credentials", { origin, key: "" });
  },

  // Exchange an invite without sending the existing API key. Save credentials
  // only after the server has returned a valid replacement.
  async redeem(origin, code) {
    origin = this.validateOrigin(origin);
    const key = await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: "POST",
        url: origin + "/invite/redeem",
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify({ code }),
        anonymous: true,
        timeout: 15000,
        onload: ({ status, responseText }) => {
          let body;
          try {
            body = JSON.parse(responseText);
          } catch {
            // A proxy may return an HTML error instead.
          }
          if (
            status === 201 &&
            typeof body?.key === "string" &&
            /^[a-f0-9]{64}$/i.test(body.key)
          ) {
            return resolve(body.key);
          }
          const message = typeof body?.error === "string"
            ? body.error
            : `Server error (HTTP ${status})`;
          reject(Object.assign(Error(message), { status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
    GM_setValue("credentials", { origin, key });
  },

  // The share page of a finished clip.
  link({ share_url }) {
    return this.origin() + share_url;
  },

  request(method, path, data) {
    return new Promise((resolve, reject) => {
      const { origin, key } = this.credentials();
      GM_xmlhttpRequest({
        method,
        url: origin + path,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
        },
        data: data && JSON.stringify(data),
        timeout: 15000,
        onload: ({ status, responseText }) => {
          let body;
          try {
            body = JSON.parse(responseText);
          } catch {
            // Proxies and routing errors do not always return JSON.
          }
          if (status < 400 && body) return resolve(body);
          // Forget a rejected key, unless it was replaced in the meantime.
          if (status === 401) {
            const current = this.credentials();
            if (key === current.key && origin === current.origin) {
              GM_setValue("credentials", { origin, key: "" });
            }
          }
          const message = body?.error ?? `Server error (HTTP ${status})`;
          reject(Object.assign(Error(message), { status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  },

  // Let the server look a video up before it is clipped, which saves time.
  // Clips work without this, so the only failure that matters is a rejected key.
  async prepare(url) {
    try {
      await this.request("POST", "/api/lookups", { url });
    } catch (error) {
      if (error.status === 401) throw error;
    }
  },

  // Ask for a clip. The server can refuse it, for example because of a quota.
  async create(details) {
    const { id } = await this.request("POST", "/api/jobs", details);
    return id;
  },

  // Wait for a clip and return it once its link works.
  async finish(id, onProgress) {
    const { origin, key } = this.credentials();
    let delay = 1000;
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      // Another key, or the key of another server, does not have this clip.
      const current = this.credentials();
      if (key !== current.key || origin !== current.origin) throw Error("The API key has changed");
      let list;
      try {
        list = await this.request("GET", "/api/jobs");
      } catch (error) {
        // The server may recover and finish the clip. Give up after a minute.
        const refused = error.status < 500 && error.status !== 429;
        delay *= 2;
        if (refused || delay > 60000) throw error;
        continue;
      }
      delay = 1000;
      const job = list.jobs.find((job) => job.id === id);
      if (!job) throw Error("The clip was deleted");
      if (job.state === "failed") throw Error(job.error ?? "The clip failed");
      if (job.state === "completed") return job;
      if (job.progress != null) onProgress(job.progress);
    }
  },
};
if (typeof module !== "undefined") module.exports = ClipServer;
// The part of a video to clip, as { start, end } in seconds. Times are precise
// to a millisecond, like the server's.
const ClipRange = {
  // The longest clip that the server accepts.
  longest: 120,
  // The length of the clip to suggest.
  suggested: 30,
  // How much of the video to show around a selection. On the whole timeline of
  // a long video, a clip would only be a few pixels wide.
  visible: 150,

  clamp: (time, first, last) => Math.max(first, Math.min(time, last)),
  round: (time) => Math.round(time * 1000) / 1000,

  // Whole seconds, with the current one in the middle.
  suggest(now, duration) {
    const last = Math.floor(duration);
    const centered = Math.round(now - this.suggested / 2);
    const start = this.clamp(centered, 0, last - this.suggested);
    return { start, end: Math.min(start + this.suggested, last) };
  },

  // The first and last time for one end while the other one stays in place.
  limits({ start, end }, edge, duration) {
    return edge === "start"
      ? [Math.max(0, end - this.longest), end - 1]
      : [start + 1, Math.min(start + this.longest, duration)];
  },

  // Move one end to any time. If the clip would become too short or too long,
  // the other end follows and keeps its distance.
  move({ start, end }, edge, time, duration) {
    const [first, last] = edge === "start" ? [0, duration - 1] : [1, duration];
    const at = this.round(this.clamp(time, first, last));
    const moved = { start, end, [edge]: at };
    const length = this.round(moved.end - moved.start);
    if (length >= 1 && length <= this.longest) return moved;
    return edge === "start"
      ? { start: at, end: Math.min(this.round(at + end - start), duration) }
      : { start: Math.max(0, this.round(at - end + start)), end: at };
  },

  // The part of the video to show, with the selection in the middle. Keep the
  // current one until an end reaches its edge: handles should not move alone.
  view({ start, end }, duration, current) {
    const last = Math.ceil(duration);
    if (current) {
      const { from, to } = current;
      const before = start > from || from === 0;
      const after = end < to || to === last;
      if (before && after) return current;
    }
    const length = Math.min(this.visible, last);
    const centered = Math.round((start + end - length) / 2);
    const from = this.clamp(centered, 0, last - length);
    return { from, to: from + length };
  },

  // Seconds from text such as 1:23, 1:23.5, 1:02:03 or 83. Otherwise NaN.
  parse(text) {
    const parts = text.trim().replace(",", ".").split(":");
    const numbers = parts.every((part) => /^\d+(\.\d+)?$/.test(part));
    if (!numbers || parts.length > 3) return NaN;
    return parts.reduce((total, part) => total * 60 + Number(part), 0);
  },

  format(seconds) {
    const ms = Math.round(seconds * 1000);
    const units = [Math.floor(ms / 60000) % 60, (ms % 60000) / 1000];
    if (ms >= 3600000) units.unshift(Math.floor(ms / 3600000));
    // All but the first have two digits before any decimals.
    const pad = (unit, i) => (i > 0 && unit < 10 ? `0${unit}` : `${unit}`);
    return units.map(pad).join(":");
  },
};
if (typeof module !== "undefined") module.exports = ClipRange;
// IDs outrank YouTube's own rules, whichever load first.
const ClipStyles = `
  #ytclip-button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: top;
    anchor-name: --ytclip;
  }

  #ytclip-button:disabled,
  #ytclip-trimmer > [inert] {
    opacity: 0.4;
  }

  #ytclip-button svg,
  #ytclip-list svg {
    width: 24px;
    height: 24px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  #ytclip-button[hidden],
  #ytclip-badge:empty,
  #ytclip-note:empty,
  #ytclip-refusal:empty,
  #ytclip-trimmer[hidden] {
    display: none;
  }

  /* On the top right corner of the icon. YouTube's buttons have several sizes
     and cut off what does not fit. */
  #ytclip-badge {
    position: absolute;
    right: max(0px, 50% - 18px);
    bottom: calc(50% + 1px);
    box-sizing: border-box;
    min-width: 16px;
    padding: 0 4px;
    border-radius: 8px;
    background: #3ea6ff;
    color: #0f0f0f;
    font: bold 11px / 16px Roboto, Arial, sans-serif;
    text-align: center;
  }

  /* Above the button. Without it, or in old browsers, near the corner. */
  #ytclip-bubble {
    position: fixed;
    left: 16px;
    right: 16px;
    bottom: 80px;
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    position-visibility: always;
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 0px) + 20px);
    z-index: 9999;
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-end;
    color: #f1f1f1;
    color-scheme: dark;
    font: 14px Roboto, Arial, sans-serif;
    pointer-events: none;
  }

  #ytclip-bubble.ytclip-corner {
    right: 16px;
    bottom: 20px;
  }

  #ytclip-bubble > #ytclip-button {
    order: 1;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: inherit;
    cursor: pointer;
    pointer-events: auto;
  }

  #ytclip-trimmer {
    box-sizing: border-box;
    width: 480px;
    max-width: 100%;
    padding: 0 16px 16px;
    overflow: clip;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
    pointer-events: auto;
  }

  #ytclip-refusal {
    margin-bottom: 12px;
  }

  /* The clips are above the arrow, which stays under the pointer. */
  #ytclip-list {
    display: flex;
    flex-direction: column-reverse;
  }

  #ytclip-list summary {
    display: flex;
    justify-content: center;
    margin: 0 -16px 10px;
    color: #aaa;
    cursor: pointer;
  }

  #ytclip-list summary:hover {
    background: rgb(255 255 255 / 10%);
  }

  #ytclip-list svg {
    height: 20px;
  }

  #ytclip-list[open] svg {
    rotate: 180deg;
  }

  #ytclip-list[open]::details-content {
    max-height: min(200px, var(--space, 100vh) - 48px);
    margin: 8px -10px 0 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  #ytclip-note {
    padding: 8px 0;
  }

  .ytclip-clip {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
  }

  .ytclip-clip a {
    flex: 1;
    overflow: hidden;
    color: inherit;
    text-decoration: none;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ytclip-clip a:any-link:hover {
    text-decoration: underline;
  }

  .ytclip-clip span {
    color: #aaa;
    white-space: nowrap;
  }

  /* As wide as the buttons of a finished clip. */
  .ytclip-clip progress {
    box-sizing: border-box;
    width: 128px;
    margin: 0 10px 0 0;
    accent-color: #3ea6ff;
  }

  #ytclip-list .ytclip-failed,
  #ytclip-refusal {
    color: #ff8a80;
  }

  .ytclip-clip.ytclip-failed {
    flex-wrap: wrap;
    padding: 8px 10px 8px 0;
  }

  /* The reason has its own line. */
  .ytclip-failed div {
    flex-basis: 100%;
  }

  /* "Copied" is wider than "Copy". */
  .ytclip-clip button {
    min-width: 66px;
  }

  /* The handles are outside of the selection, so leave space at both ends. */
  #ytclip-bar {
    position: relative;
    height: 40px;
    margin: 0 12px 12px;
    touch-action: none;
  }

  #ytclip-track {
    position: absolute;
    inset: 0;
    /* Unlike overflow, this does not round the corners of the selection. */
    clip-path: inset(0);
    border-radius: 4px;
    background: rgb(255 255 255 / 15%);
    cursor: pointer;
  }

  #ytclip-selected,
  #ytclip-playhead {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }

  #ytclip-selected {
    left: var(--start);
    right: calc(100% - var(--end));
    background: #3e6d95;
  }

  #ytclip-playhead {
    left: var(--now);
    width: 2px;
    background: #fff;
  }

  .ytclip-handle {
    position: absolute;
    top: 0;
    width: 12px;
    height: 100%;
    background: linear-gradient(#0f0f0f, #0f0f0f) center / 2px 14px no-repeat;
    background-color: #3ea6ff;
    cursor: ew-resize;
  }

  .ytclip-start {
    right: calc(100% - var(--start));
    border-radius: 6px 0 0 6px;
  }

  .ytclip-end {
    left: var(--end);
    border-radius: 0 6px 6px 0;
  }

  /* Handles are easier to hit than they look. */
  .ytclip-handle::before {
    content: "";
    position: absolute;
    inset: 0;
  }

  .ytclip-start::before {
    left: -8px;
  }

  .ytclip-end::before {
    right: -8px;
  }

  #ytclip-times {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  #ytclip-times input {
    box-sizing: border-box;
    width: 72px;
    padding: 6px 4px;
    border: 0;
    border-radius: 6px;
    background: rgb(255 255 255 / 10%);
    color: inherit;
    font: inherit;
    text-align: center;
  }

  #ytclip-length {
    margin: 0 auto 0 4px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  #ytclip-trimmer button {
    flex: none;
    padding: 6px 10px;
    border: 0;
    border-radius: 14px;
    background: none;
    color: inherit;
    font: inherit;
    text-decoration: none;
    cursor: pointer;
  }

  #ytclip-trimmer button:hover {
    background: rgb(255 255 255 / 15%);
  }

  #ytclip-trimmer #ytclip-clip-button {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  #ytclip-trimmer #ytclip-clip-button:hover {
    background: #d9d9d9;
  }
`;
// Nodes are made with DOM APIs, because YouTube rejects strings of HTML.
function element(tag, properties, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, properties);
  node.append(...children);
  return node;
}

// Lines on a grid of 24 by 24.
function icon(lines) {
  const svg = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(svg, "svg");
  const path = document.createElementNS(svg, "path");
  node.setAttribute("viewBox", "0 0 24 24");
  path.setAttribute("d", lines);
  node.append(path);
  return node;
}

// Clicks with this on mousedown leave the focus to YouTube, whose shortcuts do
// not work on other focused controls. They only end typing.
function keepFocus(event) {
  event.preventDefault();
  const { activeElement } = document;
  if (activeElement?.matches("input, textarea, [contenteditable]")) {
    activeElement.blur();
  }
}

function action(content, properties) {
  return element(
    "button",
    { type: "button", onmousedown: keepFocus, ...properties },
    content,
  );
}

function link(textContent, href, properties) {
  return element("a", {
    href,
    target: "_blank",
    rel: "noopener noreferrer",
    textContent,
    onmousedown: keepFocus,
    ...properties,
  });
}
// Chooses the part of the video to clip, by dragging the ends of a bar or by
// typing times. Meanwhile the video repeats that part, so YouTube's own controls
// play and pause the preview. Whenever this opens, the clips above are collapsed.
function createTrimmer(clips, ...buttons) {
  // How much of a clip to play again after its end moves, in seconds.
  const LEAD = 3;
  // YouTube plays the next video at the end of one. Start over before that,
  // with time for two updates of the playback position.
  const MARGIN = 0.5;
  // Nobody notices when less than this is skipped or played again, in seconds.
  const GAP = 0.5;

  // While open, the chosen start and end, the page and duration of the video,
  // the view of it in the bar, whether something is held, the playback position
  // and what it would be without the jumps of the preview.
  let selection = null;
  // Where to go once the video has finished seeking.
  let destination = null;
  let frame;

  const track = element(
    "div",
    { id: "ytclip-track", onmousedown: keepFocus },
    element("div", { id: "ytclip-selected" }),
    element("div", { id: "ytclip-playhead" }),
  );
  const handles = { start: handle("start"), end: handle("end") };
  const fields = { start: field("start", "S"), end: field("end", "E") };
  const length = element("span", { id: "ytclip-length" });
  const node = element(
    "div",
    { id: "ytclip-trimmer", hidden: true },
    clips,
    element("div", { id: "ytclip-bar" }, track, handles.start, handles.end),
    element(
      "div",
      { id: "ytclip-times" },
      fields.start,
      "–",
      fields.end,
      length,
      ...buttons,
    ),
  );
  draggable(track, {
    take({ offsetX }) {
      const time = selection.view.from + offsetX * secondsPerPixel();
      seek(time);
      return time;
    },
    move: seek,
  });

  function handle(edge) {
    const node = element("div", {
      className: `ytclip-handle ytclip-${edge}`,
      onmousedown: keepFocus,
    });
    draggable(node, {
      take() {
        show(edge);
        return selection[edge];
      },
      move: (time) => slide(edge, Math.round(time)),
      drop: () => show(edge),
    });
    return node;
  }

  function field(edge, key) {
    const node = element("input", {
      ariaLabel: `Clip ${edge}`,
      title:
        `Clip ${edge}, such as 1:23 or 1:23.5. ` +
        "Up and Down move it by 1 second, with Shift by 0.1. " +
        `${key} moves it to the playback position`,
      onchange() {
        // A video that was left behind can still have a time half typed.
        if (!selection) return;
        const time = ClipRange.parse(node.value);
        if (!Number.isNaN(time)) move(edge, time);
        render();
      },
      onkeydown(event) {
        // In fullscreen, YouTube's player around this has its own shortcuts.
        event.stopPropagation();
        const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
        if (direction) {
          event.preventDefault();
          node.onchange();
          const step = event.shiftKey ? 0.1 : 1;
          slide(edge, selection[edge] + direction * step);
        }
        if (event.key === " ") {
          // Times have no spaces, so this does the same as everywhere else.
          event.preventDefault();
          if (!event.repeat) playOrPause();
        }
        if (event.key === "Escape") render();
        if (["Enter", "Escape"].includes(event.key)) node.blur();
      },
    });
    return node;
  }

  // Let the pointer take something on the bar and move it to other times. The
  // video is paused until then, to show the frame at each time.
  function draggable(node, { take, move, drop }) {
    node.onpointerdown = (down) => {
      if (down.button !== 0) return;
      // This also takes over a time that is still being typed.
      keepFocus(down);
      const video = YouTube.video();
      const { paused } = video;
      video.pause();
      selection.held = true;
      const taken = take(down);
      node.setPointerCapture(down.pointerId);
      node.onpointermove = ({ clientX }) => {
        if (!selection || clientX === down.clientX) return;
        const { from, to } = selection.view;
        const time = taken + (clientX - down.clientX) * secondsPerPixel();
        move(ClipRange.clamp(time, from, to));
      };
      node.onlostpointercapture = () => {
        node.onpointermove = null;
        if (!paused) play();
        if (!selection) return;
        selection.held = false;
        drop?.();
      };
    };
  }

  function play() {
    // This fails if the video is paused again before it could start.
    YouTube.video().play().catch(() => {});
  }

  function playOrPause() {
    const video = YouTube.video();
    if (video.paused) play();
    else video.pause();
  }

  function jump(time) {
    const last = selection.duration - 2 * MARGIN;
    if (!YouTube.adPlaying()) {
      selection.position = Math.min(time, last);
      YouTube.video().currentTime = selection.position;
    }
    destination = null;
  }

  // Frames only appear once the video has finished seeking, so let it.
  function seek(time) {
    if (YouTube.video().seeking) destination = time;
    else jump(time);
  }

  // Move one end as far as the other one allows.
  function slide(edge, time) {
    const limits = ClipRange.limits(selection, edge, selection.duration);
    move(edge, ClipRange.clamp(time, ...limits));
  }

  // Move one end anywhere. The other one can follow.
  function move(edge, time) {
    if (time === selection[edge]) return;
    const { duration } = selection;
    const moved = ClipRange.move(selection, edge, time, duration);
    Object.assign(selection, moved);
    show(edge);
  }

  // Move one end to the playback position, with that moment in the clip.
  function moveHere(edge) {
    if (!selection) return;
    const round = edge === "start" ? Math.floor : Math.ceil;
    move(edge, round(playhead()));
  }

  // Go to the end that has changed or, to hear it, play what leads to it.
  function show(edge) {
    const { start, end } = selection;
    const lead = edge === "end" && !YouTube.video().paused;
    seek(lead ? Math.max(start, end - LEAD) : selection[edge]);
    render();
  }

  function secondsPerPixel() {
    const { from, to } = selection.view;
    return (to - from) / track.clientWidth;
  }

  // Tell the stylesheet where a time is on the bar.
  function place(name, time) {
    const { from, to } = selection.view;
    const position = (100 * (time - from)) / (to - from);
    node.style.setProperty(name, `${position}%`);
  }

  function render() {
    const { start, end, duration, view, held } = selection;
    // The bar must not move under the pointer.
    if (!held) selection.view = ClipRange.view(selection, duration, view);
    place("--start", start);
    place("--end", end);
    fields.start.value = ClipRange.format(start);
    fields.end.value = ClipRange.format(end);
    const seconds = ClipRange.round(end - start);
    const full = seconds === ClipRange.longest ? " max" : "";
    length.textContent = `${seconds} s${full}`;
  }

  // Where the video is, or is about to go.
  function playhead() {
    return destination ?? YouTube.video().currentTime;
  }

  // The video's events come only about four times a second, so look at every
  // frame. Tabs in the background have none, where those events have to do.
  function draw() {
    if (YouTube.video() && !YouTube.adPlaying()) {
      update();
      place("--now", playhead());
    }
    frame = requestAnimationFrame(draw);
  }

  function open(now, videoDuration) {
    // The clip must not end after the video, not even by a fraction.
    const duration = Math.floor(videoDuration * 1000) / 1000;
    selection = {
      ...ClipRange.suggest(now, duration),
      duration,
      page: YouTube.page(),
      // After the end of the clip, this makes the preview start over at once.
      position: -Infinity,
      resume: now,
    };
    node.hidden = false;
    render();
    draw();
  }

  // Follow the playback position, and start over at the end of the clip.
  function update(event) {
    if (!selection) return;
    const { currentTime, seeking, paused } = YouTube.video();
    if (destination !== null && !seeking) return jump(destination);
    const { start, end, duration, position, resume } = selection;
    selection.position = currentTime;
    if (seeking || event?.type === "seeking") {
      // The preview sets the position before it jumps. This was the user.
      if (Math.abs(currentTime - position) > GAP) {
        selection.resume = currentTime;
        destination = null;
      }
      return;
    }
    // Everything since the last position was played.
    if (position < resume + GAP) {
      selection.resume = Math.max(resume, currentTime);
    }
    const last = Math.min(end, duration - MARGIN);
    // The user can still go past the end, to look for another one.
    if (!paused && position <= last && currentTime > last) jump(start);
  }

  function close() {
    cancelAnimationFrame(frame);
    selection = null;
    destination = null;
    node.hidden = true;
    clips.open = false;
  }

  // Close, and undo the jumps of the preview.
  function leave() {
    if (!selection) return;
    // The player can already be gone.
    if (YouTube.video()) {
      update();
      const { position, resume } = selection;
      if (Math.abs(position - resume) > GAP) jump(resume);
    }
    close();
  }

  return {
    node,
    open,
    update,
    moveHere,
    close,
    leave,
    get selection() {
      return selection;
    },
  };
}
// A list of the clips that expands on a click: those being made, those that
// failed and the latest finished ones. A badge on the button counts the first.
function createClips(button) {
  // The IDs of the clips being made.
  const making = new Set();

  const badge = element("span", { id: "ytclip-badge" });
  button.append(badge);
  // The clips being made, and those that failed until this has been seen.
  const unfinished = element("div");
  // Says that there are no clips, or why they could not be loaded.
  const note = element("div", { id: "ytclip-note" });
  const finished = element("div");
  const list = element(
    "details",
    { id: "ytclip-list", ontoggle: () => list.open || forget() },
    element(
      "summary",
      { title: "Recent clips", onmousedown: keepFocus, onclick: measure },
      icon("M6 15 12 9 18 15"),
    ),
    unfinished,
    note,
    finished,
  );

  function count() {
    badge.textContent = making.size || "";
  }

  // The stylesheet cannot know how much space there is to expand.
  function measure() {
    const { bottom } = list.getBoundingClientRect();
    list.style.setProperty("--space", `${bottom}px`);
  }

  function forget() {
    for (const row of unfinished.querySelectorAll(".ytclip-failed")) {
      row.remove();
    }
  }

  async function load() {
    let problem = "";
    try {
      const { jobs } = await ClipServer.request("GET", "/api/jobs?limit=100");
      // The server can finish a clip before this page notices.
      const others = jobs.filter(({ id }) => !making.has(id));
      const clips = others.filter(({ share_url }) => share_url);
      finished.replaceChildren(...clips.map(withLink));
    } catch ({ message }) {
      problem = message;
    }
    const empty = !list.querySelector(".ytclip-clip");
    note.textContent = problem || (empty ? "No clips yet" : "");
    note.classList.toggle("ytclip-failed", Boolean(problem));
  }

  const name = ({ title }) => title || "Untitled video";
  const range = ({ start_ms, end_ms }) =>
    [start_ms, end_ms].map((ms) => ClipRange.format(ms / 1000)).join("–");

  function describe(clip, title, ...more) {
    const times = element("span", { textContent: range(clip) });
    return element("div", { className: "ytclip-clip" }, title, times, ...more);
  }

  // A finished clip, whose link can be copied again.
  function withLink(clip) {
    const url = ClipServer.link(clip);
    const views = clip.views === 1 ? "1 view" : `${clip.views} views`;
    const title = `${name(clip)} (${views})`;
    const copy = action("Copy", {
      onclick() {
        GM_setClipboard(url);
        copy.textContent = "Copied";
        setTimeout(() => (copy.textContent = "Copy"), 2000);
      },
    });
    const remove = action("Delete", {
      async onclick() {
        const question = `Delete ${name(clip)} (${range(clip)})?`;
        if (!confirm(`${question} Its link will stop working.`)) return;
        try {
          await ClipServer.request("DELETE", `/api/jobs/${clip.id}`);
          row.remove();
        } catch (error) {
          alert(error.message);
        }
        load();
      },
    });
    const row = describe(clip, link(name(clip), url, { title }), copy, remove);
    return row;
  }

  // Add a clip without a link, and its progress or what went wrong.
  function add(clip, status) {
    const title = element("a", { textContent: name(clip) });
    const row = describe(clip, title, status);
    unfinished.prepend(row);
    note.textContent = "";
    return row;
  }

  function fail(clip, message) {
    const row = add(clip, element("div", { textContent: message }));
    row.classList.add("ytclip-failed");
    GM_notification({ title: "Clip failed", text: message });
  }

  // Show how a clip is made and copy its link. By then, the user can be doing
  // something else.
  async function follow(id, clip) {
    const progress = element("progress", { max: 100 });
    const row = add(clip, progress);
    making.add(id);
    count();
    try {
      const done = await ClipServer.finish(id, (n) => (progress.value = n));
      GM_setClipboard(ClipServer.link(done));
      GM_notification({ title: "Link copied", text: name(clip) });
      finished.prepend(withLink(done));
    } catch ({ message }) {
      fail(clip, message);
    }
    making.delete(id);
    row.remove();
    count();
  }

  return { list, load, follow, fail };
}
// The invite page and userscript communicate through the guide's DOM. Only
// this privileged script sees the API key returned by the server.
function setupInvite() {
  const guide = document.getElementById("ytclip-invite");
  const button = document.getElementById("ytclip-invite-activate");
  const status = document.getElementById("ytclip-invite-status");
  const success = document.getElementById("ytclip-invite-success");
  if (!guide || !button || !status || !success) return;
  const origin = ClipServer.validateOrigin(location.origin);
  const code = () => location.hash.slice(1);
  const valid = () => /^[a-f0-9]{64}$/i.test(code());
  let busy = false;

  function update() {
    if (busy) return;
    const configured = ClipServer.origin() === origin && Boolean(ClipServer.key());
    success.hidden = true;
    button.hidden = false;
    button.disabled = !valid();
    if (valid()) {
      status.textContent = "Click Activate invite to configure ytclip automatically.";
    } else if (code()) {
      status.textContent = "This invitation link is invalid. Request a new link from your administrator.";
    } else if (configured) {
      status.textContent = "ytclip is configured for this server.";
      button.hidden = true;
      success.hidden = false;
    } else {
      status.textContent = "Open the complete invitation link you received.";
    }
  }

  button.addEventListener("click", async (event) => {
    if (!event.isTrusted || busy || !valid()) return;
    if (
      ClipServer.key() &&
      !confirm(
        `Activate the invite from ${origin}? This replaces your existing ytclip API key and server settings. Save your old key from the userscript menu on YouTube first if you still need to manage its clips.`,
      )
    ) return;
    const invite = code();
    busy = true;
    button.disabled = true;
    status.textContent = "Activating your invitation…";
    try {
      await ClipServer.redeem(origin, invite);
    } catch (error) {
      const advice = error.status === 404 || error.status === 410
        ? "Request a new invitation from your administrator."
        : "Try again. If the invitation has been used, contact your administrator.";
      status.textContent = `${error.message}. ${advice}`;
      busy = false;
      if (code() !== invite) update();
      else button.disabled = !valid();
      return;
    }
    busy = false;
    if (code() !== invite) {
      update();
      return;
    }
    // Keep the fragment during installation so a refresh works. Once used,
    // remove it from this history entry when the browser permits it.
    try {
      history.replaceState(null, "", location.pathname + location.search);
    } catch {
      // The credentials are already saved; history cleanup is best effort.
    }
    status.textContent = "Invitation activated. Your API key has been saved.";
    button.hidden = true;
    success.hidden = false;
  });
  window.addEventListener("hashchange", update);
  status.hidden = false;
  guide.dataset.ytclipInvite = "1";
  update();
}
// One button in YouTube's player. It opens a trimmer with some seconds around
// the current moment, which can be adjusted before they become a clip. Another
// click closes it again.
(() => {
  if (location.pathname === "/invite" && location.hostname !== "www.youtube.com") {
    setupInvite();
    return;
  }
  // Whether the server is being asked for a clip.
  let asking = false;

  const scissors =
    "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" +
    "M8.5 8.5 20 20M8.5 15.5 20 4";
  const button = action(icon(scissors), {
    id: "ytclip-button",
    className: YouTube.buttonClass,
    title: "Clip (x)",
    // Without this, the number on it would be its name.
    ariaLabel: "Clip (x)",
    onclick: () => (trimmer.selection ? trimmer.leave() : clip()),
  });
  const clips = createClips(button);
  const trimmer = createTrimmer(
    clips.list,
    action("Clip", {
      id: "ytclip-clip-button",
      title: "Clip (x)",
      onclick: clip,
    }),
    action("Cancel", { title: "Cancel (Esc)", onclick: () => trimmer.leave() }),
  );
  // Why the server refused a clip, which can be tried again.
  const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
  // Above the bar, which stays where it is when this appears.
  clips.list.after(refusal);
  const bubble = element("div", { id: "ytclip-bubble" }, trimmer.node);

  // Moving a node that is already in place would interrupt clicks on it.
  function place(node, parent, method) {
    if (node.parentElement !== parent) parent[method](node);
  }

  // Follow the page and the video.
  function update(event) {
    const page = YouTube.page();
    const video = page && YouTube.video();
    // Neither ads nor livestreams can be clipped.
    const playable = Number.isFinite(video?.duration) && !YouTube.adPlaying();
    // Only this element and its children are visible in fullscreen.
    const { fullscreenElement } = document;
    place(bubble, fullscreenElement ?? document.body, "append");
    place(button, YouTube.controls() ?? bubble, "prepend");
    button.hidden = !video;
    button.disabled = !playable || asking;
    // Inert nodes let clicks through to the video, so not the whole trimmer.
    for (const part of trimmer.node.children) part.inert = button.disabled;
    if (trimmer.selection?.page !== page) trimmer.close();
    if (playable) trimmer.update(event);
  }

  function clip() {
    update();
    if (button.disabled) return;
    // The address changes before the video, so this can still be the old one.
    const { duration } = YouTube.video();
    if (Math.abs(duration - trimmer.selection?.duration) > 1) trimmer.close();
    if (trimmer.selection) finish();
    else open();
  }

  function open() {
    // The video goes on while a dialog asks for the key.
    const { currentTime, duration } = YouTube.video();
    if (!hasKey()) return;
    refusal.textContent = "";
    trimmer.open(currentTime, duration);
    clips.load();
    ClipServer.prepare(location.href).catch(refuse);
  }

  // Ask the server for the clip. The trimmer stays open until it accepts.
  async function finish() {
    if (!hasKey()) return;
    const { start, end } = trimmer.selection;
    const clip = {
      url: location.href,
      title: YouTube.title(),
      mode: "video",
      start_ms: Math.round(start * 1000),
      end_ms: Math.round(end * 1000),
    };
    asking = true;
    update();
    try {
      clips.follow(await ClipServer.create(clip), clip);
      trimmer.leave();
    } catch (error) {
      if (trimmer.selection) refuse(error);
      // The user has left the video in the meantime.
      else clips.fail(clip, error.message);
    }
    asking = false;
    update();
  }

  function refuse({ message }) {
    refusal.textContent = message;
  }

  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const origin = ClipServer.origin();
    const key = prompt(
      `API key for ${origin} (stored privately by your userscript manager)`,
      ClipServer.key(),
    );
    if (key === null) return;
    if (origin !== ClipServer.origin()) {
      alert("The clip server changed while this dialog was open. Set the API key again.");
      return;
    }
    ClipServer.setKey(key);
  }

  function hasKey() {
    if (!ClipServer.key()) setKey();
    return Boolean(ClipServer.key());
  }

  function setServer() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      ClipServer.origin(),
    );
    if (server === null) return;
    try {
      ClipServer.setOrigin(server);
    } catch (error) {
      alert(error.message);
    }
  }

  // Like YouTube's own shortcuts, these work everywhere except while typing.
  function shortcut(event) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
    // Look inside other extensions' components too.
    const [target] = event.composedPath();
    if (target.isContentEditable) return;
    if (target.matches("input, textarea, select")) return;
    const key = event.key.toLowerCase();
    if (key === "x") clip();
    if (key === "escape") trimmer.leave();
    if (key === "s" && !button.disabled) trimmer.moveHere("start");
    if (key === "e" && !button.disabled) trimmer.moveHere("end");
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  document.head.append(element("style", { textContent: ClipStyles }));
  document.addEventListener("keydown", shortcut);
  document.addEventListener("fullscreenchange", update);
  YouTube.onChange(update);
  // Leave the place above the button when that scrolls away, or when an error
  // would not fit there. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      bubble.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-240px 0px 0px" },
  ).observe(button);
  update();
})();
