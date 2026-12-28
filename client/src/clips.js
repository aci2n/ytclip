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
      { title: "Recent clips", onmousedown: keepFocus },
      icon("M6 15 12 9 18 15"),
    ),
    unfinished,
    note,
    finished,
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

  return { list, load, fit, follow, fail };
}
