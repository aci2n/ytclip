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
// Everything that depends on YouTube's pages. When YouTube changes, fix it here.
const YouTube = {
  player: {
    watch: "#movie_player",
    shorts: "#shorts-player",
  },
  adClass: "ad-showing",
  // Groups of buttons in the watch player's control bar, best first.
  buttonGroups: [".ytp-right-controls-left", ".ytp-right-controls"],
  progressBar: ".ytp-progress-bar",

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

  // The bar under the watch player's video that shows the playback position.
  timeline() {
    return document.querySelector(`${this.player.watch} ${this.progressBar}`);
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
  key: () => GM_getValue("key", ""),
  setKey: (key) => GM_setValue("key", key.trim()),

  origin: () => GM_getValue("server", "https://ytclip.i2n.duckdns.org"),
  setOrigin(value) {
    const url = new URL(value.trim());
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const secure =
      url.protocol === "https:" || (url.protocol === "http:" && loopback);
    if (!secure || url.href !== `${url.origin}/`) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    if (url.origin === this.origin()) return;
    // Clear the key first: other tabs must not send it to the new server.
    this.setKey("");
    GM_setValue("server", url.origin);
  },

  request(method, path, data) {
    return new Promise((resolve, reject) => {
      const key = this.key();
      if (!key) throw Error("An API key is required");
      GM_xmlhttpRequest({
        method,
        url: this.origin() + path,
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
          if (status === 401 && key === this.key()) this.setKey("");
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

  // Make a clip and return its link once it can be opened.
  async clip(details, onProgress) {
    const { id } = await this.request("POST", "/api/jobs", details);
    let delay = 1000;
    while (true) {
      await new Promise((resolve) => setTimeout(resolve, delay));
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
      if (job.state === "completed") return this.origin() + job.share_url;
      if (job.progress != null) onProgress(job.progress);
    }
  },
};
if (typeof module !== "undefined") module.exports = ClipServer;
// IDs outrank YouTube's own rules, whichever load first.
const ClipStyles = `
  #ytclip-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: top;
    anchor-name: --ytclip;
  }

  #ytclip-button:disabled {
    opacity: 0.4;
  }

  #ytclip-button svg {
    width: 24px;
    height: 24px;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
  }

  #ytclip-button[hidden],
  #ytclip-range[hidden],
  #ytclip-rows:empty {
    display: none;
  }

  /* Above the colors of YouTube's timeline and below its handle. */
  #ytclip-range {
    position: absolute;
    top: 0;
    z-index: 42;
    min-width: 3px;
    height: 100%;
    background: #3ea6ff;
    pointer-events: none;
  }

  /* Above the button, or in the corner without it or once it scrolls away. */
  #ytclip-rows {
    position: fixed;
    right: 16px;
    bottom: 20px;
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 0px) + 20px);
    position-try-fallbacks: --ytclip-corner;
    position-visibility: always;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
    color: #f1f1f1;
    font: 14px Roboto, Arial, sans-serif;
    pointer-events: none;
  }

  @position-try --ytclip-corner {
    right: 16px;
    bottom: 20px;
  }

  #ytclip-rows > * {
    pointer-events: auto;
  }

  #ytclip-rows > #ytclip-button {
    order: 1;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: inherit;
    cursor: pointer;
  }

  .ytclip-row {
    display: flex;
    align-items: center;
    gap: 4px;
    box-sizing: border-box;
    min-height: 40px;
    max-width: 400px;
    padding: 6px 16px;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
  }

  .ytclip-row [role="timer"] {
    min-width: 36px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .ytclip-row button,
  .ytclip-row a {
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

  .ytclip-row a {
    color: #3ea6ff;
  }

  .ytclip-row > :last-child {
    margin-right: -10px;
  }

  .ytclip-row button:hover,
  .ytclip-row a:hover {
    background: rgb(255 255 255 / 15%);
  }

  .ytclip-row [role="timer"] + button {
    background: #f1f1f1;
    color: #0f0f0f;
    font-weight: 500;
  }

  .ytclip-row [role="timer"] + button:hover {
    background: #d9d9d9;
  }
`;
// One button in YouTube's player. The first click starts a clip at the playback
// position and the second one ends it, so YouTube's own controls choose the times.
(() => {
  // The longest clip that the server accepts, in seconds.
  const MAX_LENGTH = 120;
  // How long results stay on screen, in milliseconds.
  const RESULT_TIME = 8000;

  // The clip that has started but not ended, with its times in seconds.
  let selection = null;

  function element(tag, properties, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    node.append(...children);
    return node;
  }

  function action(textContent, onclick) {
    return element("button", {
      type: "button",
      textContent,
      onclick,
      // Without the focus, the space bar still plays and pauses the video.
      onmousedown: (event) => event.preventDefault(),
    });
  }

  function scissors() {
    const svg = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(svg, "svg");
    const path = document.createElementNS(svg, "path");
    const handles =
      "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z";
    const blades = "M8.5 8.5 20 20M8.5 15.5 20 4";
    icon.setAttribute("viewBox", "0 0 24 24");
    path.setAttribute("d", handles + blades);
    icon.append(path);
    return icon;
  }

  const button = action("", () => clip("video"));
  button.id = "ytclip-button";
  button.className = "ytp-button";
  button.title = "Clip (x)";
  button.append(scissors());
  // Shows the selection on YouTube's timeline.
  const range = element("div", { id: "ytclip-range", hidden: true });
  // Shows the selection and the clips being made, with a row for each.
  const rows = element("div", { id: "ytclip-rows", role: "status" });

  function addRow(...children) {
    const row = element("div", { className: "ytclip-row" }, ...children);
    rows.append(row);
    return row;
  }

  // Remove a result or an error once the user has had time to see it.
  function expire(row) {
    if (document.hidden) {
      const seen = () => expire(row);
      document.addEventListener("visibilitychange", seen, { once: true });
    } else {
      setTimeout(() => row.remove(), RESULT_TIME);
    }
  }

  function formatLength(seconds) {
    const rest = String(Math.floor(seconds % 60)).padStart(2, "0");
    return `${Math.floor(seconds / 60)}:${rest}`;
  }

  // Moving a node that is already in place would interrupt clicks on it.
  function place(node, parent, method) {
    if (parent && node.parentElement !== parent) parent[method](node);
  }

  // Follow the page and the playback position.
  function update() {
    const page = YouTube.page();
    const video = page && YouTube.video();
    // Neither ads nor livestreams can be clipped.
    const playable = Number.isFinite(video?.duration) && !YouTube.adPlaying();
    // Only this element and its children are visible in fullscreen.
    place(rows, document.fullscreenElement ?? document.body, "append");
    place(button, YouTube.controls() ?? rows, "prepend");
    place(range, YouTube.timeline(), "append");
    button.hidden = !video;
    button.disabled = !playable;
    if (selection && selection.page !== page) cancel();
    if (!selection || !playable) return;

    const { start, timer } = selection;
    const { currentTime, duration } = video;
    const length = Math.max(0, Math.min(currentTime - start, MAX_LENGTH));
    const full = length === MAX_LENGTH ? " max" : "";
    selection.length = length;
    timer.textContent = formatLength(length) + full;
    range.style.left = `${(100 * start) / duration}%`;
    range.style.width = `${(100 * length) / duration}%`;
  }

  function clip(mode) {
    update();
    if (selection?.length >= 1) finish(mode);
    // There is nothing to clip yet, so start here instead.
    else if (!button.disabled) begin();
  }

  function begin() {
    const { currentTime, duration } = YouTube.video();
    if (!hasKey()) return;
    cancel();
    const timer = element("span", { role: "timer" });
    const row = addRow(
      timer,
      action("Clip", () => clip("video")),
      action("Audio only", () => clip("audio")),
      action("Cancel", cancel),
    );
    selection = {
      page: YouTube.page(),
      start: currentTime,
      length: 0,
      duration,
      timer,
      row,
    };
    range.hidden = false;
    update();
    ClipServer.prepare(location.href).catch(({ message }) => {
      expire(addRow(message));
    });
  }

  function cancel() {
    selection?.row.remove();
    selection = null;
    range.hidden = true;
  }

  async function finish(mode) {
    if (!hasKey()) return;
    const { start, length, duration } = selection;
    cancel();
    // Whole seconds, with the moments of both clicks inside the clip.
    const first = Math.floor(start);
    const last = Math.min(
      Math.ceil(start + length),
      first + MAX_LENGTH,
      duration,
    );
    const row = addRow("Clipping…");
    try {
      const link = await ClipServer.clip(
        {
          url: location.href,
          title: YouTube.title(),
          mode,
          start_ms: first * 1000,
          end_ms: Math.floor(last * 1000),
        },
        (progress) => row.replaceChildren(`Clipping ${progress.toFixed(0)}%`),
      );
      GM_setClipboard(link);
      const open = element("a", {
        href: link,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: "Open",
      });
      row.replaceChildren("Link copied", open);
    } catch (error) {
      row.replaceChildren(error.message);
    }
    expire(row);
  }

  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const key = prompt(
      "API key (stored privately by your userscript manager)",
      ClipServer.key(),
    );
    if (key !== null) ClipServer.setKey(key);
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

  // Like YouTube's own shortcuts, X works everywhere except while typing.
  function shortcut(event) {
    const { target } = event;
    if (!["x", "X"].includes(event.key) || event.repeat) return;
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (target.isContentEditable) return;
    if (target.matches("input, textarea, select")) return;
    clip("video");
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  document.head.append(element("style", { textContent: ClipStyles }));
  document.addEventListener("keydown", shortcut);
  document.addEventListener("fullscreenchange", update);
  YouTube.onChange(update);
  update();
})();
