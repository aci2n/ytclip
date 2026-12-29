// A list of the clips that expands on a click and stays like that: those being
// made, those that failed and the latest finished ones. A badge has the number
// of the first, and then tells how they ended.

function createClips() {
  // The IDs of the clips being made.
  const making = new Set();
  // How they ended while the trimmer was closed: ✓, or ! if one failed.
  let news = "";
  // The IDs of the finished clips that the user has not seen yet.
  const unseen = new Set();
  // How often the finished clips were requested.
  let loads = 0;

  const badge = element("span", { id: "ytclip-badge" });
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
  const node = element(
    "details",
    { id: "ytclip-list", open: true },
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
    badge.textContent = making.size || news;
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
    unseen.clear();
    for (const row of finished.children) row.classList.remove("ytclip-new");
  }

  async function load() {
    const current = ++loads;
    const start = performance.now();
    // The trimmer opens, and shows how they ended.
    news = "";
    count();
    problem.textContent = "";
    try {
      const jobs = await listClips();
      // A later request has newer clips, even if it was answered first.
      if (current !== loads) return;
      const clips = jobs
        .filter(({ state }) => state === "completed")
        // The server can finish a clip before this page notices.
        .filter(({ id }) => !making.has(id));
      const rows = clips.map(withLink);
      // They replace others that may glow already, so go on from there.
      const delay = `${start - performance.now()}ms`;
      for (const row of rows) row.style.animationDelay = delay;
      finished.replaceChildren(...rows);
      empty.hidden = false;
    } catch ({ message, status }) {
      // The trimmer already says that the key is missing or was rejected.
      if (current === loads && status !== 401) problem.textContent = message;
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

  // A finished clip, whose link can be copied again.
  function withLink(clip) {
    const href = shareLink(clip);
    const views = clip.views === 1 ? "1 view" : `${clip.views} views`;
    const link = {
      href,
      target: "_blank",
      rel: "noopener noreferrer",
      title: `${name(clip)} (${views})`,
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
            load();
          }
        },
      },
      "Delete",
    );
    const row = describe(clip, link, copy, remove);
    row.classList.toggle("ytclip-new", unseen.has(clip.id));
    return row;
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

  // Copy the link of a clip that the server accepted, and show how it is made.
  // Once it is ready, the user can be doing something else, so leave the
  // clipboard alone then.
  async function follow(job, clip) {
    const { id } = job;
    const href = shareLink(job);
    GM_setClipboard(href);
    notify("Link copied", clip, href);
    const progress = element("progress", { max: 100 });
    const row = describe(clip, {}, progress);
    unfinished.prepend(row);
    making.add(id);
    count();
    try {
      const done = await waitForClip(id, (n) => (progress.value = n));
      notify("Clip ready", clip, href);
      unseen.add(id);
      finished.prepend(withLink(done));
      report("✓");
    } catch ({ message }) {
      fail(clip, message);
    }
    making.delete(id);
    row.remove();
    count();
  }

  return { node, badge, load, fit, forget, follow, fail };
}
