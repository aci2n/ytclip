// The latest clips of this key, in a list that is closed until it is needed.
function createRecent() {
  const list = element("div", { id: "ytclip-recent", hidden: true });
  const button = action("Recent", {
    id: "ytclip-recent-button",
    title: "Show or hide your latest clips (r)",
    onclick: () => toggle(),
  });

  function toggle(open = list.hidden) {
    list.hidden = !open;
    button.ariaExpanded = open;
    refresh();
  }

  async function refresh() {
    if (list.hidden) return;
    if (!list.hasChildNodes()) list.append("Loading…");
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
    const link = ClipServer.origin() + share_url;
    const name = title || "Untitled video";
    const range = [start_ms, end_ms].map((ms) => ClipRange.format(ms / 1000));
    return element(
      "div",
      { className: "ytclip-clip" },
      element("a", {
        href: link,
        target: "_blank",
        rel: "noopener noreferrer",
        textContent: name,
        title: `${name} (${views === 1 ? "1 view" : `${views} views`})`,
      }),
      element("span", { textContent: range.join("–") }),
      action("Copy", {
        onclick({ target }) {
          GM_setClipboard(link);
          target.textContent = "Copied";
          setTimeout(() => (target.textContent = "Copy"), 2000);
        },
      }),
      action("Delete", { onclick: () => remove(id) }),
    );
  }

  async function remove(id) {
    if (!confirm("Delete this clip? Its link will stop working.")) return;
    try {
      await ClipServer.request("DELETE", `/api/jobs/${id}`);
    } catch (error) {
      alert(error.message);
    }
    refresh();
  }

  return { list, button, toggle, refresh };
}
