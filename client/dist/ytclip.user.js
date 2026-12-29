// ==UserScript==
// @name         YouTube clipper
// @namespace    ytclip
// @version      0.12.0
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
// @grant        GM_openInTab
// @sandbox      DOM
// @inject-into  content
// @connect      ytclip.i2n.duckdns.org
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==

"use strict";
{
// Everything that depends on YouTube's pages. Fix it here when they change.
const WATCH_PLAYER = "#movie_player";
const SHORTS_PLAYER = "#shorts-player";
const AD_CLASS = "ad-showing";
// Groups of buttons in the watch player's control bar, best first.
const BUTTON_GROUPS = [".ytp-right-controls-left", ".ytp-right-controls"];
const BUTTON_CLASS = "ytp-button";

// Identifies the video of a watch or Shorts page. Empty elsewhere.
function currentPage() {
  const url = new URL(location.href);
  if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
  if (url.pathname.startsWith("/shorts/")) return url.pathname;
  return "";
}

// YouTube can keep the hidden watch player around while showing a Short.
function playerSelector() {
  const shorts = currentPage().startsWith("/shorts/");
  return shorts ? SHORTS_PLAYER : WATCH_PLAYER;
}

// Without a known player, this is the largest video on the page.
function findVideo() {
  const known = document.querySelector(`${playerSelector()} video`);
  if (known) return known;
  const area = (video) => {
    const { width, height } = video.getBoundingClientRect();
    return width * height;
  };
  const [largest] = [...document.querySelectorAll("video")]
    .filter((video) => area(video) > 0)
    .sort((a, b) => area(b) - area(a));
  return largest ?? null;
}

// The video with its controls, or only the video in an unknown player.
function findPlayer() {
  const video = findVideo();
  return video?.closest(playerSelector()) ?? video;
}

// Ads play in the same element as the video, with their own times.
function adPlaying() {
  return Boolean(document.querySelector(`${playerSelector()}.${AD_CLASS}`));
}

// The title without the notification count and the name of the site.
function videoTitle() {
  return document.title.replace(/^\(\d+\+?\) /, "").replace(/ - YouTube$/, "");
}

// The place for a button in the watch player's control bar, if it is visible.
function findControls() {
  if (!currentPage().startsWith("watch:")) return null;
  const groups = BUTTON_GROUPS.map((group) =>
    document.querySelector(`${WATCH_PLAYER} ${group}`),
  );
  return groups.find((group) => group?.getClientRects().length > 0) ?? null;
}

// YouTube changes videos without loading the page. A new video loading is a
// second sign, in case YouTube's own event goes away. Media events do not
// bubble, so capture them.
function onVideoChange(callback) {
  document.addEventListener("yt-navigate-finish", callback);
  for (const type of ["loadedmetadata", "seeking", "timeupdate"]) {
    document.addEventListener(type, callback, true);
  }
}
// The clip server and this device's API key for it, which come from an invite.
// Both are kept by the userscript manager, and stored together so that changes
// in different tabs cannot associate one server's key with another origin.
function getCredentials() {
  return GM_getValue("credentials", { origin: "", key: "" });
}

function getKey() {
  return getCredentials().key;
}

function getServer() {
  return getCredentials().origin;
}

function validateOrigin(value) {
  const { protocol, hostname, origin, href } = new URL(value.trim());
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  const secure = protocol === "https:" || (protocol === "http:" && loopback);
  if (!secure || href !== `${origin}/`) {
    throw Error("Use an HTTPS origin, or HTTP on loopback");
  }
  return origin;
}

// The key for an invite, saved before the server knows it. If its answer gets
// lost, activating the invite again sends the same key, even after a reload. It
// stays saved, so that opening a used invite again does no harm.
function inviteKey(origin, code) {
  const pending = GM_getValue("invite", null);
  if (pending?.origin === origin && pending.code === code) return pending.key;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = [...bytes]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  GM_setValue("invite", { origin, code, key });
  return key;
}

// An error with the HTTP status and the reason that the server gave, if any.
function serverError(status, reason) {
  const message =
    typeof reason === "string" ? reason : `Server error (HTTP ${status})`;
  return Object.assign(Error(message), { status });
}

// Send JSON and return the status and body of the answer, whatever they are.
function send({ headers, data, ...details }) {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      ...details,
      headers: { "Content-Type": "application/json", ...headers },
      data: data && JSON.stringify(data),
      timeout: 15000,
      onload: ({ status, responseText }) => {
        let body;
        try {
          body = JSON.parse(responseText);
        } catch {
          // Proxies and routing errors do not always return JSON.
        }
        resolve({ status, body });
      },
      onerror: () => reject(Error("Network error")),
      ontimeout: () => reject(Error("Request timed out")),
    });
  });
}

// Register a new key with an invite, without sending the existing one. Replace
// that only after the server has accepted the new one.
async function redeemInvite(origin, code) {
  origin = validateOrigin(origin);
  const key = inviteKey(origin, code);
  const { status, body } = await send({
    method: "POST",
    url: origin + "/api/invites/redeem",
    data: { code, key },
    anonymous: true,
  });
  if (status !== 201) throw serverError(status, body?.error);
  GM_setValue("credentials", { origin, key });
}

const NO_KEY = "Open an invite link to set up ytclip";

async function request(method, path, data) {
  const { origin, key } = getCredentials();
  if (!key) throw serverError(401, NO_KEY);
  const { status, body } = await send({
    method,
    url: origin + path,
    headers: { Authorization: `Bearer ${key}` },
    data,
  });
  if (status < 400 && body) return body;
  if (status !== 401) throw serverError(status, body?.error);
  // Forget a rejected key, unless it was replaced in the meantime.
  const current = getCredentials();
  if (key === current.key && origin === current.origin) {
    GM_setValue("credentials", { origin, key: "" });
  }
  throw serverError(status, NO_KEY);
}

// The latest clips of the account, including those that are not finished.
async function listClips() {
  const { jobs } = await request("GET", "/api/jobs?limit=100");
  return jobs;
}

// Only the IDs and the progress of the clips that are not finished.
async function listPending() {
  const { jobs } = await request("GET", "/api/jobs/pending");
  return jobs;
}

// A link that lets another device use this account.
async function createDeviceLink() {
  const { url } = await request("POST", "/api/invites");
  return url;
}

function deleteClip(id) {
  return request("DELETE", `/api/jobs/${id}`);
}

// The share page of a clip, which also tells while the clip is being made.
function shareLink({ share_url }) {
  return getServer() + share_url;
}

// Let the server look a video up before it is clipped, which saves time. Clips
// work without this, so the only failure that matters is a rejected key.
async function prepareClip(url) {
  try {
    await request("POST", "/api/lookups", { url });
  } catch (error) {
    if (error.status === 401) throw error;
  }
}

// Ask for a clip. The server can refuse it, for example because of a quota.
function requestClip(details) {
  return request("POST", "/api/jobs", details);
}

// Keeps the clips up to date, with one request at a time, so an answer is never
// older than the one before. While clips are unfinished, this asks for their
// progress every second, and for the whole list only when others are.
//
// `show` gets the whole list and `advance` the progress. `fail` gets an error, and
// whether this has given up. Otherwise it tries again, less and less often.
function followClips({ show, advance, fail }) {
  // The IDs of the unfinished clips.
  let pending = new Set();
  // Whether the whole list is needed since the last request.
  let asked = false;
  let running = false;
  let wake;

  // The answers about progress have no states, and only these clips.
  const unfinished = ({ state }) => state !== "completed" && state !== "failed";

  async function run() {
    let whole;
    let delay;
    while (asked || pending.size) {
      if (asked) {
        whole = true;
        delay = 1000;
        asked = false;
      }
      try {
        const jobs = await (whole ? listClips() : listPending());
        // Something has changed since this was requested.
        if (asked) continue;
        const ids = new Set(jobs.filter(unfinished).map(({ id }) => id));
        if (whole) {
          pending = ids;
          show(jobs);
        } else if (pending.symmetricDifference(ids).size) {
          whole = true;
          continue;
        } else advance(jobs);
        whole = false;
        delay = 1000;
      } catch (error) {
        if (asked) continue;
        // What was missed can be more than progress.
        whole = true;
        delay *= 2;
        const refused = error.status < 500 && error.status !== 429;
        if (refused || delay > 60000) pending.clear();
        fail(error, !pending.size);
      }
      await new Promise((resolve) => {
        wake = resolve;
        setTimeout(resolve, delay);
      });
    }
    running = false;
  }

  // Get the whole list now, for example because this clip was accepted.
  return function refresh(id) {
    if (id) pending.add(id);
    asked = true;
    wake?.();
    if (running) return;
    running = true;
    run();
  };
}
// The part of a video to clip, as { start, end } in seconds. Times are precise
// to a millisecond, like the server's.

// The longest clip that the server accepts.
// Keep in sync with max_clip_ms in server/src/config.rs.
const LONGEST = 120;
// The length of the clip to suggest, and how much of it is before the current
// moment. People react after they have seen something.
const SUGGESTED = 30;
const BEFORE = 20;
// How much of the video to show around a selection. On the whole timeline of a
// long video, a clip would only be a few pixels wide.
const VISIBLE = 150;

function clamp(time, first, last) {
  return Math.max(first, Math.min(time, last));
}

function roundTime(time) {
  return Math.round(time * 1000) / 1000;
}

// Whole seconds around the current one.
function suggestRange(now, duration) {
  const last = Math.floor(duration);
  const start = clamp(Math.round(now - BEFORE), 0, last - SUGGESTED);
  return { start, end: Math.min(start + SUGGESTED, last) };
}

// The first and last time for one end while the other one stays in place.
function edgeLimits({ start, end }, edge, duration) {
  return edge === "start"
    ? [Math.max(0, end - LONGEST), end - 1]
    : [start + 1, Math.min(start + LONGEST, duration)];
}

// Move one end to any time. If the clip would become too short or too long, the
// other end follows and keeps its distance.
function moveEdge({ start, end }, edge, time, duration) {
  const [first, last] = edge === "start" ? [0, duration - 1] : [1, duration];
  const at = roundTime(clamp(time, first, last));
  const moved = { start, end, [edge]: at };
  const length = roundTime(moved.end - moved.start);
  if (length >= 1 && length <= LONGEST) return moved;
  return edge === "start"
    ? { start: at, end: Math.min(roundTime(at + end - start), duration) }
    : { start: Math.max(0, roundTime(at - end + start)), end: at };
}

// The part of the video to show, with the selection in the middle. Keep the
// current one until an end reaches its edge: handles should not move alone.
function viewAround({ start, end }, duration, current) {
  const last = Math.ceil(duration);
  if (current) {
    const { from, to } = current;
    const before = start > from || from === 0;
    const after = end < to || to === last;
    if (before && after) return current;
  }
  const length = Math.min(VISIBLE, last);
  const centered = Math.round((start + end - length) / 2);
  const from = clamp(centered, 0, last - length);
  return { from, to: from + length };
}

// Seconds from text such as 1:23, 1:23.5, 1:02:03 or 83. Otherwise NaN.
function parseTime(text) {
  const parts = text.trim().replace(",", ".").split(":");
  const numbers = parts.every((part) => /^\d+(\.\d+)?$/.test(part));
  if (!numbers || parts.length > 3) return NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function formatTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const units = [Math.floor(ms / 60000) % 60, (ms % 60000) / 1000];
  if (ms >= 3600000) units.unshift(Math.floor(ms / 3600000));
  // All but the first have two digits before any decimals.
  const pad = (unit, i) => (i > 0 && unit < 10 ? `0${unit}` : `${unit}`);
  return units.map(pad).join(":");
}
// IDs outrank YouTube's own rules, whichever load first.
const STYLES = `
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
  #ytclip-problem:empty,
  #ytclip-problem:not(:empty) ~ #ytclip-empty,
  #ytclip-list:has(.ytclip-clip) #ytclip-empty,
  #ytclip-refusal:empty {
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

  /* Above the button. Firefox does not find it in the corner in fullscreen, so
     the defaults are its place there. */
  #ytclip-trimmer {
    inset: auto 16px 80px max(16px, 100% - 496px);
    /* Only the default anchor is followed while the page scrolls. */
    position-anchor: --ytclip;
    position-visibility: always;
    left: max(16px, anchor(right, calc(100% - 16px)) - 480px);
    right: anchor(right, 16px);
    bottom: calc(anchor(top, 68px) + 20px);
    box-sizing: border-box;
    width: auto;
    margin: 0;
    padding: 0 16px 16px;
    overflow: clip;
    border: 0;
    border-radius: 20px;
    background: rgb(28 28 28 / 90%);
    color: #f1f1f1;
    color-scheme: dark;
    font: 14px Roboto, Arial, sans-serif;
  }

  #ytclip-trimmer.ytclip-corner {
    left: max(16px, 100% - 496px);
    right: 16px;
    bottom: 20px;
  }

  /* Without YouTube's controls, in the corner. */
  #ytclip-button.ytclip-alone {
    position: fixed;
    right: 16px;
    bottom: 20px;
    z-index: 9999;
    width: 48px;
    height: 48px;
    border: 0;
    border-radius: 50%;
    background: #212121;
    color: #f1f1f1;
    cursor: pointer;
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

  #ytclip-problem,
  #ytclip-empty {
    padding: 8px 0;
  }

  .ytclip-clip {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
  }

  /* Clips that have finished since the user last saw the list glow once. */
  .ytclip-new {
    border-radius: 6px;
    animation: ytclip-glow 1.5s ease-out;
  }

  @keyframes ytclip-glow {
    from {
      background: rgb(62 166 255 / 40%);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .ytclip-new {
      animation: none;
    }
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

  .ytclip-failed,
  #ytclip-problem,
  #ytclip-refusal {
    color: #ff8a80;
  }

  .ytclip-failed {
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
    left: -16px;
  }

  .ytclip-end::before {
    right: -16px;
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

  #ytclip-preview {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-right: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  #ytclip-preview svg {
    width: 16px;
    height: 16px;
    fill: currentColor;
  }

  #ytclip-trimmer button {
    flex: none;
    padding: 6px 10px;
    border: 0;
    border-radius: 14px;
    background: none;
    color: inherit;
    font: inherit;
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

// Drawn on a grid of 24 by 24.
function icon(path) {
  const svg = "http://www.w3.org/2000/svg";
  const node = document.createElementNS(svg, "svg");
  const shape = document.createElementNS(svg, "path");
  node.setAttribute("viewBox", "0 0 24 24");
  shape.setAttribute("d", path);
  node.append(shape);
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

// A button whose clicks do that.
function action(properties, ...children) {
  return element(
    "button",
    { type: "button", onmousedown: keepFocus, ...properties },
    ...children,
  );
}
// Plays a selection in YouTube's player, where the user can play, pause and
// seek at the same time.

// How much to play after the end of the selection has moved, in seconds.
const LEAD = 3;
// YouTube plays the next video at the end of one. Pause before that, with time
// for two updates of the playback position.
const MARGIN = 0.5;
// Tolerance when distinguishing the user's seeks from preview seeks.
const GAP = 0.5;

// The selection is { start, end, page, duration }. Its start and end can still
// change.
function createPreview(selection) {
  const video = findVideo();
  // Where the video is, as far as this knows. After the end of the selection,
  // this position pauses the video at once.
  let position = -Infinity;
  // Where to go once the video has finished seeking.
  let destination = null;
  // Whether to play the video after something was dragged.
  let resume = false;

  // Whether the player still shows this video. The address changes before the
  // video, and ads play in the same element.
  function matches() {
    const difference = video.duration - selection.duration;
    return (
      currentPage() === selection.page &&
      findVideo() === video &&
      Math.abs(difference) < 1 &&
      !adPlaying()
    );
  }

  // Where the video is, or is about to go.
  function playhead() {
    return destination ?? video.currentTime;
  }

  function play() {
    // This fails if the video is paused again before it could start.
    video.play().catch(() => {});
  }

  function toggle() {
    if (video.paused) play();
    else video.pause();
  }

  function jump(time) {
    if (matches()) {
      position = Math.min(time, selection.duration - 2 * MARGIN);
      video.currentTime = position;
    }
    destination = null;
  }

  // Frames only appear once the video has finished seeking, so let it.
  function seek(time) {
    if (video.seeking) destination = time;
    else jump(time);
  }

  // Play the selection from its start.
  function start() {
    seek(selection.start);
    play();
  }

  // Pause for as long as something is dragged, to show the frame at each time.
  function hold() {
    resume = !video.paused;
    video.pause();
  }

  function release() {
    if (resume) play();
  }

  // Go to the end that has changed. If the video is playing, let the user hear
  // what leads to it.
  function show(edge) {
    const lead = edge === "end" && !video.paused ? LEAD : 0;
    seek(Math.max(selection.start, selection[edge] - lead));
  }

  // Follow the video, and pause it at the end of the selection.
  function update(event) {
    if (!matches()) return;
    const { currentTime, seeking } = video;
    if (destination !== null && !seeking) return jump(destination);
    const before = position;
    position = currentTime;
    if (seeking || event?.type === "seeking") {
      // The preview sets the position before it jumps. This was the user.
      if (Math.abs(currentTime - before) > GAP) destination = null;
      return;
    }
    // The user can still play on from there, to look for another end.
    const last = Math.min(selection.end, selection.duration - MARGIN);
    if (before < last && currentTime >= last) video.pause();
  }

  return {
    matches,
    playhead,
    toggle,
    seek,
    start,
    hold,
    release,
    show,
    update,
  };
}
// Chooses the part of the video to clip, by dragging the ends of a bar or by
// typing times, and plays it meanwhile.

// How far the arrow keys seek, in seconds. This is the same as YouTube's.
const SEEK = 5;

// Other nodes can be above the bar, and other buttons next to the times. The
// last function handles letters and returns whether it knows them.
function createTrimmer(above, buttons, press) {
  // While open, the chosen start and end, the page and duration of the video,
  // the view of it in the bar, and whether something there is held.
  let selection = null;
  let preview = null;

  const track = element(
    "div",
    { id: "ytclip-track", onmousedown: keepFocus },
    element("div", { id: "ytclip-selected" }),
    element("div", { id: "ytclip-playhead" }),
  );
  draggable(track, {
    take({ offsetX }) {
      const time = selection.view.from + offsetX * secondsPerPixel();
      preview.seek(time);
      return time;
    },
    move: (time) => preview.seek(time),
  });
  const fields = { start: field("start", "S"), end: field("end", "E") };
  const length = element("span");
  const playButton = action(
    { id: "ytclip-preview", title: "Preview (P)", onclick: play },
    icon("M7 5v14l11-7z"),
    length,
  );
  const node = element(
    "div",
    { id: "ytclip-trimmer", popover: "manual" },
    ...above,
    element("div", { id: "ytclip-bar" }, track, handle("start"), handle("end")),
    element(
      "div",
      { id: "ytclip-times" },
      fields.start,
      "–",
      fields.end,
      playButton,
      ...buttons,
    ),
  );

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
        "Shift with Left and Right moves the video by 5 seconds. " +
        `${key} moves the ${edge} to the playback position, with Shift exactly`,
      onchange() {
        // A video that was left behind can still have a time half typed.
        if (!selection) return;
        const time = parseTime(node.value);
        if (!Number.isNaN(time)) move(edge, time);
        render();
      },
      onkeydown(event) {
        // In fullscreen, YouTube's player around this has its own shortcuts.
        event.stopPropagation();
        // The browser has its own, for example to select text.
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
        if (direction) {
          event.preventDefault();
          node.onchange();
          const step = event.shiftKey ? 0.1 : 1;
          slide(edge, selection[edge] + direction * step);
        }
        const side = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (side && event.shiftKey) {
          // Without Shift, they move the cursor.
          event.preventDefault();
          const time = preview.playhead() + side * SEEK;
          preview.seek(clamp(time, 0, selection.duration));
        }
        if (event.key === " ") {
          // Times have no spaces, so this does the same as everywhere else.
          event.preventDefault();
          if (!event.repeat) preview.toggle();
        }
        // Times have no letters either.
        if (press(event)) event.preventDefault();
        if (event.key === "Escape") render();
        if (["Enter", "Escape"].includes(event.key)) node.blur();
      },
    });
    return node;
  }

  // Let the pointer take something on the bar and move it to other times.
  function draggable(node, { take, move, drop }) {
    node.onpointerdown = (down) => {
      if (down.button !== 0) return;
      // This also takes over a time that is still being typed.
      keepFocus(down);
      preview.hold();
      selection.held = true;
      const taken = take(down);
      node.setPointerCapture(down.pointerId);
      node.onpointermove = ({ clientX }) => {
        if (!selection || clientX === down.clientX) return;
        const { from, to } = selection.view;
        const time = taken + (clientX - down.clientX) * secondsPerPixel();
        move(clamp(time, from, to));
      };
      node.onlostpointercapture = () => {
        node.onpointermove = null;
        if (!selection) return;
        selection.held = false;
        preview.release();
        drop?.();
      };
    };
  }

  // Move one end as far as the other one allows.
  function slide(edge, time) {
    const limits = edgeLimits(selection, edge, selection.duration);
    move(edge, clamp(time, ...limits));
  }

  // Move one end anywhere. The other one can follow.
  function move(edge, time) {
    if (time === selection[edge]) return;
    const moved = moveEdge(selection, edge, time, selection.duration);
    Object.assign(selection, moved);
    show(edge);
  }

  // Move one end to the playback position, exactly or to a whole second with
  // that moment in the clip.
  function moveHere(edge, exactly) {
    if (!selection) return;
    const round = edge === "start" ? Math.floor : Math.ceil;
    const now = preview.playhead();
    const time = exactly ? now : round(now);
    // The other end can still be half typed. This can move the video.
    fields[edge === "start" ? "end" : "start"].onchange();
    move(edge, time);
  }

  // Play the clip from its start.
  function play() {
    if (!selection) return;
    // Only the field with the focus can be half typed.
    const focused = (field) => field === document.activeElement;
    Object.values(fields).find(focused)?.onchange();
    preview.start();
  }

  function show(edge) {
    preview.show(edge);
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
    if (!held) selection.view = viewAround(selection, duration, view);
    place("--start", start);
    place("--end", end);
    fields.start.value = formatTime(start);
    fields.end.value = formatTime(end);
    const seconds = roundTime(end - start);
    length.textContent = `${seconds} s${seconds === LONGEST ? " max" : ""}`;
    // The length alone would be its name.
    playButton.ariaLabel = `Preview, ${length.textContent}`;
  }

  function open(now, videoDuration) {
    // The clip must not end after the video, not even by a fraction.
    const duration = Math.floor(videoDuration * 1000) / 1000;
    const page = currentPage();
    selection = { ...suggestRange(now, duration), page, duration };
    preview = createPreview(selection);
    render();
  }

  // Follow the video.
  function update(event) {
    if (!preview?.matches()) return;
    preview.update(event);
    place("--now", preview.playhead());
  }

  function close() {
    selection = null;
    preview = null;
    // Firefox would keep the focus in a hidden field and type the next key there.
    if (node.contains(document.activeElement)) document.activeElement.blur();
  }

  return {
    node,
    open,
    update,
    moveHere,
    play,
    close,
    // Whether the selection belongs to the video in the player.
    matches: () => Boolean(preview?.matches()),
    get selection() {
      return selection;
    },
  };
}
// A list of the clips that expands on a click and stays like that: those being
// made, those that failed and the latest finished ones. The server knows them,
// except why it refused one. A badge has the number of those that this page is
// waiting for, and then tells how they ended.

// Rows for clips, made by a function that returns a node and how to update it.
// Rows stay in place while their clip is there, so updates do not interrupt
// clicks and animations.
function createRows(create) {
  const node = element("div");
  const rows = new Map();

  function add(clip, index = 0) {
    const row = create(clip);
    rows.set(clip.id, row);
    node.insertBefore(row.node, node.children[index] ?? null);
  }

  // Newer clips come first, so the others keep their order.
  function show(clips) {
    const ids = new Set(clips.map(({ id }) => id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    clips.forEach((clip, index) => {
      if (!rows.has(clip.id)) add(clip, index);
      update(clip);
    });
  }

  function update(clip) {
    rows.get(clip.id).update(clip);
  }

  return { node, add, show, update };
}

function createClips() {
  // The unfinished clips that were made on this page, by ID.
  const mine = new Map();
  // How they ended while the trimmer was closed: ✓, or ! if one failed.
  let news = "";

  const badge = element("span", { id: "ytclip-badge" });
  const unfinished = createRows(withProgress);
  const failed = element("div");
  const finished = createRows(withLink);
  // Why the clips could not be loaded.
  const problem = element("div", { id: "ytclip-problem" });
  // The stylesheet hides this while there is anything else.
  const empty = element("div", {
    id: "ytclip-empty",
    hidden: true,
    textContent: "No clips yet",
  });
  const node = element(
    "details",
    { id: "ytclip-list", open: true },
    element(
      "summary",
      { title: "Recent clips", onmousedown: keepFocus },
      icon("M6 15 12 9 18 15"),
    ),
    unfinished.node,
    failed,
    problem,
    finished.node,
    empty,
  );

  function count() {
    badge.textContent = mine.size || news;
  }

  function report(mark) {
    if (!node.checkVisibility() && news !== "!") news = mark;
    count();
  }

  // Keep the list in the window. The stylesheet cannot know how much space is
  // above the trimmer, which moves along when the page scrolls.
  function fit() {
    const { bottom } = node.getBoundingClientRect();
    node.style.setProperty("--space", `${bottom}px`);
  }

  // When the trimmer closes, the user has seen what is in the open list.
  function forget() {
    if (!node.open) return;
    failed.replaceChildren();
    for (const row of finished.node.children) row.classList.remove("ytclip-new");
  }

  const load = followClips({
    show(jobs) {
      const having = (...states) =>
        jobs.filter(({ state }) => states.includes(state));
      problem.textContent = "";
      unfinished.show(having("queued", "running"));
      finished.show(having("completed"));
      empty.hidden = false;
      for (const [id, clip] of mine) {
        settle(clip, jobs.find((job) => job.id === id), id);
      }
    },
    advance: (jobs) => jobs.forEach(unfinished.update),
    fail({ message, status }, final) {
      // The trimmer already says that the key is missing or was rejected.
      problem.textContent = status === 401 ? "" : message;
      if (!final) return;
      unfinished.show([]);
      const lost = [...mine.values()];
      mine.clear();
      for (const clip of lost) fail(clip, message);
    },
  });

  // The trimmer opens, and shows how they ended.
  function open() {
    news = "";
    count();
    load();
  }

  // Tell how a clip that was made on this page ended, if it has.
  function settle(clip, job, id) {
    if (["queued", "running"].includes(job?.state)) return;
    mine.delete(id);
    if (job?.state === "completed") {
      notify("Clip ready", clip, shareLink(job));
      report("✓");
    } else if (job) {
      fail(clip, job.error ?? "The clip failed");
    } else if (clip.key === getKey()) {
      fail(clip, "The clip was deleted");
    } else {
      // Another account does not have this clip.
      fail(clip, "ytclip was set up again. Look for the clip in your list");
    }
  }

  const name = ({ title }) => title || "Untitled video";
  const range = ({ start_ms, end_ms }) =>
    [start_ms, end_ms].map((ms) => formatTime(ms / 1000)).join("–");

  function describe(clip, link, ...more) {
    const title = element("a", { textContent: name(clip), ...link });
    const times = element("span", { textContent: range(clip) });
    return element("div", { className: "ytclip-clip" }, title, times, ...more);
  }

  function withProgress(clip) {
    const bar = element("progress", { max: 100 });
    return {
      node: describe(clip, {}, bar),
      // Without a value, the bar shows that the progress is unknown.
      update({ progress }) {
        if (progress != null) bar.value = progress;
      },
    };
  }

  // A finished clip, whose link can be copied again.
  function withLink(clip) {
    const href = shareLink(clip);
    const link = {
      href,
      target: "_blank",
      rel: "noopener noreferrer",
      onmousedown: keepFocus,
    };
    // Tells the buttons of one clip from those of the others.
    const ariaDescription = `${name(clip)} (${range(clip)})`;
    const copy = action(
      {
        ariaDescription,
        onclick() {
          GM_setClipboard(href);
          copy.textContent = "Copied";
          setTimeout(() => (copy.textContent = "Copy"), 2000);
        },
      },
      "Copy",
    );
    const remove = action(
      {
        ariaDescription,
        async onclick() {
          const question = `Delete ${ariaDescription}?`;
          if (!confirm(`${question} Its link will stop working.`)) return;
          try {
            await deleteClip(clip.id);
            row.remove();
          } catch (error) {
            alert(error.message);
          }
          load();
        },
      },
      "Delete",
    );
    const row = describe(clip, link, copy, remove);
    // This page was waiting for it, so it glows until the user has seen it.
    row.classList.toggle("ytclip-new", mine.has(clip.id));
    return {
      node: row,
      update({ views }) {
        const count = views === 1 ? "1 view" : `${views} views`;
        row.firstChild.title = `${name(clip)} (${count})`;
      },
    };
  }

  function fail(clip, message) {
    const row = describe(clip, {}, element("div", { textContent: message }));
    row.classList.add("ytclip-failed");
    failed.prepend(row);
    report("!");
    GM_notification({ title: "Clip failed", text: message });
  }

  function notify(title, clip, href) {
    GM_notification({
      title,
      text: `${name(clip)}\n${href}`,
      onclick: () => GM_openInTab(href, { active: true }),
    });
  }

  // Copy the link of a clip that the server accepted, and wait for it. Once it is
  // ready, the user can be doing something else, so leave the clipboard alone then.
  function follow(job, clip) {
    const href = shareLink(job);
    GM_setClipboard(href);
    notify("Link copied", clip, href);
    mine.set(job.id, { ...clip, key: getKey() });
    count();
    unfinished.add({ ...clip, id: job.id });
    load(job.id);
  }

  return { node, badge, open, load, fit, forget, follow, fail };
}
// The invite page and userscript communicate through the guide's DOM. Only
// this privileged script sees the API key, which it generates.

function setupInvite() {
  const guide = document.getElementById("ytclip-invite");
  const button = document.getElementById("ytclip-invite-activate");
  const status = document.getElementById("ytclip-invite-status");
  const success = document.getElementById("ytclip-invite-success");
  if (!guide || !button || !status || !success) return;
  const origin = validateOrigin(location.origin);
  const code = () => location.hash.slice(1);
  const valid = () => /^[a-f0-9]{64}$/i.test(code());
  let busy = false;

  function update() {
    if (busy) return;
    const configured = getServer() === origin && Boolean(getKey());
    success.hidden = true;
    button.hidden = false;
    button.disabled = !valid();
    if (valid()) {
      status.textContent = "Click Activate invite to configure ytclip automatically.";
    } else if (code()) {
      status.textContent = "This invitation link is invalid. Get a new one from your administrator or another device.";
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
      getKey() &&
      !confirm(
        `Activate the invite from ${origin}? If this browser uses another ytclip account, you can then only manage the clips of that account on its other devices.`,
      )
    ) return;
    const invite = code();
    busy = true;
    button.disabled = true;
    status.textContent = "Activating your invitation…";
    try {
      await redeemInvite(origin, invite);
    } catch (error) {
      const advice = error.status === 404 || error.status === 410
        ? "Get a new link from your administrator or another device."
        : "Try again.";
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
// click closes it again, and so does one outside the video.

function setupApp() {
  const SCISSORS =
    "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" +
    "M8.5 8.5 20 20M8.5 15.5 20 4";

  // Whether the server is being asked for a clip.
  let asking = false;
  let frame;

  const clips = createClips();
  const button = action(
    {
      id: "ytclip-button",
      className: BUTTON_CLASS,
      onclick: toggle,
    },
    icon(SCISSORS),
    clips.badge,
  );
  // Why the server refused a clip, which can be tried again.
  const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
  const trimmer = createTrimmer(
    [clips.node, refusal],
    [
      action(
        {
          id: "ytclip-clip-button",
          title: "Make the clip and copy its link",
          onclick: clip,
        },
        "Clip",
      ),
      action({ title: "Cancel (Esc or X)", onclick: close }, "Cancel"),
    ],
    press,
  );

  // Moving a node that is already in place would interrupt clicks on it.
  function place(node, parent) {
    if (node.parentElement !== parent) parent.prepend(node);
  }

  // Follow the page and the video.
  function update(event) {
    const video = currentPage() && findVideo();
    // Neither ads nor livestreams can be clipped.
    const playable = Number.isFinite(video?.duration) && !adPlaying();
    const controls = findControls();
    button.classList.toggle("ytclip-alone", !controls);
    // Only this element and its children are visible in fullscreen.
    const page = document.fullscreenElement ?? document.body;
    place(button, controls ?? page);
    place(trimmer.node, page);
    // Moving it has hidden it.
    if (trimmer.selection) show();
    button.hidden = !video;
    button.disabled = !playable || asking;
    // Inert nodes let clicks through to the video, so not the whole trimmer.
    for (const part of trimmer.node.children) part.inert = button.disabled;
    follow(event);
    label();
  }

  // Say what the button does, or why it does nothing.
  function label() {
    const live = findVideo()?.duration === Infinity;
    button.title = trimmer.selection ? "Close (X)" : "Clip (X)";
    if (live) button.title = "Livestreams cannot be clipped";
    if (adPlaying()) button.title = "Wait for the ad to end";
    // Without this, the number on it would be its name.
    button.ariaLabel = button.title;
  }

  // The trimmer belongs to one video, and closes when the user leaves that.
  function follow(event) {
    const { selection } = trimmer;
    if (selection && selection.page !== currentPage()) close();
    trimmer.update(event);
  }

  // The video's events come only about four times a second, so look at every
  // frame. Tabs in the background have none, where those events have to do.
  function everyFrame() {
    follow();
    clips.fit();
    if (trimmer.selection) frame = requestAnimationFrame(everyFrame);
  }

  function toggle() {
    if (trimmer.selection) close();
    else clip();
  }

  function clip() {
    update();
    if (button.disabled) return;
    if (trimmer.matches()) make();
    else open();
  }

  function open() {
    const { currentTime, duration } = findVideo();
    refusal.textContent = "";
    trimmer.open(currentTime, duration);
    show();
    label();
    clips.open();
    cancelAnimationFrame(frame);
    everyFrame();
    prepareClip(location.href).catch(refuse);
  }

  // The source makes the trimmer follow the button in the order of the Tab key.
  function show() {
    trimmer.node.showPopover({ source: button });
  }

  function close() {
    if (!trimmer.selection) return;
    trimmer.close();
    trimmer.node.hidePopover();
    label();
    clips.forget();
  }

  // Presses count instead of clicks, because dragging a handle can end anywhere.
  function pressOutside(event) {
    if (event.button !== 0) return;
    const path = event.composedPath();
    const inside = [trimmer.node, button, findPlayer()];
    if (!inside.some((node) => path.includes(node))) close();
  }

  // Ask the server for the clip. The trimmer stays open until it accepts.
  async function make() {
    const { start, end } = trimmer.selection;
    const clip = {
      url: location.href,
      title: videoTitle(),
      start_ms: Math.round(start * 1000),
      end_ms: Math.round(end * 1000),
    };
    asking = true;
    update();
    try {
      clips.follow(await requestClip(clip), clip);
      close();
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

  async function addDevice() {
    try {
      GM_setClipboard(await createDeviceLink());
      GM_notification({
        title: "Device link copied",
        text: "Open it on your other device within an hour. It gives full access to your clips, so keep it to yourself.",
      });
    } catch ({ message }) {
      alert(message);
    }
  }

  // Like YouTube's own shortcuts, these work everywhere except while typing.
  function shortcut(event) {
    // Holding Escape in a time field only ends typing there.
    if (event.repeat) return;
    // Look inside other extensions' components too.
    const [target] = event.composedPath();
    if (target.isContentEditable) return;
    if (target.matches("input, textarea, select")) return;
    if (event.key === "Escape") close();
    else press(event);
  }

  // Do what a letter stands for. Returns whether it is one of ours.
  function press(event) {
    if (event.ctrlKey || event.altKey || event.metaKey) return false;
    const act = {
      x: toggle,
      s: () => moveHere("start", event.shiftKey),
      e: () => moveHere("end", event.shiftKey),
      // With Shift, this is YouTube's own.
      p: event.shiftKey ? null : play,
    }[event.key.toLowerCase()];
    if (!event.repeat) act?.();
    return Boolean(act);
  }

  function moveHere(edge, exactly) {
    if (!button.disabled) trimmer.moveHere(edge, exactly);
  }

  function play() {
    if (!button.disabled) trimmer.play();
  }

  GM_registerMenuCommand("Add a device", addDevice);
  document.head.append(element("style", { textContent: STYLES }));
  document.addEventListener("keydown", shortcut);
  // Capture them, because the page can stop them on their way up.
  document.addEventListener("pointerdown", pressOutside, true);
  document.addEventListener("fullscreenchange", update);
  onVideoChange(update);
  // Leave the place above the button when that scrolls away, or when an error
  // would not fit there. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      trimmer.node.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-240px 0px 0px" },
  ).observe(button);
  update();
  // Have the list ready before the trimmer opens, which only refreshes it.
  if (getKey()) clips.load();
}
// The userscript runs on YouTube and on the clip server's invite page.
if (location.pathname === "/invite" && location.hostname !== "www.youtube.com") {
  setupInvite();
} else {
  setupApp();
}

}
