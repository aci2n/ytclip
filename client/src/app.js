(() => {
  // Lengths in seconds of the clips that a single click creates.
  const QUICK_CLIPS = [15, 30, 60];
  // How far the arrow keys move a time, in milliseconds.
  const STEP = 1000;
  const FINE_STEP = 100;

  const clips = createClips({
    onChange: () => render(),
    onFinished: finish,
  });

  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const key = prompt(
      "API key (stored privately by your userscript manager)",
      clips.key(),
    );
    if (key === null) return;
    status.textContent = "";
    forgetResults();
    clips.setKey(key.trim());
  }

  // Results and lookups belong to the previous key or server.
  function forgetResults() {
    result = "";
    prepared = "";
  }

  function setServer() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      clips.server(),
    );
    if (server === null) return;
    try {
      const base = ClipCore.server(server);
      if (base === clips.server()) return;
      forgetResults();
      clips.setServer(base);
    } catch (error) {
      alert(error.message);
      return;
    }
    setKey();
  }

  // Construct the form using DOM APIs so it works with Trusted Types enforced.
  function element(tag, properties = {}, ...children) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    node.append(...children);
    return node;
  }

  function button(textContent, onclick, className = "") {
    return element("button", {
      type: "button",
      textContent,
      onclick,
      className,
    });
  }

  // Underline the first letter, which is also the shortcut.
  const hinted = (text) => [
    element("u", { textContent: text[0] }),
    text.slice(1),
  ];

  const timeField = (name) =>
    element("input", {
      name,
      required: true,
      placeholder: "M:SS",
      title:
        "M:SS or H:MM:SS, with optional decimals. " +
        "Up and Down move it by 1 second, with Shift by 0.1",
    });
  const start = timeField("start");
  const end = timeField("end");

  // A time with a button that replaces it with the playback position.
  function timeControl(label, field, key) {
    const now = button("Now", () => setNow(field));
    now.title = `Set ${label.toLowerCase()} to the playback position (${key})`;
    // Tab goes from one time to the next. S and E do the same as these buttons.
    now.tabIndex = -1;
    now.setAttribute("aria-label", `Now: set ${label.toLowerCase()}`);
    return element(
      "div",
      { className: "time" },
      element("label", {}, ...hinted(label), field),
      now,
    );
  }

  const radio = (value) =>
    element("input", { type: "radio", name: "mode", value });
  const modeOption = (label, input) =>
    element(
      "label",
      { title: `${label} clip (${label[0]})` },
      input,
      element("span", {}, ...hinted(label)),
    );
  const video = radio("video");
  const audio = radio("audio");
  video.checked = true;
  const mode = element(
    "div",
    { className: "mode" },
    modeOption("Video", video),
    modeOption("Audio", audio),
  );
  mode.setAttribute("role", "radiogroup");
  mode.setAttribute("aria-label", "Clip type");
  const quickButtons = QUICK_CLIPS.map((length) => {
    const quick = button(`${length}s`, () => clipLast(length));
    quick.title = `Clip the last ${length} seconds`;
    return quick;
  });
  const submit = element(
    "button",
    {
      type: "submit",
      className: "primary",
      title: "Clip the selected range (C, or Enter in a time field)",
    },
    ...hinted("Clip"),
  );
  const setupReason = element("div");
  const setup = element(
    "div",
    { className: "setup" },
    setupReason,
    button("Set API key", setKey, "primary"),
  );
  const status = element("div", { className: "status" });
  status.setAttribute("role", "status");
  const timeError = element("div", { className: "error" });
  timeError.setAttribute("role", "alert");
  const recent = element("div", { className: "recent" });
  const recentError = element("div", { className: "error" });
  const showMore = button("Show more", clips.showMore);
  const history = element(
    "details",
    { className: "history", hidden: true },
    element("summary", { title: "Show or hide your clips (R)" }, ...hinted("Recent")),
    recent,
    showMore,
  );
  const collapseButton = button("–", collapse, "icon");
  collapseButton.setAttribute("aria-label", "Collapse");
  collapseButton.title = "Collapse (Esc or Alt+C)";
  const previewButton = button("", preview);
  previewButton.append(...hinted("Preview"));
  previewButton.title = "Play the selected range (P)";

  const form = element(
    "form",
    { className: "panel", onsubmit: clipSelection },
    element("div", { className: "header" }, "Clip this video", collapseButton),
    setup,
    element("div", { className: "quick" }, "Last", ...quickButtons),
    element(
      "div",
      { className: "times" },
      timeControl("Start", start, "S"),
      timeControl("End", end, "E"),
    ),
    timeError,
    mode,
    element(
      "div",
      { className: "actions" },
      previewButton,
      submit,
    ),
    status,
    recentError,
    history,
  );
  const pill = button("Clip", expand, "pill");
  pill.title = "Clip this video (Alt+C)";
  const playerButton = YouTube.createButton(
    "Clip with ytclip (Alt+C)",
    (event) => {
      if (expanded) return collapse();
      expand();
      // After a click, leave the keyboard to YouTube's own shortcuts.
      if (event.detail === 0) start.focus();
    },
  );
  const root = element("div", { className: "root" }, pill, form);
  const host = element("div");
  host
    .attachShadow({ mode: "open" })
    .append(element("style", { textContent: ClipStyles }), root);
  // Keep typing in the form from triggering YouTube's keyboard shortcuts.
  for (const type of ["keydown", "keypress", "keyup"]) {
    root.addEventListener(type, (event) => {
      event.stopPropagation();
      if (type === "keydown") panelShortcut(event);
    });
  }

  const rows = new Map();
  let expanded = false;
  let startFresh = true;
  // The last result: "ready", "copied" or "failed".
  let result = "";
  // Clips made since this page loaded. Only their own tab copies their links.
  const submitted = new Set();
  let page = YouTube.page();
  // The page whose video the server was last told to look up.
  let prepared = "";
  let stopPreview = () => {};

  function currentVideo() {
    if (YouTube.adPlaying()) throw Error("Wait for the ad to finish");
    const video = YouTube.video();
    if (!video) throw Error("No video playing");
    return video;
  }

  // Look the video up while the user chooses the times, so the clip starts faster.
  function prepare() {
    if (!clips.key() || !page || prepared === page) return;
    if (YouTube.page() !== page) return;
    prepared = page;
    clips.lookup(location.href);
  }

  // No time or button needs these letters, so they work throughout the panel.
  function panelShortcut(event) {
    if (!expanded || event.ctrlKey || event.altKey || event.metaKey) return;
    const actions = {
      escape: collapse,
      s: () => setNow(start),
      e: () => setNow(end),
      v: () => (video.checked = true),
      a: () => (audio.checked = true),
      p: preview,
      // Like Enter, this lets the browser check the fields first.
      c: () => form.requestSubmit(),
      r: () => (history.open = !history.open),
    };
    const action = actions[event.key.toLowerCase()];
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  }

  // Alt+C opens and closes the panel. On a Mac, it types "ç".
  function pageShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (!["c", "ç"].includes(event.key.toLowerCase())) return;
    const { target } = event;
    const typing =
      target.isContentEditable || target.matches("input, textarea, select");
    // The panel can only be used on video pages, outside fullscreen.
    const available = expanded || YouTube.page();
    if (typing || !available || document.fullscreenElement) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (expanded) return collapse();
    expand();
    start.focus();
  }

  function setNow(field) {
    capture(field);
    prepare();
  }

  // Move a time with the arrow keys and take the video there, playing or not.
  function nudge(field, event) {
    const direction = { ArrowUp: 1, ArrowDown: -1 }[event.key];
    if (!direction || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (!field.value.trim()) return setNow(field);
    prepare();
    stopPreview();
    // An ad's position and length say nothing about the video.
    const player = YouTube.adPlaying() ? null : YouTube.video();
    try {
      const step = direction * (event.shiftKey ? FINE_STEP : STEP);
      const ms = ClipCore.time(field.value);
      const seconds = ClipCore.nudge(ms, step, player?.duration) / 1000;
      field.value = ClipCore.formatTime(seconds);
      startFresh = false;
      timeError.textContent = "";
      if (!player) return;
      // Reaching the end would make YouTube play the next video.
      const { duration } = player;
      if (seconds > duration - 1) player.pause();
      player.currentTime = Number.isFinite(duration)
        ? Math.max(0, Math.min(seconds, duration - 0.1))
        : seconds;
    } catch (error) {
      timeError.textContent = error.message;
    }
  }

  // Use whole seconds, and keep the current moment within the clip.
  function capture(field) {
    try {
      const { currentTime, duration } = currentVideo();
      const round = field === end ? Math.ceil : Math.floor;
      const seconds = ClipCore.wholeSeconds(currentTime, round, duration);
      field.value = ClipCore.formatTime(seconds);
      startFresh = false;
      timeError.textContent = "";
    } catch (error) {
      timeError.textContent = error.message;
    }
  }

  function selectedRange() {
    const duration = YouTube.adPlaying() ? undefined : YouTube.video()?.duration;
    return ClipCore.range(start.value, end.value, duration);
  }

  // Play the selected range once in YouTube's player.
  async function preview() {
    prepare();
    stopPreview();
    try {
      const video = currentVideo();
      const { start_ms, end_ms } = selectedRange();
      timeError.textContent = "";
      let previous = start_ms;
      const onTimeUpdate = () => {
        if (YouTube.adPlaying()) return;
        const ms = video.currentTime * 1000;
        // Shorts start over when they end.
        const looped = previous >= end_ms - 1000 && ms < previous - 1000;
        previous = ms;
        if (!looped && ms >= start_ms - 1000 && ms < end_ms) return;
        stopPreview();
        // Further away, the user has moved to another part of the video.
        if (looped || (ms >= end_ms && ms < end_ms + 1000)) video.pause();
      };
      stopPreview = () => {
        video.removeEventListener("timeupdate", onTimeUpdate);
        stopPreview = () => {};
      };
      video.currentTime = start_ms / 1000;
      video.addEventListener("timeupdate", onTimeUpdate);
      await video.play();
    } catch (error) {
      // Paused before it could start.
      if (error.name === "AbortError") return;
      stopPreview();
      timeError.textContent = error.message;
    }
  }

  for (const field of [start, end]) {
    field.oninput = () => {
      prepare();
      startFresh = false;
      timeError.textContent = "";
    };
    field.onkeydown = (event) => nudge(field, event);
    field.onblur = () => {
      if (!field.value) return;
      try {
        field.value = ClipCore.formatTime(ClipCore.time(field.value) / 1000);
        timeError.textContent = "";
      } catch (error) {
        timeError.textContent = error.message;
      }
    };
  }

  function expand() {
    handleNavigation();
    const opening = !expanded;
    // Keep the panel small, unless there is a clip to follow or a result to see.
    if (opening) history.open = clips.hasPending() || Boolean(result);
    expanded = true;
    result = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
      // The user has not chosen this time, so replace it when opening again.
      startFresh = true;
    }
    render();
    clips.refresh();
  }

  // Copy the link only now: before, chat apps would preview a missing page.
  function finish(job) {
    if (job.state !== "completed") return announce("failed");
    if (!submitted.has(job.id)) return announce("ready");
    GM_setClipboard(clips.shareLink(job));
    announce("copied");
    if (expanded) status.textContent = "Clip ready, link copied";
  }

  // Shown by the pill until the panel is opened. The clip being ready is the
  // least important: it must not hide a failure or what the clipboard contains.
  function announce(outcome) {
    if (!expanded && (outcome !== "ready" || !result)) result = outcome;
  }

  function collapse() {
    expanded = false;
    status.textContent = "";
    render();
  }

  // Also called without a change of video.
  function handleNavigation() {
    const next = YouTube.page();
    if (next !== page) {
      page = next;
      stopPreview();
      expanded = false;
      startFresh = true;
      start.value = "";
      end.value = "";
      timeError.textContent = "";
      status.textContent = "";
    }
    render();
  }

  function createRow(job) {
    const state = element("span");
    const views = element("span", { className: "views" });
    const openClip = element("a", {
      className: "link",
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Open",
    });
    const share = button(
      "Copy link",
      () => {
        GM_setClipboard(clips.shareLink(job));
        status.textContent = "Share link copied";
      },
      "link",
    );
    const remove = button("Delete", () => deleteClip(job), "link");
    const progress = element("progress", { max: 100 });
    const title = job.title || "Untitled video";
    const range = [job.start_ms, job.end_ms]
      .map((ms) => ClipCore.formatTime(ms / 1000))
      .join("–");
    const node = element(
      "div",
      { className: "job" },
      element(
        "div",
        { className: "summary" },
        element("a", {
          className: "title",
          href: `${job.url}&t=${Math.floor(job.start_ms / 1000)}s`,
          target: "_blank",
          rel: "noopener noreferrer",
          textContent: title,
          title: `Open on YouTube: ${title}`,
        }),
        views,
      ),
      element(
        "div",
        { className: "details" },
        element("span", { className: "range", textContent: range }),
        state,
        openClip,
        share,
        remove,
      ),
      progress,
    );
    return {
      node,
      update(next) {
        job = next;
        const completed = job.state === "completed";
        state.textContent = completed ? "" : describe(job);
        views.hidden = !completed;
        views.textContent = job.views === 1 ? "1 view" : `${job.views} views`;
        state.className = job.state === "failed" ? "error" : "";
        progress.hidden = !ClipCore.isPending(job);
        // Without a value, the bar stays empty.
        if (job.progress == null) progress.removeAttribute("value");
        else progress.value = job.progress;
        openClip.hidden = !completed;
        share.hidden = !completed;
        remove.textContent = ClipCore.isPending(job) ? "Cancel" : "Delete";
        if (completed) openClip.href = clips.shareLink(job);
      },
    };
  }

  async function deleteClip(job) {
    const question = ClipCore.isPending(job)
      ? "Cancel this clip?"
      : "Delete this clip? Its share link will stop working.";
    if (!confirm(question)) return;
    try {
      await clips.remove(job);
      status.textContent = "";
    } catch (error) {
      status.textContent = `Could not delete the clip: ${error.message}`;
    }
    clips.refresh();
  }

  function describe(job) {
    if (job.state === "failed") return job.error || "failed";
    const progress = job.progress == null ? "" : ` ${job.progress.toFixed(0)}%`;
    return `${job.phase}${progress}`;
  }

  // Update rows in place so polling never interrupts a click on another clip.
  function renderJobs() {
    const jobs = clips.jobs();
    for (const [id, row] of rows) {
      if (jobs.some((job) => job.id === id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    let next = null;
    for (const job of [...jobs].reverse()) {
      let row = rows.get(job.id);
      if (!row) {
        row = createRow(job);
        rows.set(job.id, row);
        recent.insertBefore(row.node, next);
      }
      next = row.node;
      row.update(job);
    }
    history.hidden = jobs.length === 0;
    showMore.hidden = !clips.canShowMore();
    recentError.textContent = clips.error();
  }

  function render() {
    const clipping = clips.hasPending();
    const active = clips.jobs().find(
      (job) => ClipCore.isPending(job) && job.progress != null,
    );
    const progress = active ? ` ${active.progress.toFixed(0)}%` : "…";
    const idle = result === "copied" ? "Link copied" : `Clip ${result}`.trim();
    pill.textContent = clipping ? `Clipping${progress}` : idle;
    pill.className = `pill ${clipping ? "busy" : result}`;
    // The pill reports progress and results, and replaces the player's button
    // where that is missing.
    const mounted = YouTube.mountButton(playerButton);
    playerButton.setAttribute("aria-expanded", String(expanded));
    pill.hidden = expanded || (mounted && !clipping && !result);
    form.hidden = !expanded;
    setup.hidden = Boolean(clips.key()) && !clips.keyRejected();
    setupReason.textContent = clips.keyRejected()
      ? "The server did not accept your API key."
      : "An API key is required to create clips.";
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || clipping || result);
    renderJobs();
  }

  async function clipSelection(event) {
    event.preventDefault();
    // Prefill new times next. Quick clips keep the ones the user chose.
    if (await submitClip(selectedRange)) startFresh = true;
  }

  function clipLast(length) {
    return submitClip(() => {
      const { currentTime, duration } = currentVideo();
      if (duration === Infinity) throw Error("Livestreams cannot be clipped");
      return ClipCore.lastRange(length, currentTime);
    });
  }

  function setSubmitting(submitting) {
    for (const node of [submit, ...quickButtons]) node.disabled = submitting;
  }

  // Returns whether the clip was accepted while its video is still open.
  async function submitClip(chooseRange) {
    if (submit.disabled) return false;
    if (YouTube.page() !== page) {
      handleNavigation();
      return false;
    }
    setSubmitting(true);
    const submittedPage = page;
    try {
      const range = chooseRange();
      status.textContent = "Submitting";
      // Accepted clips are tracked even if the user has moved on.
      const id = await clips.create({
        url: location.href,
        ...range,
        mode: audio.checked ? "audio" : "video",
        title: YouTube.title(),
      });
      submitted.add(id);
      render();
      const samePage = page === submittedPage;
      if (samePage) collapse();
      clips.refresh();
      return samePage;
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        announce("failed");
      }
      // The key can have been rejected.
      render();
      return false;
    } finally {
      setSubmitting(false);
    }
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  GM_registerMenuCommand("Clip this video", expand);
  YouTube.onNavigate(handleNavigation);
  document.addEventListener("fullscreenchange", render);
  // Capture, to come before the panel and YouTube.
  document.addEventListener("keydown", pageShortcut, true);
  document.body.append(host);
  render();
  if (clips.hasPending()) clips.refresh();
})();
