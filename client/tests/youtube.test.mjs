import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  adPlaying,
  currentPage,
  findControls,
  findVideo,
  videoTitle,
} = load("youtube.js", [
  "adPlaying",
  "currentPage",
  "findControls",
  "findVideo",
  "videoTitle",
]);

const video = (width, height) => ({
  getBoundingClientRect: () => ({ width, height }),
});

let found;
let videos;

beforeEach(() => {
  found = {};
  videos = [];
  globalThis.document = {
    title: "",
    querySelector: (selector) => found[selector] ?? null,
    querySelectorAll: () => videos,
  };
  visit("/watch?v=abcdefghijk");
});

function visit(path) {
  globalThis.location = { href: `https://www.youtube.com${path}` };
}

test("only watch and Shorts pages have a video to clip", () => {
  assert.equal(currentPage(), "watch:abcdefghijk");
  visit("/watch?v=abcdefghijk&t=5s");
  assert.equal(currentPage(), "watch:abcdefghijk");
  visit("/shorts/abcdefghijk");
  assert.equal(currentPage(), "/shorts/abcdefghijk");
  visit("/");
  assert.equal(currentPage(), "");
});

test("the page's own player is used, even if it is smaller", () => {
  const watch = video(10, 10);
  const shorts = video(10, 10);
  videos = [video(100, 100)];
  found = { "#movie_player video": watch, "#shorts-player video": shorts };
  assert.equal(findVideo(), watch);
  visit("/shorts/abcdefghijk");
  assert.equal(findVideo(), shorts);
});

test("without a known player, the largest visible video is used", () => {
  assert.equal(findVideo(), null);
  videos = [video(0, 0)];
  assert.equal(findVideo(), null);
  const largest = video(640, 360);
  videos = [video(0, 0), video(160, 90), largest, video(320, 180)];
  assert.equal(findVideo(), largest);
});

test("buttons go in the best visible group of controls", () => {
  const group = (visible) => ({ getClientRects: () => (visible ? [{}] : []) });
  assert.equal(findControls(), null);
  const outer = group(true);
  found = {
    "#movie_player .ytp-right-controls-left": group(false),
    "#movie_player .ytp-right-controls": outer,
  };
  assert.equal(findControls(), outer);
  const inner = group(true);
  found["#movie_player .ytp-right-controls-left"] = inner;
  assert.equal(findControls(), inner);
  visit("/shorts/abcdefghijk");
  assert.equal(findControls(), null);
});

test("ads are recognized in the page's own player", () => {
  assert.equal(adPlaying(), false);
  found = { "#movie_player.ad-showing": {} };
  assert.equal(adPlaying(), true);
  visit("/shorts/abcdefghijk");
  assert.equal(adPlaying(), false);
});

test("titles omit the notification count and site name", () => {
  for (const [title, expected] of [
    ["(2) Example - YouTube", "Example"],
    ["(99+) Example - YouTube", "Example"],
    ["(Live) A - B", "(Live) A - B"],
  ]) {
    document.title = title;
    assert.equal(videoTitle(), expected);
  }
});
