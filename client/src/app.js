(() => {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
  const MIN_DELAY = 1000;
  const MAX_DELAY = 15000;
  const PENDING_LIFETIME = 24 * 60 * 60 * 1000;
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
          try {
            const body = JSON.parse(r.responseText);
            if (r.status >= 400)
              throw Object.assign(Error(body.error || `HTTP ${r.status}`), {
                status: r.status,
              });
            resolve(body);
          } catch (e) {
            reject(e);
          }
        },
        onerror: () => reject(Error("Network error")),
        ontimeout: () => reject(Error("Request timed out")),
      });
    });
  function configure() {
    const server = prompt(
      "Clip server URL (HTTPS, or loopback HTTP)",
      GM_getValue("server", DEFAULT_SERVER),
    );
    if (server === null) return;
    let base;
    try {
      base = ClipCore.server(server);
    } catch (e) {
      alert(e.message);
      return;
    }
    const key = prompt(
      "API key (stored privately by Tampermonkey)",
      GM_getValue("key", ""),
    );
    if (key === null) return;
    GM_setValue("server", base);
    GM_setValue("key", key.trim());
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
      placeholder: "MM:SS",
      title: "MM:SS or HH:MM:SS",
    });
  const start = timeField("start");
  const end = timeField("end");
  const mode = element(
    "select",
    { name: "mode" },
    element("option", { value: "video", textContent: "Video + audio" }),
    element("option", { value: "audio", textContent: "Audio" }),
  );
  mode.setAttribute("aria-label", "Clip type");
  const submit = element("button", {
    type: "submit",
    textContent: "Clip",
    className: "primary",
  });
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
  const collapseButton = button("–", collapse, "collapse");
  collapseButton.setAttribute("aria-label", "Collapse");

  const form = element(
    "form",
    { className: "panel", onsubmit: submitClip },
    element("div", { className: "header" }, "YouTube clipper", collapseButton),
    element(
      "div",
      { className: "times" },
      element("label", {}, "Start", start),
      element("label", {}, "End", end),
      button("Set start", () => capture(start)),
      button("Set end", () => capture(end)),
    ),
    timeError,
    element("div", { className: "actions" }, mode, submit),
    status,
    recentTitle,
    recent,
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
  let pendingIds = new Set();
  let expanded = false;
  let startFresh = true;
  let notice = "";
  let page = currentPage();
  let timer;
  let polling = false;
  let delay = MIN_DELAY;

  function currentPage() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
    if (url.pathname.startsWith("/shorts/")) return url.pathname;
    return "";
  }

  function capture(field) {
    // YouTube can keep the hidden watch player around while showing a Short.
    const player = page.startsWith("/shorts/")
      ? "#shorts-player"
      : "#movie_player";
    const video =
      document.querySelector(`${player} video`) ||
      document.querySelector("video");
    if (!video) {
      timeError.textContent = "No video playing";
      return;
    }
    try {
      field.value = ClipCore.formatTime(video.currentTime);
      startFresh = false;
      timeError.textContent = "";
    } catch (error) {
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
    notice = "";
    if (opening && startFresh) {
      end.value = "";
      capture(start);
    }
    render();
    startPolling();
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
      expanded = false;
      startFresh = true;
      start.value = "";
      end.value = "";
      timeError.textContent = "";
      status.textContent = "";
    }
    render();
  }

  function loadJobs() {
    return ClipCore.recentJobs(GM_getValue("jobs", []), Date.now());
  }

  function saveJobs(jobs) {
    GM_setValue("jobs", ClipCore.recentJobs(jobs, Date.now()));
    render();
  }

  // Reload before writing because other tabs share this list.
  function updateJob(id, changes) {
    saveJobs(
      loadJobs().map((job) => (job.id === id ? { ...job, ...changes } : job)),
    );
  }

  function createRow(job) {
    const url = () => job.base + job.download_url;
    const state = element("span");
    const openClip = element("a", {
      className: "link",
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Open",
    });
    const share = button(
      "Copy link",
      () => {
        GM_setClipboard(url());
        status.textContent = "Share link copied";
      },
      "link",
    );
    const progress = element("progress", { max: 100 });
    const node = element(
      "div",
      { className: "job" },
      element("div", {
        className: "title",
        textContent: job.title,
        title: job.title,
      }),
      element(
        "div",
        { className: "details" },
        element("span", { className: "range", textContent: job.range }),
        state,
        openClip,
        share,
      ),
      progress,
    );
    return {
      node,
      update(next) {
        job = next;
        const completed = job.state === "completed";
        state.textContent = completed ? "" : describe(job);
        state.className = job.state === "failed" ? "error" : "";
        progress.hidden = !ClipCore.isPending(job);
        // Without a value, the bar stays empty.
        if (job.progress == null) progress.removeAttribute("value");
        else progress.value = job.progress;
        openClip.hidden = !completed;
        share.hidden = !completed;
        if (completed) openClip.href = url();
      },
    };
  }

  function describe(job) {
    if (job.state === "failed") return job.error || "failed";
    const progress = job.progress == null ? "" : ` ${job.progress.toFixed(0)}%`;
    return `${job.phase}${progress}`;
  }

  // Update rows in place so polling never interrupts a click on another clip.
  function renderJobs(jobs) {
    for (const [id, row] of rows) {
      if (jobs.some((job) => job.id === id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    for (const job of [...jobs].reverse()) {
      let row = rows.get(job.id);
      if (!row) {
        row = createRow(job);
        rows.set(job.id, row);
        recent.prepend(row.node);
      }
      row.update(job);
    }
    recentTitle.hidden = jobs.length === 0;
  }

  function render() {
    const jobs = loadJobs();
    const pending = jobs.filter(ClipCore.isPending);
    const active = pending.find((job) => job.progress != null);
    // Compare with the last render to notice jobs finished by any tab.
    for (const job of jobs) {
      if (!pendingIds.has(job.id) || ClipCore.isPending(job)) continue;
      notice = job.state === "completed" ? "Clip ready" : "Clip failed";
    }
    pendingIds = new Set(pending.map((job) => job.id));
    if (pending.length > 0) {
      pill.textContent = active
        ? `Clipping ${active.progress.toFixed(0)}%`
        : "Clipping…";
      pill.className = "pill busy";
    } else {
      pill.textContent = notice || "Clip";
      pill.className = `pill ${notice.replace("Clip ", "")}`;
    }
    pill.hidden = expanded;
    form.hidden = !expanded;
    root.hidden =
      Boolean(document.fullscreenElement) ||
      !(page || expanded || pending.length > 0 || notice);
    renderJobs(jobs);
  }

  function startPolling() {
    delay = MIN_DELAY;
    if (!polling) poll();
  }

  async function poll() {
    clearTimeout(timer);
    render();
    const pending = loadJobs().filter(ClipCore.isPending);
    if (pending.length === 0) return;
    polling = true;
    const results = await Promise.all(pending.map(refresh));
    polling = false;
    delay = results.every(Boolean)
      ? MIN_DELAY
      : Math.min(delay * 2, MAX_DELAY);
    if (loadJobs().some(ClipCore.isPending)) timer = setTimeout(poll, delay);
  }

  // Return false after a temporary failure so polling backs off.
  async function refresh({ base, id }) {
    try {
      const job = await api(base, `/api/jobs/${id}`);
      updateJob(id, {
        state: job.state,
        phase: job.phase,
        progress: job.progress,
        error: job.error,
        download_url: job.download_url,
        ...(job.expires_at ? { expires_at: job.expires_at } : {}),
      });
      return true;
    } catch (error) {
      if (error.status === 404) {
        saveJobs(loadJobs().filter((job) => job.id !== id));
        return true;
      }
      if (error.status >= 400 && error.status < 500 && error.status !== 429) {
        updateJob(id, { state: "failed", error: error.message });
        return true;
      }
      return false;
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
        throw Error(
          "Configure your API key through the userscript manager's menu first",
        );
      }
      const base = ClipCore.server(GM_getValue("server", DEFAULT_SERVER));
      const body = ClipCore.request(
        location.href,
        start.value,
        end.value,
        mode.value,
      );
      const title = document.title
        .replace(/^\(\d+\+?\) /, "")
        .replace(/ - YouTube$/, "");
      const range = `${start.value}–${end.value}`;
      status.textContent = "Submitting";
      const { id } = await api(base, "/api/jobs", "POST", body, key);
      // Remember accepted jobs even if the user has moved on.
      // Give up on them after a day if their server never reports a result.
      const expires_at = new Date(Date.now() + PENDING_LIFETIME).toISOString();
      saveJobs([
        { base, id, title, range, state: "queued", phase: "queued", expires_at },
        ...loadJobs(),
      ]);
      if (page === submittedPage) {
        startFresh = true;
        status.textContent = "";
      }
      startPolling();
    } catch (error) {
      if (page === submittedPage) {
        status.textContent = error.message;
      } else {
        status.textContent = `Previous clip: ${error.message}`;
        notice = "Clip failed";
        render();
      }
    } finally {
      submit.disabled = false;
    }
  }

  GM_registerMenuCommand("Configure clip server and API key", configure);
  GM_registerMenuCommand("Clip this video", expand);
  document.addEventListener("yt-navigate-finish", handleNavigation);
  document.addEventListener("fullscreenchange", render);
  document.body.append(host);
  render();
  startPolling();
})();
