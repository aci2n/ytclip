// One button in YouTube's player. The first click selects the current moment and
// what surrounds it, which can be adjusted, and the second one makes the clip.
(() => {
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
      onclick: clip,
    }),
    action("Cancel", { title: "Cancel (Esc)", onclick: () => trimmer.leave() }),
  );
  // Why the server refused a clip, which can be tried again.
  const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
  // Above the bar, so that nothing else moves when they appear.
  trimmer.node.prepend(recent.list, refusal);
  const bubble = element("div", { id: "ytclip-bubble" }, trimmer.node);
  // The clips being made, then their links or errors.
  const chips = element("div", { id: "ytclip-chips", role: "status" });

  function addChip(...children) {
    const chip = element("div", { className: "ytclip-chip" }, ...children);
    chips.append(chip);
    return chip;
  }

  // Remove a result once it has been in view for some seconds.
  function expire(chip, seconds = 8) {
    if (seconds === 0) return chip.remove();
    const seen = !document.hidden && !chips.hidden;
    setTimeout(() => expire(chip, seen ? seconds - 1 : seconds), 1000);
  }

  function refuse({ message }) {
    if (trimmer.selection) refusal.textContent = message;
    // The user has left the video in the meantime.
    else expire(addChip(message));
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
    const { fullscreenElement } = document;
    place(bubble, fullscreenElement ?? document.body, "append");
    place(button, YouTube.controls() ?? bubble, "prepend");
    // Nothing there covers the video. Fullscreen has no such place.
    place(chips, YouTube.header() ?? document.body, "prepend");
    chips.hidden = Boolean(fullscreenElement);
    button.hidden = !video;
    button.disabled = !playable || asking;
    // Inert nodes let clicks through to the video, so not the whole trimmer.
    for (const part of trimmer.node.children) part.inert = button.disabled;
    if (trimmer.selection?.page !== page) trimmer.close();
    if (playable) trimmer.update(event);
  }

  function clip() {
    update();
    if (button.disabled) return;
    // The address changes before the video, so this can still be the old one.
    const { duration } = YouTube.video();
    if (Math.abs(duration - trimmer.selection?.duration) > 1) trimmer.close();
    if (trimmer.selection) finish();
    else open();
  }

  function open() {
    // The video goes on while a dialog asks for the key.
    const { currentTime, duration } = YouTube.video();
    if (!hasKey()) return;
    recent.toggle(false);
    refusal.textContent = "";
    trimmer.open(currentTime, duration);
    ClipServer.prepare(location.href).catch(refuse);
  }

  // Ask the server for the clip. The trimmer stays open until it accepts.
  async function finish() {
    if (!hasKey()) return;
    const { start, end } = trimmer.selection;
    asking = true;
    update();
    try {
      const id = await ClipServer.create({
        url: location.href,
        title: YouTube.title(),
        mode: "video",
        start_ms: Math.round(start * 1000),
        end_ms: Math.round(end * 1000),
      });
      follow(id);
      trimmer.leave();
    } catch (error) {
      refuse(error);
    }
    asking = false;
    update();
  }

  // Show how a clip is made and copy its link.
  async function follow(id) {
    const chip = addChip("Clipping…");
    try {
      const url = await ClipServer.finish(id, (progress) =>
        chip.replaceChildren(`Clipping ${progress.toFixed(0)}%`),
      );
      chip.replaceChildren("Link copied", link("Open", url));
      // Another clip may have finished before its link was pasted. In
      // fullscreen, that can be long ago.
      const links = [...chips.querySelectorAll("a")].map(({ href }) => href);
      GM_setClipboard(chips.hidden ? url : links.join("\n"));
      recent.refresh();
    } catch (error) {
      chip.replaceChildren(error.message);
    }
    expire(chip);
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
  // Leave the place above the button when that scrolls away, or when the trimmer
  // with its list open would not fit there. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      bubble.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-380px 0px 0px" },
  ).observe(button);
  update();
})();
