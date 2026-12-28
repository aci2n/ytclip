// One button in YouTube's player. It opens a trimmer with some seconds around
// the current moment, which can be adjusted before they become a clip. Another
// click closes it again.
import { createClips } from "./clips.js";
import { action, element, icon } from "./dom.js";
import {
  getKey,
  getServer,
  prepareClip,
  requestClip,
  setKey,
  setServer,
} from "./server.js";
import { STYLES } from "./styles.js";
import { createTrimmer } from "./trimmer.js";
import {
  BUTTON_CLASS,
  adPlaying,
  currentPage,
  findControls,
  findVideo,
  onVideoChange,
  videoTitle,
} from "./youtube.js";

// Whether the server is being asked for a clip.
let asking = false;
let frame;

const scissors =
  "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm0 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z" +
  "M8.5 8.5 20 20M8.5 15.5 20 4";
const button = action(icon(scissors), {
  id: "ytclip-button",
  className: BUTTON_CLASS,
  title: "Clip (x)",
  // Without this, the number on it would be its name.
  ariaLabel: "Clip (x)",
  onclick: () => (trimmer.selection ? close() : clip()),
});
const clips = createClips(button);
const trimmer = createTrimmer(
  clips.list,
  action("Clip", {
    id: "ytclip-clip-button",
    title: "Clip (x)",
    onclick: clip,
  }),
  action("Cancel", { title: "Cancel (Esc)", onclick: close }),
);
// Why the server refused a clip, which can be tried again.
const refusal = element("div", { id: "ytclip-refusal", role: "alert" });
// Above the bar, which stays where it is when this appears.
clips.list.after(refusal);
const bubble = element("div", { id: "ytclip-bubble" }, trimmer.node);

// Moving a node that is already in place would interrupt clicks on it.
function place(node, parent, method) {
  if (node.parentElement !== parent) parent[method](node);
}

// Follow the page and the video.
function update(event) {
  const page = currentPage();
  const video = page && findVideo();
  // Neither ads nor livestreams can be clipped.
  const playable = Number.isFinite(video?.duration) && !adPlaying();
  // Only this element and its children are visible in fullscreen.
  const { fullscreenElement } = document;
  place(bubble, fullscreenElement ?? document.body, "append");
  place(button, findControls() ?? bubble, "prepend");
  button.hidden = !video;
  button.disabled = !playable || asking;
  // Inert nodes let clicks through to the video, so not the whole trimmer.
  for (const part of trimmer.node.children) part.inert = button.disabled;
  trimmer.update(event);
}

function clip() {
  update();
  if (button.disabled) return;
  if (trimmer.selection && !trimmer.matches()) trimmer.close();
  if (trimmer.selection) finish();
  else open();
}

function open() {
  // The video goes on while a dialog asks for the key.
  const { currentTime, duration } = findVideo();
  if (!hasKey()) return;
  refusal.textContent = "";
  trimmer.open(currentTime, duration);
  clips.load();
  cancelAnimationFrame(frame);
  follow();
  prepareClip(location.href).catch(refuse);
}

// The video's events come only about four times a second, so look at every
// frame. Tabs in the background have none, where those events have to do.
function follow() {
  trimmer.update();
  clips.fit();
  if (trimmer.selection) frame = requestAnimationFrame(follow);
}

function close() {
  if (!trimmer.selection) return;
  trimmer.leave();
  clips.forget();
}

// Ask the server for the clip. The trimmer stays open until it accepts.
async function finish() {
  if (!hasKey()) return;
  const { start, end } = trimmer.selection;
  const clip = {
    url: location.href,
    title: videoTitle(),
    mode: "video",
    start_ms: Math.round(start * 1000),
    end_ms: Math.round(end * 1000),
  };
  asking = true;
  update();
  try {
    clips.follow(await requestClip(clip), clip);
    close();
  } catch (error) {
    if (trimmer.selection) refuse(error);
    // The user has left the video in the meantime.
    else clips.fail(clip, error.message);
  }
  asking = false;
  update();
}

function refuse({ message }) {
  refusal.textContent = message;
}

// Credentials use native dialogs, which YouTube's page cannot read.
function askForKey() {
  const key = prompt(
    "API key (stored privately by your userscript manager)",
    getKey(),
  );
  if (key !== null) setKey(key);
}

function hasKey() {
  if (!getKey()) askForKey();
  return Boolean(getKey());
}

function askForServer() {
  const server = prompt(
    "Clip server URL (HTTPS, or loopback HTTP)",
    getServer(),
  );
  if (server === null) return;
  try {
    setServer(server);
  } catch (error) {
    alert(error.message);
  }
}

// Like YouTube's own shortcuts, these work everywhere except while typing.
function shortcut(event) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.repeat) return;
  // Look inside other extensions' components too.
  const [target] = event.composedPath();
  if (target.isContentEditable) return;
  if (target.matches("input, textarea, select")) return;
  const key = event.key.toLowerCase();
  if (key === "x") clip();
  if (key === "escape") close();
  if (key === "s" && !button.disabled) trimmer.moveHere("start");
  if (key === "e" && !button.disabled) trimmer.moveHere("end");
}

GM_registerMenuCommand("Set API key", askForKey);
GM_registerMenuCommand("Set clip server", askForServer);
document.head.append(element("style", { textContent: STYLES }));
document.addEventListener("keydown", shortcut);
document.addEventListener("fullscreenchange", update);
onVideoChange(update);
// Leave the place above the button when that scrolls away, or when an error
// would not fit there. CSS alone would not return to it.
new IntersectionObserver(
  (changes) => {
    const { isIntersecting } = changes.at(-1);
    bubble.classList.toggle("ytclip-corner", !isIntersecting);
  },
  { rootMargin: "-240px 0px 0px" },
).observe(button);
update();
