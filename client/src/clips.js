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
