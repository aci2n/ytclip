// A list of the clips that expands on a click and stays like that: those being
// made, those that failed and the latest finished ones. The server knows them,
// except why it refused one. A badge has the number of those that this page is
// waiting for, and then tells how they ended.

function createClips() {
  // The unfinished clips that were made on this page, by ID.
  const mine = new Map();
  // The progress bars of all unfinished clips in the list, by ID.
  const pending = new Map();
  // The loop that asks for their progress. A newer one replaces it.
  let watcher;
  // How they ended while the trimmer was closed: ✓, or ! if one failed.
  let news = "";
  // The IDs of the finished clips that the user has not seen yet.
  const unseen = new Set();
  // Changes whenever answers to earlier requests become outdated.
  let loads = 0;

  const badge = element("span", { id: "ytclip-badge" });
  const unfinished = element("div");
  const failed = element("div");
  const finished = element("div");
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
    unfinished,
    failed,
    problem,
    finished,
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
    unseen.clear();
    for (const row of finished.children) row.classList.remove("ytclip-new");
  }

  // The trimmer opens, and shows how they ended.
  function open() {
    news = "";
    count();
    load();
  }

  async function load() {
    problem.textContent = "";
    try {
      await refresh();
    } catch ({ message, status }) {
      // The trimmer already says that the key is missing or was rejected.
      if (status !== 401) problem.textContent = message;
    }
    watch();
  }

  // Get all clips and show them.
  async function refresh() {
    const current = ++loads;
    const start = performance.now();
    let jobs;
    try {
      jobs = await listClips();
    } catch (error) {
      if (current === loads) throw error;
    }
    // A later request has newer clips, even if it was answered first.
    if (current !== loads) return;
    problem.textContent = "";
    for (const [id, clip] of mine) {
      settle(clip, jobs.find((job) => job.id === id), id);
    }
    pending.clear();
    unfinished.replaceChildren(...jobs.filter(isPending).map(withProgress));
    const rows = jobs.filter(({ state }) => state === "completed").map(withLink);
    // They replace others that may glow already, so go on from there.
    const delay = `${start - performance.now()}ms`;
    for (const row of rows) row.style.animationDelay = delay;
    finished.replaceChildren(...rows);
    empty.hidden = false;
  }

  // Tell how a clip that was made on this page ended, if it has.
  function settle(clip, job, id) {
    if (job && isPending(job)) return;
    mine.delete(id);
    if (job?.state === "completed") {
      notify("Clip ready", clip, shareLink(job));
      unseen.add(id);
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

  // Follow the unfinished clips for as long as there are any. Start over each
  // time, because an earlier loop can be waiting long after failures.
  async function watch() {
    if (!mine.size && !pending.size) return;
    const current = (watcher = Symbol());
    try {
      await poll(() => current === watcher && check());
    } catch ({ message }) {
      if (current !== watcher) return;
      const lost = [...mine.values()];
      mine.clear();
      pending.clear();
      unfinished.replaceChildren();
      for (const clip of lost) fail(clip, message);
    }
  }

  // Update the progress, or the whole list once other clips are unfinished than
  // before. Returns whether there still are any.
  async function check() {
    const current = loads;
    const jobs = await listPending();
    // The list is newer if it was requested in the meantime.
    if (current === loads) {
      const ids = [...mine.keys(), ...jobs.map(({ id }) => id)];
      const same = jobs.length === pending.size;
      if (same && ids.every((id) => pending.has(id))) jobs.forEach(advance);
      else await refresh();
    }
    return mine.size + pending.size > 0;
  }

  // Without a value, the bar shows that the progress is unknown.
  function advance({ id, progress }) {
    if (progress != null) pending.get(id).value = progress;
  }

  const isPending = ({ state }) => state === "queued" || state === "running";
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
    pending.set(clip.id, bar);
    advance(clip);
    return describe(clip, {}, bar);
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
            // Ignore a list from before this, which could still have the clip.
            loads++;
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
    row.onanimationend = () => unseen.delete(clip.id);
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

  // Copy the link of a clip that the server accepted, and wait for it. Once it is
  // ready, the user can be doing something else, so leave the clipboard alone then.
  function follow(job, clip) {
    const href = shareLink(job);
    GM_setClipboard(href);
    notify("Link copied", clip, href);
    mine.set(job.id, { ...clip, key: getKey() });
    count();
    load();
  }

  return { node, badge, open, load, fit, forget, follow, fail };
}
