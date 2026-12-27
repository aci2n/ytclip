// One button in YouTube's player. The first click selects what was just played,
// which can be adjusted, and the second one makes the clip.
(() => {
  // How long results stay on screen, in milliseconds.
  const RESULT_TIME = 8000;

  // Whether the server is being asked for a clip.
  let asking = false;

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

  const button = action("", {
    id: "ytclip-button",
    className: YouTube.buttonClass,
    title: "Clip (x)",
    // A double click only opens the trimmer.
    onclick: ({ detail }) => detail < 2 && clip(),
  });
  button.append(scissors());
  const recent = createRecent();
  const trimmer = createTrimmer(
    recent.button,
    action("Clip", {
      id: "ytclip-clip-button",
      title: "Clip (x)",
      onclick: () => finish(),
    }),
    action("Cancel", { title: "Cancel (Esc)", onclick: () => trimmer.leave() }),
  );
  // Above the bar, so that nothing moves when the list opens.
  trimmer.node.prepend(recent.list);
  // The clips being made, then their links or errors.
  const rows = element("div", { id: "ytclip-rows", role: "status" });
  const bubble = element("div", { id: "ytclip-bubble" }, rows, trimmer.node);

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
    place(bubble, document.fullscreenElement ?? document.body, "append");
    place(button, YouTube.controls() ?? bubble, "prepend");
    button.hidden = !video;
    button.disabled = !playable || asking;
    trimmer.node.inert = button.disabled;
    if (trimmer.selection?.page !== page) trimmer.close();
    if (playable) trimmer.update(event);
  }

  function clip() {
    update();
    if (button.disabled) return;
    if (trimmer.selection) finish();
    else open();
  }

  function open() {
    // The video goes on while a dialog asks for the key.
    const { currentTime, duration } = YouTube.video();
    if (!hasKey()) return;
    recent.toggle(false);
    trimmer.open(currentTime, duration);
    ClipServer.prepare(location.href).catch(({ message }) => {
      expire(addRow(message));
    });
  }

  async function finish() {
    if (!hasKey()) return;
    const { start, end } = trimmer.selection;
    const row = addRow("Clipping…");
    try {
      const id = await ask({
        url: location.href,
        title: YouTube.title(),
        mode: "video",
        start_ms: Math.round(start * 1000),
        end_ms: Math.round(end * 1000),
      });
      const link = await ClipServer.finish(id, (progress) =>
        row.replaceChildren(`Clipping ${progress.toFixed(0)}%`),
      );
      const anchor = element("a", {
        href: link,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: "Open",
      });
      row.replaceChildren("Link copied", anchor);
      // Another clip may have finished before its link was pasted.
      const links = [...rows.querySelectorAll("a")].map(({ href }) => href);
      GM_setClipboard(links.join("\n"));
      recent.refresh();
    } catch (error) {
      row.replaceChildren(error.message);
    }
    expire(row);
  }

  // The selection stays until the server accepts it, for another try.
  async function ask(details) {
    asking = true;
    update();
    try {
      const id = await ClipServer.create(details);
      trimmer.leave();
      return id;
    } finally {
      asking = false;
      update();
    }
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
    if (key === "r" && trimmer.selection) recent.toggle();
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  document.head.append(element("style", { textContent: ClipStyles }));
  document.addEventListener("keydown", shortcut);
  document.addEventListener("fullscreenchange", update);
  YouTube.onChange(update);
  // Leave the place above the button when that scrolls away, with some room for
  // the trimmer. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      bubble.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-160px 0px 0px" },
  ).observe(button);
  update();
})();
