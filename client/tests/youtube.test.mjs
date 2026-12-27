import { createRequire } from "node:module";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

const YouTube = createRequire(import.meta.url)("../src/youtube.js");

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
  assert.equal(YouTube.page(), "watch:abcdefghijk");
  visit("/watch?v=abcdefghijk&t=5s");
  assert.equal(YouTube.page(), "watch:abcdefghijk");
  visit("/shorts/abcdefghijk");
  assert.equal(YouTube.page(), "/shorts/abcdefghijk");
  visit("/");
  assert.equal(YouTube.page(), "");
});

test("the page's own player is used, even if it is smaller", () => {
  const watch = video(10, 10);
  const shorts = video(10, 10);
  videos = [video(100, 100)];
  found = { "#movie_player video": watch, "#shorts-player video": shorts };
  assert.equal(YouTube.video(), watch);
  visit("/shorts/abcdefghijk");
  assert.equal(YouTube.video(), shorts);
});

test("without a known player, the largest visible video is used", () => {
  assert.equal(YouTube.video(), null);
  videos = [video(0, 0)];
  assert.equal(YouTube.video(), null);
  const largest = video(640, 360);
  videos = [video(0, 0), video(160, 90), largest, video(320, 180)];
  assert.equal(YouTube.video(), largest);
});

test("buttons go in the best visible group of controls", () => {
  const group = (visible) => ({ getClientRects: () => (visible ? [{}] : []) });
  assert.equal(YouTube.controls(), null);
  const outer = group(true);
  found = {
    "#movie_player .ytp-right-controls-left": group(false),
    "#movie_player .ytp-right-controls": outer,
  };
  assert.equal(YouTube.controls(), outer);
  const inner = group(true);
  found["#movie_player .ytp-right-controls-left"] = inner;
  assert.equal(YouTube.controls(), inner);
  visit("/shorts/abcdefghijk");
  assert.equal(YouTube.controls(), null);
});

test("ads are recognized in the page's own player", () => {
  assert.equal(YouTube.adPlaying(), false);
  found = { "#movie_player.ad-showing": {} };
  assert.equal(YouTube.adPlaying(), true);
  visit("/shorts/abcdefghijk");
  assert.equal(YouTube.adPlaying(), false);
});

test("titles omit the notification count and site name", () => {
  for (const [title, expected] of [
    ["(2) Example - YouTube", "Example"],
    ["(99+) Example - YouTube", "Example"],
    ["(Live) A - B", "(Live) A - B"],
  ]) {
    document.title = title;
    assert.equal(YouTube.title(), expected);
  }
});
