import { createRequire } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
const core = createRequire(import.meta.url)("../src/core.js");
test("only MM:SS and HH:MM:SS timestamps are accepted", () => {
  assert.equal(core.time("01:02"), 62000);
  assert.equal(core.time("00:00"), 0);
  assert.equal(core.time("01:02:03"), 3723000);
  for (const value of [
    "",
    "0",
    "42",
    "1:02",
    "01:2",
    "01:60",
    "60:00",
    "01:02.5",
    "1:02:03",
    "01:60:00",
    "01:02:60",
    " 01:02",
    "01:02 ",
    "01:02\n",
    "01:02:03.5",
    "-1:02",
    "1:2:3:4",
  ]) {
    assert.throws(() => core.time(value), /MM:SS/);
  }
});

test("format playback time as a valid timestamp", () => {
  for (const [seconds, expected] of [
    [0, "00:00"],
    [42.8, "00:42"],
    [3599, "59:59"],
    [3600, "01:00:00"],
    [3723.9, "01:02:03"],
  ]) {
    assert.equal(core.formatTime(seconds), expected);
    assert.equal(core.time(expected), Math.floor(seconds) * 1000);
  }
});

test("request range", () => {
  assert.equal(
    core.request("url", "00:01", "00:02", "audio", false).end_ms,
    2000,
  );
  assert.throws(() => core.request("url", "00:02", "00:01", "audio", false));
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

test("recent jobs drop expired and old finished entries but keep pending ones", () => {
  const now = Date.parse("2026-01-08T00:00:00Z");
  const finished = (id, expires_at = "2026-01-09T00:00:00Z") => ({
    id,
    state: "completed",
    expires_at,
  });
  const jobs = [
    finished("expired", "2026-01-07T00:00:00Z"),
    ...["a", "b", "c", "d", "e", "f"].map((id) => finished(id)),
    { id: "running", state: "running" },
  ];
  assert.deepEqual(
    core.recentJobs(jobs, now).map((job) => job.id),
    ["a", "b", "c", "d", "e", "running"],
  );
});
