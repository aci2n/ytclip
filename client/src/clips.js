// A list of the clips that expands on a click and stays like that: those being
// made, those that failed and the latest finished ones. A badge has the number
// of clips that this page is waiting for, and then tells how they ended.

function createClips() {
  // The IDs of the unfinished clips that were made on this page.
  const making = new Set();
  // The IDs of all clips that this page has followed.
  const followed = new Set();
  // How they ended while the trimmer was closed: ✓, or ! if one failed.
  let news = "";
  // Whether the list was requested, which is only done once.
  let loaded = false;

  // Load the image of a clip once its row is in view, before it is needed.
  const images = new IntersectionObserver((changes) => {
    for (const { isIntersecting, target } of changes) {
      if (!isIntersecting) continue;
      images.unobserve(target);
      const { clip, image } = target;
      // Without one, the list still works.
      loadImage(clip).then(
        (src) => (image.src = src),
        () => {},
      );
    }
  });

  const badge = element("span", { id: "ytclip-badge" });
  const unfinished = element("div");
  const failed = element("div");
  // The stylesheet only shows some of them at first, and the button if there are
  // more.
  const finished = element("div", { id: "ytclip-finished" });
  const more = action(
    {
      id: "ytclip-more",
      onclick: () => finished.classList.add("ytclip-all"),
    },
    "Show more",
  );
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
    more,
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
    for (const row of finished.children) row.classList.remove("ytclip-new");
  }

  // The trimmer opens, and shows how they ended.
  function open() {
    news = "";
    count();
    load();
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    problem.textContent = "";
    try {
      const jobs = await listClips();
      for (const job of jobs.reverse()) {
        // This page can have made some before it got the list.
        if (followed.has(job.id) || job.state === "failed") continue;
        if (job.state === "completed") finished.prepend(withLink(job));
        else follow(job);
      }
      empty.hidden = false;
    } catch ({ message, status }) {
      // Try again when the trimmer opens. That already says if there is no key.
      loaded = false;
      if (status !== 401) problem.textContent = message;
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
          } catch ({ message, status }) {
            alert(message);
            if (status !== 404) return;
          }
          row.remove();
        },
      },
      "Delete",
    );
    const image = element("img", { alt: "" });
    const row = describe(clip, link, copy, remove, image);
    Object.assign(row, { clip, image });
    images.observe(row);
    return row;
  }

  function fail(clip, message) {
    const row = describe(clip, {}, element("div", { textContent: message }));
    row.classList.add("ytclip-failed");
    failed.prepend(row);
    report("!");
    GM_notification({ title: "Clip failed", text: message });
  }

  function notify(title, clip) {
    const href = shareLink(clip);
    GM_notification({
      title,
      text: `${name(clip)}\n${href}`,
      onclick: () => GM_openInTab(href, { active: true }),
    });
  }

  // Copy the link of a clip that the server accepted. Once it is ready, the user
  // can be doing something else, so leave the clipboard alone then.
  function add(clip) {
    GM_setClipboard(shareLink(clip));
    notify("Link copied", clip);
    making.add(clip.id);
    count();
    if (!followed.has(clip.id)) follow(clip);
  }

  // Show how a clip is made. Only the page that made it tells how it ended.
  async function follow(clip) {
    followed.add(clip.id);
    const progress = element("progress", { max: 100 });
    const row = describe(clip, {}, progress);
    unfinished.prepend(row);
    try {
      const done = await waitForClip(clip.id, (n) => (progress.value = n));
      const ready = withLink(done);
      ready.classList.add("ytclip-new");
      finished.prepend(ready);
      if (making.delete(clip.id)) {
        notify("Clip ready", clip);
        report("✓");
      }
    } catch ({ message }) {
      if (making.delete(clip.id)) fail(clip, message);
    }
    row.remove();
  }

  // Have the list ready before the trimmer opens.
  load();
  return { node, badge, open, fit, forget, add, fail };
}
