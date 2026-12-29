// One button in YouTube's player. It opens a trimmer with some seconds around
// the current moment, which can be adjusted before they become a clip. Another
// click closes it again, and so does one outside the video.

function setupApp() {
  const SCISSORS =
    "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" +
    "M8.5 8.5 20 20M8.5 15.5 20 4";

  // Whether the server is being asked for a clip.
  let asking = false;
  let frame;

  const clips = createClips();
  const button = action(
    {
      id: "ytclip-button",
      className: BUTTON_CLASS,
      onclick: toggle,
    },
    icon(SCISSORS),
    clips.badge,
  );
  // Why the server refused a clip, which can be tried again.
  const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
  const trimmer = createTrimmer(
    [clips.node, refusal],
    [
      action(
        {
          id: "ytclip-clip-button",
          title: "Make the clip and copy its link",
          onclick: clip,
        },
        "Clip",
      ),
      action({ title: "Cancel (Esc or X)", onclick: close }, "Cancel"),
    ],
    press,
  );

  // Moving a node that is already in place would interrupt clicks on it.
  function place(node, parent) {
    if (node.parentElement !== parent) parent.prepend(node);
  }

  // Follow the page and the video.
  function update(event) {
    const video = currentPage() && findVideo();
    // Neither ads nor livestreams can be clipped.
    const playable = Number.isFinite(video?.duration) && !adPlaying();
    const controls = findControls();
    button.classList.toggle("ytclip-alone", !controls);
    // Only this element and its children are visible in fullscreen.
    const page = document.fullscreenElement ?? document.body;
    place(button, controls ?? page);
    place(trimmer.node, page);
    // Moving it has hidden it.
    if (trimmer.selection) show();
    button.hidden = !video;
    button.disabled = !playable || asking;
    // Inert nodes let clicks through to the video, so not the whole trimmer.
    for (const part of trimmer.node.children) part.inert = button.disabled;
    follow(event);
    label();
  }

  // Say what the button does, or why it does nothing.
  function label() {
    const live = findVideo()?.duration === Infinity;
    button.title = trimmer.selection ? "Close (X)" : "Clip (X)";
    if (live) button.title = "Livestreams cannot be clipped";
    if (adPlaying()) button.title = "Wait for the ad to end";
    // Without this, the number on it would be its name.
    button.ariaLabel = button.title;
  }

  // The trimmer belongs to one video, and closes when the user leaves that.
  function follow(event) {
    const { selection } = trimmer;
    if (selection && selection.page !== currentPage()) close();
    trimmer.update(event);
  }

  // The video's events come only about four times a second, so look at every
  // frame. Tabs in the background have none, where those events have to do.
  function everyFrame() {
    follow();
    clips.fit();
    if (trimmer.selection) frame = requestAnimationFrame(everyFrame);
  }

  function toggle() {
    if (trimmer.selection) close();
    else clip();
  }

  function clip() {
    update();
    if (button.disabled) return;
    if (trimmer.matches()) make();
    else open();
  }

  function open() {
    const { currentTime, duration } = findVideo();
    refusal.textContent = "";
    trimmer.open(currentTime, duration);
    show();
    label();
    clips.open();
    cancelAnimationFrame(frame);
    everyFrame();
    prepareClip(location.href).catch(refuse);
  }

  // The source makes the trimmer follow the button in the order of the Tab key.
  function show() {
    trimmer.node.showPopover({ source: button });
  }

  function close() {
    if (!trimmer.selection) return;
    trimmer.close();
    trimmer.node.hidePopover();
    label();
    clips.forget();
  }

  // Presses count instead of clicks, because dragging a handle can end anywhere.
  function pressOutside(event) {
    if (event.button !== 0) return;
    const path = event.composedPath();
    const inside = [trimmer.node, button, findPlayer()];
    if (!inside.some((node) => path.includes(node))) close();
  }

  // Ask the server for the clip. The trimmer stays open until it accepts.
  async function make() {
    const { start, end } = trimmer.selection;
    const clip = {
      url: location.href,
      title: videoTitle(),
      start_ms: Math.round(start * 1000),
      end_ms: Math.round(end * 1000),
    };
    asking = true;
    update();
    try {
      clips.add({ ...clip, ...(await requestClip(clip)) });
      close();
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

  async function addDevice() {
    try {
      GM_setClipboard(await createDeviceLink());
      GM_notification({
        title: "Device link copied",
        text: "Open it on your other device within an hour. It gives full access to your clips, so keep it to yourself.",
      });
    } catch ({ message }) {
      alert(message);
    }
  }

  function reportProblem() {
    const { version } = GM_info.script;
    GM_setClipboard(
      `ytclip ${version}\n${navigator.userAgent}\n${describePage()}`,
    );
    GM_notification({
      title: "Problem details copied",
      text: "Paste them in a message to whoever invited you to ytclip. Say what went wrong and add a screenshot if you can. They include the address of this video, but not your key.",
    });
  }

  // Like YouTube's own shortcuts, these work everywhere except while typing.
  function shortcut(event) {
    // Holding Escape in a time field only ends typing there.
    if (event.repeat) return;
    // Look inside other extensions' components too.
    const [target] = event.composedPath();
    if (target.isContentEditable) return;
    if (target.matches("input, textarea, select")) return;
    if (event.key === "Escape") close();
    else press(event);
  }

  // Do what a letter stands for. Returns whether it is one of ours.
  function press(event) {
    if (event.ctrlKey || event.altKey || event.metaKey) return false;
    const act = {
      x: toggle,
      s: () => moveHere("start", event.shiftKey),
      e: () => moveHere("end", event.shiftKey),
      // With Shift, this is YouTube's own.
      p: event.shiftKey ? null : play,
    }[event.key.toLowerCase()];
    if (!event.repeat) act?.();
    return Boolean(act);
  }

  function moveHere(edge, exactly) {
    if (!button.disabled) trimmer.moveHere(edge, exactly);
  }

  function play() {
    if (!button.disabled) trimmer.play();
  }

  GM_registerMenuCommand("Add a device", addDevice);
  GM_registerMenuCommand("Report a problem", reportProblem);
  document.head.append(element("style", { textContent: STYLES }));
  document.addEventListener("keydown", shortcut);
  // Capture them, because the page can stop them on their way up.
  document.addEventListener("pointerdown", pressOutside, true);
  document.addEventListener("fullscreenchange", update);
  onVideoChange(update);
  // Leave the place above the button when that scrolls away, or when an error
  // would not fit there. CSS alone would not return to it.
  new IntersectionObserver(
    (changes) => {
      const { isIntersecting } = changes.at(-1);
      trimmer.node.classList.toggle("ytclip-corner", !isIntersecting);
    },
    { rootMargin: "-240px 0px 0px" },
  ).observe(button);
  update();
}
