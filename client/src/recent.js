// The latest clips of the key, in a list that a small button opens.
function createRecent(hasKey) {
  const clock = "M3.5 4.5v4h4M3.9 8.5a8.8 8.8 0 1 1-.7 3.5M12 7.5V12l3 2";
  // The browser closes a popover with Escape or a click somewhere else.
  const list = element("div", {
    id: "ytclip-recent",
    popover: "auto",
    onbeforetoggle(event) {
      if (event.newState === "closed") return;
      if (hasKey()) refresh();
      else event.preventDefault();
    },
  });
  const button = action(icon(clock), {
    id: "ytclip-recent-button",
    title: "Recent clips",
    popoverTargetElement: list,
  });

  async function refresh() {
    // Keep the clips that are already there, but not an old error.
    if (!list.querySelector("a")) list.replaceChildren("Loading…");
    try {
      const { jobs } = await ClipServer.request("GET", "/api/jobs?limit=100");
      // The others are still being made or have failed.
      const clips = jobs.filter(({ share_url }) => share_url).map(describe);
      list.replaceChildren(...(clips.length ? clips : ["No clips yet"]));
    } catch (error) {
      list.replaceChildren(error.message);
    }
  }

  function describe({ id, title, start_ms, end_ms, views, share_url }) {
    const url = ClipServer.origin() + share_url;
    const name = title || "Untitled video";
    const range = [start_ms, end_ms]
      .map((ms) => ClipRange.format(ms / 1000))
      .join("–");
    return element(
      "div",
      { className: "ytclip-clip" },
      link(name, url, {
        title: `${name} (${views === 1 ? "1 view" : `${views} views`})`,
      }),
      element("span", { textContent: range }),
      action("Copy", {
        onclick({ target }) {
          GM_setClipboard(url);
          target.textContent = "Copied";
          setTimeout(() => (target.textContent = "Copy"), 2000);
        },
      }),
      action("Delete", { onclick: () => remove(id, `${name} (${range})`) }),
    );
  }

  async function remove(id, clip) {
    if (!confirm(`Delete ${clip}? Its link will stop working.`)) return;
    try {
      await ClipServer.request("DELETE", `/api/jobs/${id}`);
    } catch (error) {
      alert(error.message);
    }
    refresh();
  }

  return { list, button, refresh };
}
