// ==UserScript==
// @name         YouTube clipper
// @namespace    ytclip
// @version      0.1.5
// @description  Export short YouTube video or audio clips
// @updateURL    https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @downloadURL  https://github.com/aci2n/ytclip/raw/refs/heads/master/client/dist/ytclip.user.js
// @match        https://www.youtube.com/*
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @sandbox      DOM
// @inject-into  content
// @connect      ytclip.i2n.duckdns.org
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==
const ClipCore = {
  server(value) {
    const u = new URL(value.trim());
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/" ||
      (u.protocol !== "https:" &&
        !(
          u.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
        ))
    ) {
      throw Error("Use an HTTPS origin, or HTTP on loopback");
    }
    return u.origin;
  },
  time(value) {
    if (
      (value.length !== 5 && value.length !== 8) ||
      !/^(?:[0-9]{2}:)?[0-5][0-9]:[0-5][0-9]$/.test(value)
    ) {
      throw Error("Use MM:SS or HH:MM:SS");
    }
    return (
      value
        .split(":")
        .reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000
    );
  },
  formatTime(seconds) {
    const total = Math.floor(seconds);
    if (!Number.isFinite(total) || total < 0 || total >= 100 * 3600) {
      throw Error("Playback time is outside the supported range");
    }
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const parts = [minutes, total % 60];
    if (hours > 0) parts.unshift(hours);
    return parts.map((part) => String(part).padStart(2, "0")).join(":");
  },
  request(url, start, end, mode, precise) {
    const start_ms = this.time(start),
      end_ms = this.time(end);
    if (end_ms <= start_ms) throw Error("End must be after start");
    return { url, start_ms, end_ms, mode, precise };
  },
};
if (typeof module !== "undefined") module.exports = ClipCore;
(() => {
  const DEFAULT_SERVER = "https://ytclip.i2n.duckdns.org";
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

  function open() {
    generation++;
    clearTimeout(timer);
    panel?.remove();
    // Credentials never enter the YouTube page DOM. Snapshot trusted settings.
    const base = ClipCore.server(
      GM_getValue("server", DEFAULT_SERVER),
    );
    const key = GM_getValue("key", "");
    const timeField = (name) =>
      element("input", {
        name,
        required: true,
        placeholder: "MM:SS or HH:MM:SS",
        size: 18,
      });
    const start = timeField("start");
    const end = timeField("end");
    const mode = element(
      "select",
      { name: "mode" },
      element("option", { value: "video", textContent: "Video + audio" }),
      element("option", { value: "audio", textContent: "Audio" }),
    );
    const precise = element("input", { type: "checkbox", name: "precise" });
    const submit = element("button", { type: "submit", textContent: "Clip" });
    const close = element("button", { type: "button", textContent: "Close" });
    const status = element("p");
    status.setAttribute("role", "status");
    const timeError = element("p");
    timeError.setAttribute("role", "alert");
    function capture(field) {
      const video = document.querySelector("video");
      if (!video) {
        timeError.textContent = "No video playing";
        return;
      }
      try {
        field.value = ClipCore.formatTime(video.currentTime);
        timeError.textContent = "";
      } catch (error) {
        timeError.textContent = error.message;
      }
    }
    for (const field of [start, end]) {
      field.oninput = () => {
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
    const captureStart = element("button", {
      type: "button",
      textContent: "Use current time",
      onclick: () => capture(start),
    });
    const captureEnd = element("button", {
      type: "button",
      textContent: "Use current time",
      onclick: () => capture(end),
    });
    const openClip = element("a", {
      target: "_blank",
      rel: "noopener noreferrer",
      textContent: "Open clip",
      hidden: true,
    });
    const share = element("button", {
      type: "button",
      textContent: "Copy share link",
      hidden: true,
    });
    const form = element(
      "form",
      {},
      element("p", { textContent: "YouTube clipper" }),
      element(
        "p",
        {},
        element("label", {}, "Start ", start),
        " ",
        captureStart,
      ),
      element("p", {}, element("label", {}, "End ", end), " ", captureEnd),
      timeError,
      mode,
      " ",
      element("label", {}, precise, " Precise cut (slower)"),
      element("p", {}, submit, " ", close),
      status,
      openClip,
      " ",
      share,
    );
    panel = element("dialog", {}, form);
    document.body.append(panel);
    panel.showModal();
    start.value = "00:00";
    if (document.querySelector("video")) capture(start);
    const stop = () => {
      generation++;
      clearTimeout(timer);
      panel.remove();
    };
    close.onclick = stop;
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
          const url = server + job.download_url;
          openClip.href = url;
          openClip.hidden = false;
          share.hidden = false;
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
      openClip.hidden = true;
      openClip.removeAttribute("href");
      share.hidden = true;
      submit.disabled = true;
      try {
        if (!key)
          throw Error(
            "Configure your API key through the Tampermonkey settings menu first",
          );
        const body = ClipCore.request(
          location.href,
          start.value,
          end.value,
          mode.value,
          precise.checked,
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
        submit.disabled = false;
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
