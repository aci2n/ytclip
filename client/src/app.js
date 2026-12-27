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
