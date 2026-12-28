import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./load.mjs";

const {
  edgeLimits,
  formatTime,
  moveEdge,
  parseTime,
  suggestRange,
  viewAround,
} = load("range.js", [
  "edgeLimits",
  "formatTime",
  "moveEdge",
  "parseTime",
  "suggestRange",
  "viewAround",
]);

test("the current moment is suggested with 15 seconds on each side", () => {
  assert.deepEqual(suggestRange(100, 600), { start: 85, end: 115 });
  assert.deepEqual(suggestRange(100.4, 600), { start: 85, end: 115 });
  assert.deepEqual(suggestRange(100.6, 600), { start: 86, end: 116 });
  // Near the ends of the video, there is more on the other side.
  assert.deepEqual(suggestRange(5, 600), { start: 0, end: 30 });
  assert.deepEqual(suggestRange(15, 200.5), { start: 0, end: 30 });
  assert.deepEqual(suggestRange(185, 200.5), { start: 170, end: 200 });
  assert.deepEqual(suggestRange(200.5, 200.5), { start: 170, end: 200 });
  assert.deepEqual(suggestRange(3, 12.3), { start: 0, end: 12 });
  assert.deepEqual(suggestRange(30.6, 30.6), { start: 0, end: 30 });
});

test("one end moves alone while the clip has a valid length", () => {
  const move = (...change) => moveEdge({ start: 70, end: 100 }, ...change, 600);
  assert.deepEqual(move("start", 60), { start: 60, end: 100 });
  assert.deepEqual(move("start", 99), { start: 99, end: 100 });
  assert.deepEqual(move("end", 190), { start: 70, end: 190 });
  assert.deepEqual(move("end", 72.5), { start: 70, end: 72.5 });
  assert.deepEqual(move("end", 80.1 + 0.1 + 0.1), { start: 70, end: 80.3 });
});

test("the other end follows when the clip would be empty or too long", () => {
  const move = (...change) => moveEdge({ start: 70, end: 100 }, ...change, 600);
  assert.deepEqual(move("start", 300), { start: 300, end: 330 });
  assert.deepEqual(move("start", 100), { start: 100, end: 130 });
  assert.deepEqual(move("end", 191), { start: 161, end: 191 });
  assert.deepEqual(move("end", 191.1), { start: 161.1, end: 191.1 });
  assert.deepEqual(move("end", 70), { start: 40, end: 70 });
  assert.deepEqual(move("end", 20), { start: 0, end: 20 });
});

test("selections stay within the video", () => {
  const move = (...change) =>
    moveEdge({ start: 170, end: 200 }, ...change, 200.5);
  assert.deepEqual(move("end", 999), { start: 170, end: 200.5 });
  assert.deepEqual(move("start", 999), { start: 199.5, end: 200.5 });
  assert.deepEqual(move("start", -5), { start: 0, end: 30 });
  assert.deepEqual(move("end", 0), { start: 0, end: 1 });
});

test("handles stop at each other, the video and the longest clip", () => {
  const limits = (start, end, edge) => edgeLimits({ start, end }, edge, 200.5);
  assert.deepEqual(limits(70, 100, "start"), [0, 99]);
  assert.deepEqual(limits(150, 180, "start"), [60, 179]);
  assert.deepEqual(limits(70, 100, "end"), [71, 190]);
  assert.deepEqual(limits(150, 180, "end"), [151, 200.5]);
});

test("the view surrounds the selection", () => {
  const view = (start, end, duration) => viewAround({ start, end }, duration);
  assert.deepEqual(view(100, 130, 600), { from: 40, to: 190 });
  assert.deepEqual(view(100, 220, 600), { from: 85, to: 235 });
  assert.deepEqual(view(0, 30, 600), { from: 0, to: 150 });
  assert.deepEqual(view(170, 200.5, 200.5), { from: 51, to: 201 });
  assert.deepEqual(view(0, 12.3, 12.3), { from: 0, to: 13 });
});

test("the view only changes once an end reaches its edge", () => {
  const view = (start, end, current) =>
    viewAround({ start, end }, 600, current);
  const middle = { from: 40, to: 190 };
  assert.equal(view(41, 189, middle), middle);
  assert.deepEqual(view(40, 100, middle), { from: 0, to: 150 });
  assert.deepEqual(view(150, 190, middle), { from: 95, to: 245 });
  assert.deepEqual(view(300, 330, middle), { from: 240, to: 390 });
  const first = { from: 0, to: 150 };
  assert.equal(view(0, 30, first), first);
  const last = { from: 450, to: 600 };
  assert.equal(view(570, 600, last), last);
});

test("times are read and written like YouTube's", () => {
  for (const [text, seconds] of [
    ["0:00", 0],
    ["1:02", 62],
    ["59:59", 3599],
    ["1:00:00", 3600],
    ["1:02:03.05", 3723.05],
    ["12:34:56", 45296],
    ["0:42.817", 42.817],
  ]) {
    assert.equal(parseTime(text), seconds);
    assert.equal(formatTime(seconds), text);
  }
  assert.equal(parseTime(" 83 "), 83);
  assert.equal(parseTime("1:2"), 62);
  assert.equal(parseTime("1:23,5"), 83.5);
  assert.equal(formatTime(59.9999), "1:00");
  for (const text of ["", "x", "1:", ":5", "-1:00", "1:2:3:4", "1.5.2", "1e3"]) {
    assert.ok(Number.isNaN(parseTime(text)), text);
  }
});
