// The clips, in a tooltip of the button: those being made, those that failed
// and the latest finished ones. A badge on the button counts the first.
function createClips(button, trimmer) {
  // The clips being made, and whether another one was finished since the list
  // was last open.
  const making = new Set();
  let news = false;
  let timer;

  const badge = element("span", { id: "ytclip-badge" });
  button.append(badge);
  // The clips being made, and those that failed until this has been seen.
  const unfinished = element("div");
  const finished = element("div");
  // Why the finished clips could not be loaded, or the button's name.
  const note = element("div", { id: "ytclip-note" });
  const list = element(
    "div",
    {
      id: "ytclip-list",
      popover: "hint",
      onbeforetoggle({ newState }) {
        if (newState === "open") load();
        else forget();
      },
    },
    unfinished,
    note,
    finished,
  );

  // Browsers cannot open a popover on hover by themselves yet.
  function toggle(open, delay) {
    clearTimeout(timer);
    timer = setTimeout(() => list.togglePopover(open), delay);
  }

  function hide() {
    clearTimeout(timer);
    list.hidePopover();
  }

  for (const node of [button, list]) {
    // The list would be on top of the trimmer.
    node.onmouseenter = () => trimmer.selection || toggle(true, 500);
    // Leave some time to get from the button to the list.
    node.onmouseleave = () => toggle(false, 300);
  }

  function mark() {
    const failed = Boolean(unfinished.querySelector(".ytclip-failed"));
    badge.textContent = failed ? "!" : making.size || (news ? "✓" : "");
    badge.classList.toggle("ytclip-failed", failed);
  }

  // The user has seen what is new.
  function forget() {
    news = false;
    for (const row of unfinished.querySelectorAll(".ytclip-failed")) {
      row.remove();
    }
    mark();
  }

  async function load() {
    note.textContent = "";
    note.className = "";
    try {
      // The button asks for the key. Pointing at it is not enough for that.
      const { jobs } = ClipServer.key()
        ? await ClipServer.request("GET", "/api/jobs?limit=100")
        : { jobs: [] };
      // The server can finish a clip before this page notices.
      const others = jobs.filter(({ id }) => !making.has(id));
      const clips = others.filter(({ share_url }) => share_url);
      finished.replaceChildren(...clips.map(withLink));
    } catch ({ message }) {
      note.textContent = message;
      note.className = "ytclip-failed";
    }
    // Without any clips, this is an ordinary tooltip.
    if (!list.textContent) note.textContent = button.ariaLabel;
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
        } catch (error) {
          alert(error.message);
        }
        load();
      },
    });
    return describe(clip, link(name(clip), url, { title }), copy, remove);
  }

  // Add a clip without a link, and its progress or what went wrong.
  function add(clip, status) {
    const title = element("a", { textContent: name(clip) });
    const row = describe(clip, title, status);
    unfinished.prepend(row);
    return row;
  }

  function fail(clip, message) {
    const row = add(clip, element("div", { textContent: message }));
    row.classList.add("ytclip-failed");
    mark();
    GM_notification({ title: "Clip failed", text: message });
  }

  // Show how a clip is made and copy its link. By then, the user can be doing
  // something else.
  async function follow(id, clip) {
    const progress = element("progress", { max: 100 });
    const row = add(clip, progress);
    making.add(id);
    mark();
    try {
      const done = await ClipServer.finish(id, (n) => (progress.value = n));
      GM_setClipboard(ClipServer.link(done));
      GM_notification({ title: "Link copied", text: name(clip) });
      finished.prepend(withLink(done));
      news = true;
    } catch ({ message }) {
      fail(clip, message);
    }
    making.delete(id);
    row.remove();
    mark();
  }

  return { list, follow, fail, hide };
}
