(() => {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
  const MIN_DELAY = 1000;
  const MAX_DELAY = 15000;
  const MAX_LISTED = 100;
  const api = (base, path, method = "GET", data, key) =>
    new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        url: base + path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        data: data ? JSON.stringify(data) : undefined,
        timeout: 15000,
        onload: (r) => {
          let body;
          try {
            body = JSON.parse(r.responseText);
          } catch {
            // Proxies and routing errors do not always return JSON.
          }
          if (r.status < 400 && body) return resolve(body);
          const message = body?.error || `Server error (HTTP ${r.status})`;
          reject(Object.assign(Error(message), { status: r.status }));
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  // Credentials use native dialogs, which YouTube's page cannot read.
  function setKey() {
    const key = prompt(
      "API key (stored privately by your userscript manager)",
      GM_getValue("key", ""),
    );
    if (key === null) return;
    GM_setValue("key", key.trim());
    status.textContent = "";
    resetClips();
  }

  function setServer() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      GM_getValue("server", DEFAULT_SERVER),
    );
    if (server === null) return;
    let base;
    try {
      base = ClipCore.server(server);
    } catch (error) {
      alert(error.message);
      return;
    }
    if (base === GM_getValue("server", DEFAULT_SERVER)) return;
    // Clear the key first: other tabs must not send it to the new server.
    GM_setValue("key", "");
    GM_setValue("server", base);
    resetClips();
    setKey();
  }

  // Clips belong to the previous key or server.
  function resetClips() {
    jobs = [];
    toastText.textContent = "";
    setPending([]);
    render();
    refresh();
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
  const showMore = button("Show more", () => {
    limit = MAX_LISTED;
    refresh();
  });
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
      button("Set start", () => capture(start)),
      button("Set end", () => capture(end)),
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
  const toastText = element("span");
  const toastCopy = button("Copy link", copyToastLink, "link");
  const toastClose = button("✕", dismiss, "icon");
  toastClose.setAttribute("aria-label", "Dismiss");
  const toast = element("div", { className: "toast" }, toastText, toastCopy, toastClose);
  toast.setAttribute("role", "status");
  const root = element("div", { className: "root" }, toast, pill, form);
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
  let jobs = [];
  let limit = 20;
  // Remembered across page loads to resume polling and announce results.
  let pendingIds = new Set(storedPending());
  let expanded = false;
  let startFresh = true;
  let toastLink = "";
  let page = currentPage();
  let timer;
  let loading = false;
  let reload = false;
  let delay = MIN_DELAY;
  let stopPreview = () => {};

  function currentPage() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
    if (url.pathname.startsWith("/shorts/")) return url.pathname;
    return "";
  }

  // YouTube can keep the hidden watch player around while showing a Short.
  function player() {
    return page.startsWith("/shorts/") ? "#shorts-player" : "#movie_player";
  }

  function playerVideo() {
    return document.querySelector(`${player()} video`);
  }

  // Ads play in the same element as the video, with their own times.
  function adPlaying() {
    return Boolean(document.querySelector(`${player()}.ad-showing`));
  }

  function currentVideo() {
    if (adPlaying()) throw Error("Wait for the ad to finish");
    const video = playerVideo() || document.querySelector("video");
    if (!video) throw Error("No video playing");
    return video;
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
    const duration = adPlaying() ? undefined : playerVideo()?.duration;
    return ClipCore.range(start.value, end.value, duration);
  }

  // Play the selected range once in YouTube's player.
  async function preview() {
    stopPreview();
    try {
      const video = currentVideo();
      const { start_ms, end_ms } = selectedRange();
      timeError.textContent = "";
      let previous = start_ms;
      const onTimeUpdate = () => {
        if (adPlaying()) return;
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
    toastText.textContent = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
    }
    render();
    refresh();
  }

  // Tell the user about a finished clip while the panel is closed.
  function notify(text, link = "") {
    if (expanded) return;
    toastText.textContent = text;
    toastLink = link;
    render();
  }

  function dismiss() {
    toastText.textContent = "";
    render();
  }

  function copyToastLink() {
    GM_setClipboard(toastLink);
    notify("Link copied");
    setTimeout(() => {
      if (toastText.textContent === "Link copied") dismiss();
    }, 3000);
  }

  function collapse() {
    expanded = false;
    render();
  }

  // YouTube also reports navigation on initial load and for the same video.
  function handleNavigation() {
    const next = currentPage();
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

  // Tabs share this list, so read it again before changing it.
  function storedPending() {
    return GM_getValue("pending", []);
  }

  function setPending(ids) {
    pendingIds = new Set(ids);
    GM_setValue("pending", [...pendingIds]);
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
      // Another tab can have switched to a different server and key.
      if (job.base !== GM_getValue("server", DEFAULT_SERVER)) {
        throw Error("The clip server has changed");
      }
      const key = GM_getValue("key", "");
      await api(job.base, `/api/jobs/${job.id}`, "DELETE", undefined, key);
      status.textContent = "";
    } catch (error) {
      status.textContent = `Could not delete the clip: ${error.message}`;
    }
    refresh();
  }

  function describe(job) {
    if (job.state === "failed") return job.error || "failed";
    const progress = job.progress == null ? "" : ` ${job.progress.toFixed(0)}%`;
    return `${job.phase}${progress}`;
  }

  // Update rows in place so polling never interrupts a click on another clip.
  function renderJobs() {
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
    showMore.hidden = jobs.length < limit || limit === MAX_LISTED;
  }

  function render() {
    const clipping = pendingIds.size > 0;
    const active = jobs.find(
      (job) => ClipCore.isPending(job) && job.progress != null,
    );
    const progress = active ? ` ${active.progress.toFixed(0)}%` : "…";
    pill.textContent = clipping ? `Clipping${progress}` : "Clip";
    pill.className = clipping ? "pill busy" : "pill";
    toast.hidden = expanded || !toastText.textContent;
    toastCopy.hidden = !toastLink;
    pill.hidden = expanded;
    form.hidden = !expanded;
    const hasKey = Boolean(GM_getValue("key", ""));
    setup.hidden = hasKey;
    changeKey.hidden = !hasKey;
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || pendingIds.size > 0 || toastText.textContent);
    renderJobs();
  }

  async function loadJobs() {
    const key = GM_getValue("key", "");
    if (!key) {
      jobs = [];
      setPending([]);
      return;
    }
    const base = ClipCore.server(GM_getValue("server", DEFAULT_SERVER));
    const path = `/api/jobs?limit=${limit}`;
    const before = new Set(storedPending());
    const list = await api(base, path, "GET", undefined, key);
    if (
      key !== GM_getValue("key", "") ||
      base !== GM_getValue("server", DEFAULT_SERVER)
    ) {
      return;
    }
    jobs = list.jobs.map((job) => ({ ...job, base }));
    for (const job of jobs) {
      if (!pendingIds.has(job.id) || ClipCore.isPending(job)) continue;
      if (job.state === "completed") notify("Clip ready", base + job.share_url);
      else notify(`Clip failed: ${job.error}`);
    }
    // The list can predate clips accepted while it was loading.
    const added = storedPending().filter((id) => !before.has(id));
    const listed = jobs.filter(ClipCore.isPending).map((job) => job.id);
    setPending([...listed, ...added]);
  }

  // Load the clip list, then keep polling while any clip is pending.
  async function refresh() {
    clearTimeout(timer);
    if (loading) {
      reload = true;
      return;
    }
    loading = true;
    try {
      await loadJobs();
      recentError.textContent = "";
      delay = MIN_DELAY;
    } catch (error) {
      recentError.textContent = `Could not load clips: ${error.message}`;
      delay = Math.min(delay * 2, MAX_DELAY);
      const { status } = error;
      if (status >= 400 && status < 500 && status !== 429) setPending([]);
    }
    loading = false;
    render();
    if (reload) {
      reload = false;
      refresh();
    } else if (pendingIds.size > 0) {
      timer = setTimeout(refresh, delay);
    }
  }

  async function submitClip(event) {
    event.preventDefault();
    if (submit.disabled) return;
    if (currentPage() !== page) {
      handleNavigation();
      return;
    }
    submit.disabled = true;
    const submittedPage = page;
    try {
      const key = GM_getValue("key", "");
      if (!key) {
        throw Error("Set your API key first");
      }
      const base = ClipCore.server(GM_getValue("server", DEFAULT_SERVER));
      const range = selectedRange();
      const title = document.title
        .replace(/^\(\d+\+?\) /, "")
        .replace(/ - YouTube$/, "");
      status.textContent = "Submitting";
      const { id } = await api(
        base,
        "/api/jobs",
        "POST",
        {
          url: location.href,
          ...range,
          mode: mode.value,
          title,
        },
        key,
      );
      // Track accepted jobs even if the user has moved on.
      setPending([...storedPending(), id]);
      render();
      if (page === submittedPage) {
        startFresh = true;
        status.textContent = "";
        collapse();
      }
      refresh();
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        notify(`Clip failed: ${error.message}`);
      }
    } finally {
      submit.disabled = false;
    }
  }

  GM_registerMenuCommand("Set API key", setKey);
  GM_registerMenuCommand("Set clip server", setServer);
  GM_registerMenuCommand("Clip this video", expand);
  document.addEventListener("yt-navigate-finish", handleNavigation);
  document.addEventListener("fullscreenchange", render);
  document.body.append(host);
  render();
  if (pendingIds.size > 0) refresh();
})();
