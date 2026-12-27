import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
const core = createRequire(import.meta.url)("../src/core.js");
test("timestamps accept short fields and decimals", () => {
  assert.equal(core.time("01:02"), 62000);
  assert.equal(core.time("00:00"), 0);
  assert.equal(core.time("01:02:03"), 3723000);
  assert.equal(core.time(" 1:02\n"), 62000);
  assert.equal(core.time("1:02:03"), 3723000);
  assert.equal(core.time("1:02.5"), 62500);
  assert.equal(core.time("00:01.001"), 1001);
  for (const value of [
    "",
    "0",
    "42",
    "01:2",
    "01:60",
    "60:00",
    "01:02.",
    "01:02.5678",
    "1:2:03",
    "01:60:00",
    "01:02:60",
    "-1:02",
    "1:2:3:4",
  ]) {
    assert.throws(() => core.time(value), /M:SS/);
  }
});

test("format playback time as a valid timestamp", () => {
  for (const [seconds, expected] of [
    [0, "00:00"],
    [42.8, "00:42.8"],
    [3599, "59:59"],
    [3600, "01:00:00"],
    [42.8174, "00:42.817"],
    [59.9999, "01:00"],
    [3723.05, "01:02:03.05"],
  ]) {
    assert.equal(core.formatTime(seconds), expected);
    assert.equal(core.time(expected), Math.round(seconds * 1000));
  }
});

test("ranges are ordered and end within the video", () => {
  assert.deepEqual(core.range("0:01", "0:02.5"), {
    start_ms: 1000,
    end_ms: 2500,
  });
  assert.throws(() => core.range("0:02", "0:01"), /End must/);
  // A captured end can round up to the next millisecond.
  assert.equal(core.range("0:01", "0:09.988", 9.9876).end_ms, 9988);
  assert.throws(() => core.range("0:01", "0:11", 10.5), /\(00:10\)/);
  assert.equal(core.range("0:01", "0:11", Infinity).end_ms, 11000);
});

test("the last seconds before a position stay within the video", () => {
  assert.deepEqual(core.lastSeconds(30, 42.8, 60), { start: 13, end: 43 });
  assert.deepEqual(core.lastSeconds(30, 5, 60), { start: 0, end: 5 });
  assert.deepEqual(core.lastSeconds(30, 60.4, 60.5), { start: 30, end: 60.5 });
  assert.deepEqual(core.lastSeconds(30, 0, NaN), { start: 0, end: 0 });
});

test("captured times are whole seconds within the video", () => {
  assert.equal(core.wholeSeconds(42.8, Math.floor, 60.5), 42);
  assert.equal(core.wholeSeconds(42.8, Math.ceil, 60.5), 43);
  assert.equal(core.wholeSeconds(60.2, Math.ceil, 60.5), 60.5);
  assert.equal(core.wholeSeconds(42.8, Math.ceil, NaN), 43);
});

test("nudged times stay within the video", () => {
  assert.equal(core.nudge(5000, 1000, 60), 6000);
  assert.equal(core.nudge(500, -1000, 60), 0);
  assert.equal(core.nudge(59900, 1000, 60.5), 60500);
  assert.equal(core.nudge(59900, 1000), 60900);
  assert.equal(core.nudge(59900, 1000, Infinity), 60900);
});

test("trusted server origins", () => {
  assert.equal(core.server("https://clips.example/"), "https://clips.example");
  assert.equal(core.server("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
  for (const s of [
    "http://clips.example",
    "https://user:pass@clips.example",
    "https://clips.example/path",
    "https://clips.example/?key=x",
  ])
    assert.throws(() => core.server(s));
});
