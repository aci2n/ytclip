// A list of the clips that expands on a click and stays like that: those being
// made, those that failed and the latest finished ones. A badge on the button
// counts the first.
import { action, element, icon, keepFocus, link } from "./dom.js";
import { formatTime } from "./range.js";
import { request, shareLink, waitForClip } from "./server.js";

export function createClips(button) {
  // The IDs of the clips being made.
  const making = new Set();

  const badge = element("span", { id: "ytclip-badge" });
  button.append(badge);
  const unfinished = element("div");
  const failed = element("div");
  const finished = element("div");
  // Why the finished clips could not be loaded.
  const problem = element("div", { id: "ytclip-problem" });
  // The stylesheet hides this while there is anything else.
  const empty = element("div", {
    id: "ytclip-empty",
    hidden: true,
    textContent: "No clips yet",
  });
  const list = element(
    "details",
    { id: "ytclip-list" },
    element(
      "summary",
      { title: "Recent clips", onmousedown: keepFocus },
      icon("M6 15 12 9 18 15"),
    ),
    unfinished,
    failed,
    problem,
    finished,
    empty,
  );

  function count() {
    badge.textContent = making.size || "";
  }

  // Keep the list in the window. The stylesheet cannot know how much space there
  // is above the trimmer, which moves along when the page scrolls.
  function fit() {
    const { bottom } = list.getBoundingClientRect();
    list.style.setProperty("--space", `${bottom}px`);
  }

  // When the trimmer closes, the user has seen what is in the open list.
  function forget() {
    if (list.open) failed.replaceChildren();
  }

  async function load() {
    try {
      const { jobs } = await request("GET", "/api/jobs?limit=100");
      // The server can finish a clip before this page notices.
      const others = jobs.filter(({ id }) => !making.has(id));
      const clips = others.filter(({ share_url }) => share_url);
      finished.replaceChildren(...clips.map(withLink));
      problem.textContent = "";
      empty.hidden = false;
    } catch ({ message }) {
      problem.textContent = message;
    }
  }

  const name = ({ title }) => title || "Untitled video";
  const range = ({ start_ms, end_ms }) =>
    [start_ms, end_ms].map((ms) => formatTime(ms / 1000)).join("–");

  function describe(clip, title, ...more) {
    const times = element("span", { textContent: range(clip) });
    return element("div", { className: "ytclip-clip" }, title, times, ...more);
  }

  // A finished clip, whose link can be copied again.
  function withLink(clip) {
    const url = shareLink(clip);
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
          await request("DELETE", `/api/jobs/${clip.id}`);
          row.remove();
        } catch (error) {
          alert(error.message);
          load();
        }
      },
    });
    const row = describe(clip, link(name(clip), url, { title }), copy, remove);
    return row;
  }

  // A clip without a link, with its progress or what went wrong.
  function withoutLink(clip, status) {
    return describe(clip, element("a", { textContent: name(clip) }), status);
  }

  function fail(clip, message) {
    const row = withoutLink(clip, element("div", { textContent: message }));
    row.classList.add("ytclip-failed");
    failed.prepend(row);
    GM_notification({ title: "Clip failed", text: message });
  }

  // Show how a clip is made and copy its link. By then, the user can be doing
  // something else.
  async function follow(id, clip) {
    const progress = element("progress", { max: 100 });
    const row = withoutLink(clip, progress);
    unfinished.prepend(row);
    making.add(id);
    count();
    try {
      const done = await waitForClip(id, (n) => (progress.value = n));
      GM_setClipboard(shareLink(done));
      GM_notification({ title: "Link copied", text: name(clip) });
      finished.prepend(withLink(done));
    } catch ({ message }) {
      fail(clip, message);
    }
    making.delete(id);
    row.remove();
    count();
  }

  return { list, load, fit, forget, follow, fail };
}
