(() => {
  const clips = createClips({
    onChange: () => render(),
    onFinished: (job) => announce(job.state === "completed" ? "ready" : "failed"),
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

  const timeField = (name) =>
    element("input", {
      name,
      required: true,
      placeholder: "M:SS",
      title: "M:SS or H:MM:SS, with optional decimals",
    });
  const start = timeField("start");
  const end = timeField("end");
  const mode = element(
    "select",
    { name: "mode" },
    element("option", { value: "video", textContent: "Video" }),
    element("option", { value: "audio", textContent: "Audio only" }),
  );
  mode.setAttribute("aria-label", "Clip type");
  const submit = element("button", {
    type: "submit",
    textContent: "Clip",
    className: "primary",
  });
  const setup = element(
    "div",
    { className: "setup" },
    "An API key is required to create clips.",
    button("Set API key", setKey, "primary"),
  );
  const status = element("div", { className: "status" });
  status.setAttribute("role", "status");
  const timeError = element("div", { className: "error" });
  timeError.setAttribute("role", "alert");
  const recentTitle = element("div", {
    className: "heading",
    textContent: "Recent",
    hidden: true,
  });
  const recent = element("div", { className: "recent" });
  const recentError = element("div", { className: "error" });
  const showMore = button("Show more", clips.showMore);
  const changeKey = button("API key", setKey, "link");
  const collapseButton = button("–", collapse, "icon");
  collapseButton.setAttribute("aria-label", "Collapse");

  const form = element(
    "form",
    { className: "panel", onsubmit: submitClip },
    element("div", { className: "header" }, "YouTube clipper", changeKey, collapseButton),
    setup,
    element(
      "div",
      { className: "times" },
      element("label", {}, "Start", start),
      element("label", {}, "End", end),
      button("Set start", () => {
        capture(start);
        prepare();
      }),
      button("Set end", () => {
        capture(end);
        prepare();
      }),
    ),
    timeError,
    mode,
    element(
      "div",
      { className: "actions" },
      button("Preview", preview),
      submit,
    ),
    status,
    recentTitle,
    recentError,
    recent,
    showMore,
  );
  const pill = button("Clip", expand, "pill");
  const root = element("div", { className: "root" }, pill, form);
  const host = element("div");
  host
    .attachShadow({ mode: "open" })
    .append(element("style", { textContent: ClipStyles }), root);
  // Keep typing in the form from triggering YouTube's keyboard shortcuts.
  for (const type of ["keydown", "keypress", "keyup"]) {
    root.addEventListener(type, (event) => {
      event.stopPropagation();
      if (type === "keydown" && event.key === "Escape") collapse();
    });
  }

  const rows = new Map();
  let expanded = false;
  let startFresh = true;
  let result = "";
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

  function capture(field) {
    try {
      field.value = ClipCore.formatTime(currentVideo().currentTime);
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
    expanded = true;
    result = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
    }
    render();
    clips.refresh();
  }

  // Shown by the pill until the panel is opened. A failure outranks a success.
  function announce(outcome) {
    if (!expanded && result !== "failed") result = outcome;
  }

  function collapse() {
    expanded = false;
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
        GM_setClipboard(job.base + job.share_url);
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
        if (completed) openClip.href = job.base + job.share_url;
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
    recentTitle.hidden = jobs.length === 0;
    showMore.hidden = !clips.canShowMore();
    recentError.textContent = clips.error();
  }

  function render() {
    const clipping = clips.hasPending();
    const active = clips.jobs().find(
      (job) => ClipCore.isPending(job) && job.progress != null,
    );
    const progress = active ? ` ${active.progress.toFixed(0)}%` : "…";
    pill.textContent = clipping ? `Clipping${progress}` : `Clip ${result}`.trim();
    pill.className = `pill ${clipping ? "busy" : result}`;
    pill.hidden = expanded;
    form.hidden = !expanded;
    const hasKey = Boolean(clips.key());
    setup.hidden = hasKey;
    changeKey.hidden = !hasKey;
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || clipping || result);
    renderJobs();
  }

  async function submitClip(event) {
    event.preventDefault();
    if (submit.disabled) return;
    if (YouTube.page() !== page) {
      handleNavigation();
      return;
    }
    submit.disabled = true;
    const submittedPage = page;
    try {
      const range = selectedRange();
      status.textContent = "Submitting";
      // Accepted clips are tracked even if the user has moved on.
      await clips.create({
        url: location.href,
        ...range,
        mode: mode.value,
        title: YouTube.title(),
      });
      render();
      if (page === submittedPage) {
        startFresh = true;
        status.textContent = "";
        collapse();
      }
      clips.refresh();
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        announce("failed");
        render();
      }
    } finally {
      submit.disabled = false;
    }
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  GM_registerMenuCommand("Clip this video", expand);
  YouTube.onNavigate(handleNavigation);
  document.addEventListener("fullscreenchange", render);
  document.body.append(host);
  render();
  if (clips.hasPending()) clips.refresh();
})();
