(() => {
  let timer,
    panel,
    generation = 0;
  let submission = 0;
  let lastAccepted = 0;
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
      GM_getValue("server", "http://127.0.0.1:8080"),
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
  function open() {
    generation++;
    clearTimeout(timer);
    panel?.remove();
    // Credentials never enter the YouTube page DOM. Snapshot trusted settings.
    const base = ClipCore.server(
      GM_getValue("server", "http://127.0.0.1:8080"),
    );
    const key = GM_getValue("key", "");
    panel = document.createElement("dialog");
    panel.innerHTML = `
      <form>
        <p>YouTube clipper</p>
        <p>
          <label>Start <input name="start" required></label>
          <label>End <input name="end" required></label>
        </p>
        <select name="mode">
          <option value="video">Video + audio</option>
          <option value="audio">Audio</option>
        </select>
        <label>
          <input type="checkbox" name="precise">
          Precise cut (slower)
        </label>
        <p>
          <button>Clip</button>
          <button type="button" id="close">Close</button>
        </p>
        <p role="status"></p>
        <button type="button" id="download" hidden>Download</button>
        <button type="button" id="share" hidden>Copy share link</button>
      </form>
    `;
    document.body.append(panel);
    panel.showModal();
    const form = panel.querySelector("form"),
      status = panel.querySelector("[role=status]");
    const download = panel.querySelector("#download"),
      share = panel.querySelector("#share");
    form.elements.start.value = String(
      Math.floor(document.querySelector("video")?.currentTime || 0),
    );
    const stop = () => {
      generation++;
      clearTimeout(timer);
      panel.remove();
    };
    panel.querySelector("#close").onclick = stop;
    panel.oncancel = stop;
    async function poll(server, id, delay = 1000, epoch = generation) {
      if (epoch !== generation) return;
      try {
        const job = await api(server, `/api/jobs/${id}`);
        if (epoch !== generation) return;
        status.textContent =
          job.error ||
          `${job.phase}${job.progress == null ? "" : ` ${job.progress.toFixed(1)}%`}`;
        if (job.state === "completed") {
          download.hidden = false;
          share.hidden = false;
          const url = server + job.download_url;
          download.onclick = () =>
            GM_download({
              url,
              name: `${id}.${job.mode === "audio" ? "opus" : "webm"}`,
              onerror: () => {
                status.textContent =
                  "Download failed; check Tampermonkey download permissions";
              },
            });
          share.onclick = () => {
            GM_setClipboard(url);
            status.textContent =
              "Share link copied (expires seven days after completion)";
          };
          return;
        }
        if (job.state === "failed") return;
        timer = setTimeout(() => poll(server, id, 1000, epoch), 1000);
      } catch (e) {
        if (epoch !== generation) return;
        status.textContent = e.message;
        if (e.status >= 400 && e.status < 500 && e.status !== 429) {
          if (GM_getValue("lastJob", null)?.id === id)
            GM_setValue("lastJob", null);
          return;
        }
        timer = setTimeout(
          () => poll(server, id, Math.min(delay * 2, 15000), epoch),
          delay,
        );
      }
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      clearTimeout(timer);
      const epoch = ++generation;
      download.hidden = true;
      share.hidden = true;
      form.querySelector("button").disabled = true;
      try {
        if (!key)
          throw Error(
            "Configure your API key through the Tampermonkey settings menu first",
          );
        const body = ClipCore.request(
          location.href,
          form.elements.start.value,
          form.elements.end.value,
          form.elements.mode.value,
          form.elements.precise.checked,
        );
        status.textContent = "Submitting";
        const sequence = ++submission;
        const job = await api(base, "/api/jobs", "POST", body, key);
        // Preserve accepted jobs even when their dialog was closed or replaced.
        if (sequence > lastAccepted) {
          lastAccepted = sequence;
          GM_setValue("lastJob", { base, id: job.id });
        }
        if (epoch !== generation) return;
        poll(base, job.id, 1000, epoch);
      } catch (e) {
        if (epoch === generation) status.textContent = e.message;
      } finally {
        form.querySelector("button").disabled = false;
      }
    };
    const last = GM_getValue("lastJob", null);
    if (last) poll(ClipCore.server(last.base), last.id);
  }
  GM_registerMenuCommand("Configure clip server and API key", configure);
  GM_registerMenuCommand("Clip this video", open);
  document.addEventListener("yt-navigate-start", () => {
    generation++;
    clearTimeout(timer);
    panel?.remove();
  });
})();
