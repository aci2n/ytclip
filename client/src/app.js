// One button in YouTube's player. It opens a trimmer with some seconds around
// the current moment, which can be adjusted before they become a clip. Another
// click closes it again.
(() => {
  if (location.pathname === "/invite" && location.hostname !== "www.youtube.com") {
    setupInvite();
    return;
  }
  // Whether the server is being asked for a clip.
  let asking = false;

  const scissors =
    "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" +
    "M8.5 8.5 20 20M8.5 15.5 20 4";
  const button = action(icon(scissors), {
    id: "ytclip-button",
    className: YouTube.buttonClass,
    title: "Clip (x)",
    // Without this, the number on it would be its name.
    ariaLabel: "Clip (x)",
    onclick: () => (trimmer.selection ? trimmer.leave() : clip()),
  });
  const clips = createClips(button);
  const trimmer = createTrimmer(
    clips.list,
    action("Clip", {
      id: "ytclip-clip-button",
      title: "Clip (x)",
      onclick: clip,
    }),
    action("Cancel", { title: "Cancel (Esc)", onclick: () => trimmer.leave() }),
  );
  // Why the server refused a clip, which can be tried again.
  const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
  // Above the bar, which stays where it is when this appears.
  clips.list.after(refusal);
  const bubble = element("div", { id: "ytclip-bubble" }, trimmer.node);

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
    refusal.textContent = "";
    trimmer.open(currentTime, duration);
    clips.load();
    ClipServer.prepare(location.href).catch(refuse);
  }

  // Ask the server for the clip. The trimmer stays open until it accepts.
  async function finish() {
    if (!hasKey()) return;
    const { start, end } = trimmer.selection;
    const clip = {
      url: location.href,
      title: YouTube.title(),
      mode: "video",
      start_ms: Math.round(start * 1000),
      end_ms: Math.round(end * 1000),
    };
    asking = true;
    update();
    try {
      clips.follow(await ClipServer.create(clip), clip);
      trimmer.leave();
    } catch (error) {
      if (trimmer.selection) refuse(error);
      // The user has left the video in the meantime.
      else clips.fail(clip, error.message);
    }
    asking = false;
    update();
  }

  function refuse({ message }) {
    refusal.textContent = message;
  }

  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const origin = ClipServer.origin();
    const key = prompt(
      `API key for ${origin} (stored privately by your userscript manager)`,
      ClipServer.key(),
    );
    if (key === null) return;
    if (origin !== ClipServer.origin()) {
      alert("The clip server changed while this dialog was open. Set the API key again.");
      return;
    }
    ClipServer.setKey(key);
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
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  document.head.append(element("style", { textContent: ClipStyles }));
  document.addEventListener("keydown", shortcut);
  document.addEventListener("fullscreenchange", update);
  YouTube.onChange(update);
  // Leave the place above the button when that scrolls away, or when an error
  // would not fit there. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      bubble.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-240px 0px 0px" },
  ).observe(button);
  update();
})();
