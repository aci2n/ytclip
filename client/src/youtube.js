// Everything that depends on YouTube's pages. Fix it here when they change.
const WATCH_PLAYER = "#movie_player";
const SHORTS_PLAYER = "#shorts-player";
const AD_CLASS = "ad-showing";
// Groups of buttons in the watch player's control bar, best first.
const BUTTON_GROUPS = [".ytp-right-controls-left", ".ytp-right-controls"];
const BUTTON_CLASS = "ytp-button";

// Identifies the video of a watch or Shorts page. Empty elsewhere.
function currentPage() {
  const url = new URL(location.href);
  if (url.pathname === "/watch") return `watch:${url.searchParams.get("v")}`;
  if (url.pathname.startsWith("/shorts/")) return url.pathname;
  return "";
}

// YouTube can keep the hidden watch player around while showing a Short.
function playerSelector() {
  const shorts = currentPage().startsWith("/shorts/");
  return shorts ? SHORTS_PLAYER : WATCH_PLAYER;
}

// Without a known player, this is the largest video on the page.
function findVideo() {
  const known = document.querySelector(`${playerSelector()} video`);
  if (known) return known;
  const area = (video) => {
    const { width, height } = video.getBoundingClientRect();
    return width * height;
  };
  const [largest] = [...document.querySelectorAll("video")]
    .filter((video) => area(video) > 0)
    .sort((a, b) => area(b) - area(a));
  return largest ?? null;
}

// The video with its controls, or only the video in an unknown player.
function findPlayer() {
  const video = findVideo();
  return video?.closest(playerSelector()) ?? video;
}

// Ads play in the same element as the video, with their own times.
function adPlaying() {
  return Boolean(document.querySelector(`${playerSelector()}.${AD_CLASS}`));
}

// The title without the notification count and the name of the site.
function videoTitle() {
  return document.title.replace(/^\(\d+\+?\) /, "").replace(/ - YouTube$/, "");
}

// What this file finds on the page, to fix it when YouTube changes something that
// others do not see.
function describePage() {
  const name = ({ localName, id, classList }) =>
    [localName, id && `#${id}`, ...[...classList].map((c) => `.${c}`)].join("");
  const video = findVideo();
  const path = [];
  for (let node = video; node; node = node.parentElement) path.push(name(node));
  const buttons = document.querySelectorAll(
    `${playerSelector()} button, .${BUTTON_CLASS}`,
  );
  const groups = [...buttons].map(({ parentElement }) => name(parentElement));
  const count = (selector) =>
    `${selector}: ${document.querySelectorAll(selector).length}`;
  return [
    `Page: ${currentPage()}`,
    `Ad: ${adPlaying()}`,
    ...["video", WATCH_PLAYER, SHORTS_PLAYER, ...BUTTON_GROUPS].map(count),
    `Buttons in: ${[...new Set(groups)].join(", ")}`,
    `Video in: ${path.join(" < ")}`,
  ].join("\n");
}

// The place for a button in the watch player's control bar, if it is visible.
function findControls() {
  if (!currentPage().startsWith("watch:")) return null;
  const groups = BUTTON_GROUPS.map((group) =>
    document.querySelector(`${WATCH_PLAYER} ${group}`),
  );
  return groups.find((group) => group?.getClientRects().length > 0) ?? null;
}

// YouTube changes videos without loading the page. A new video loading is a
// second sign, in case YouTube's own event goes away. Media events do not
// bubble, so capture them.
function onVideoChange(callback) {
  document.addEventListener("yt-navigate-finish", callback);
  for (const type of ["loadedmetadata", "seeking", "timeupdate"]) {
    document.addEventListener(type, callback, true);
  }
}
