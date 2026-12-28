// Everything that depends on YouTube's pages. When YouTube changes, fix it here.
const YouTube = {
  player: {
    watch: "#movie_player",
    shorts: "#shorts-player",
  },
  adClass: "ad-showing",
  buttonClass: "ytp-button",
  // Groups of buttons in the watch player's control bar, best first.
  buttonGroups: [".ytp-right-controls-left", ".ytp-right-controls"],
  // The buttons at the top of every page.
  headerButtons: "#end.ytd-masthead",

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

  // The place for a button in the watch player's control bar, if it is visible.
  controls() {
    if (!this.page().startsWith("watch:")) return null;
    const groups = this.buttonGroups.map((group) =>
      document.querySelector(`${this.player.watch} ${group}`),
    );
    return groups.find((group) => group?.getClientRects().length > 0) ?? null;
  },

  // The place for clips that are done or being made. There, they cannot cover
  // the video.
  header() {
    return document.querySelector(this.headerButtons);
  },

  // YouTube changes videos without loading the page. A new video loading is a
  // second sign, in case YouTube's own event goes away. Media events do not
  // bubble, so capture them.
  onChange(callback) {
    // YouTube makes the header after this script starts.
    window.addEventListener("load", callback);
    document.addEventListener("yt-navigate-finish", callback);
    for (const type of ["loadedmetadata", "seeking", "timeupdate"]) {
      document.addEventListener(type, callback, true);
    }
  },
};
if (typeof module !== "undefined") module.exports = YouTube;
