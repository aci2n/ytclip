// Everything that depends on YouTube's pages. When YouTube changes, fix it here.
const YouTube = {
  player: {
    watch: "#movie_player",
    shorts: "#shorts-player",
  },
  adClass: "ad-showing",
  // Groups of buttons in the watch player's control bar, best first.
  controls: [".ytp-right-controls-left", ".ytp-right-controls"],

  // Identifies the video of a watch or Shorts page. Empty elsewhere.
  page() {
    const url = new URL(location.href);
    if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
    if (url.pathname.startsWith("/shorts/")) return url.pathname;
    return "";
  },

  // YouTube can keep the hidden watch player around while showing a Short.
  playerSelector() {
    const shorts = this.page().startsWith("/shorts/");
    return shorts ? this.player.shorts : this.player.watch;
  },

  // Without a known player, use the largest video on the page.
  video() {
    const known = document.querySelector(`${this.playerSelector()} video`);
    if (known) return known;
    const area = (video) => {
      const { width, height } = video.getBoundingClientRect();
      return width * height;
    };
    const [largest] = [...document.querySelectorAll("video")]
      .filter((video) => area(video) > 0)
      .sort((a, b) => area(b) - area(a));
    return largest ?? null;
  },

  // Ads play in the same element as the video, with their own times.
  adPlaying() {
    const selector = `${this.playerSelector()}.${this.adClass}`;
    return Boolean(document.querySelector(selector));
  },

  // The video title, without the notification count and site name.
  title() {
    return document.title
      .replace(/^\(\d+\+?\) /, "")
      .replace(/ - YouTube$/, "");
  },

  // A button that looks like the player's own, with scissors as its icon.
  createButton(label, onclick) {
    const svg = (tag, attributes, ...children) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [name, value] of Object.entries(attributes)) {
        node.setAttribute(name, value);
      }
      node.append(...children);
      return node;
    };
    const icon = svg(
      "svg",
      {
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
      },
      svg("circle", { cx: "6", cy: "6", r: "3" }),
      svg("circle", { cx: "6", cy: "18", r: "3" }),
      svg("path", { d: "M8.5 8.5 20 20M8.5 15.5 20 4" }),
    );
    Object.assign(icon.style, { width: "24px", height: "24px", flex: "none" });
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ytp-button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = onclick;
    Object.assign(button.style, {
      alignItems: "center",
      justifyContent: "center",
      verticalAlign: "top",
    });
    button.append(icon);
    return button;
  },

  // Keep the button in the watch player's control bar. Returns whether it is
  // there and can be seen, so that the caller can offer another way.
  mountButton(button) {
    const watching = this.page().startsWith("watch:");
    const find = (group) =>
      document.querySelector(`${this.player.watch} ${group}`);
    const controls = watching && this.controls.map(find).find(Boolean);
    if (!controls) {
      button.remove();
      return false;
    }
    if (button.parentElement !== controls) controls.prepend(button);
    // Only fullscreen hides it: the panel is not available there. YouTube's
    // styles would override the hidden attribute.
    const fullscreen = Boolean(document.fullscreenElement);
    button.style.display = fullscreen ? "none" : "inline-flex";
    return button.getClientRects().length > 0;
  },

  // YouTube changes pages without loading them. It also reports navigation on
  // initial load and for the same video. A new video loading is a second sign,
  // in case YouTube's own event goes away; media events do not bubble.
  onNavigate(callback) {
    document.addEventListener("yt-navigate-finish", callback);
    document.addEventListener("loadedmetadata", callback, true);
  },
};
if (typeof module !== "undefined") module.exports = YouTube;
