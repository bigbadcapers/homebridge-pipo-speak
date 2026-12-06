"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RadioHelperCheck, DEFAULT_STREAM_HELPER, judge } = require("../lib/radio-helper");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "homepod-speak-radio-"));
process.on("exit", () => fs.rmSync(ROOT, { recursive: true, force: true }));

function helperFile(name = "stream.py") {
  const file = path.join(ROOT, name);
  fs.writeFileSync(file, "# stand-in for Radio's stream.py\n");
  return file;
}

const USAGE = "usage: stream.py [-h] -i ID [-t TITLE]\n";
const PY314_CRASH = [
  "Traceback (most recent call last):",
  '  File "stream.py", line 610, in <module>',
  "RuntimeError: There is no current event loop in thread 'MainThread'.",
].join("\n");

test("default helper path points at Radio's package beside this plugin", () => {
  assert.match(
    DEFAULT_STREAM_HELPER.split(path.sep).join("/"),
    /@homebridge-plugins\/homebridge-homepod-radio\/dist\/stream\.py$/,
  );
});

test("judge: usage output is healthy; a traceback or silence is not", () => {
  assert.equal(judge(0, USAGE).ok, true);
  assert.equal(judge(1, USAGE).ok, true);
  const crash = judge(1, PY314_CRASH);
  assert.equal(crash.ok, false);
  assert.match(crash.detail, /no current event loop/);
  assert.equal(judge(127, "").ok, false);
});

test("check() reports a missing helper without running Python", async () => {
  let runs = 0;
  const check = new RadioHelperCheck({
    streamHelper: path.join(ROOT, "absent.py"),
    run: async () => {
      runs += 1;
      return { code: 0, output: USAGE };
    },
  });
  const verdict = await check.check();
  assert.equal(verdict.state, "missing");
  assert.equal(verdict.ok, false);
  assert.equal(runs, 0);
});

test("check() runs `python3 stream.py --help` and caches the verdict", async () => {
  const file = helperFile("cached.py");
  const calls = [];
  const check = new RadioHelperCheck({
    streamHelper: file,
    run: async (python, args) => {
      calls.push([python, ...args]);
      return { code: 1, output: PY314_CRASH };
    },
  });
  const first = await check.check();
  assert.equal(first.state, "failed");
  assert.match(first.detail, /no current event loop/);
  assert.deepEqual(calls, [["python3", file, "--help"]]);
  await check.check();
  assert.equal(calls.length, 1);
});

test("check() re-probes when the helper file changes", async () => {
  const file = helperFile("changing.py");
  const outputs = [PY314_CRASH, USAGE];
  const check = new RadioHelperCheck({
    streamHelper: file,
    run: async () => ({ code: 0, output: outputs.shift() }),
  });
  assert.equal((await check.check()).state, "failed");
  fs.appendFileSync(file, "# fixed\n");
  assert.equal((await check.check()).state, "ok");
});

test("a stale verdict is served while a background re-check runs", async () => {
  const file = helperFile("stale.py");
  let runs = 0;
  const check = new RadioHelperCheck({
    streamHelper: file,
    ttlMs: 1,
    run: async () => {
      runs += 1;
      return { code: 0, output: USAGE };
    },
  });
  await check.check();
  await new Promise((r) => setTimeout(r, 5));
  const served = await check.check();
  assert.equal(served.state, "ok");
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 2);
});

test("an interpreter that cannot start is a failure", async () => {
  const check = new RadioHelperCheck({
    streamHelper: helperFile("nopython.py"),
    run: async () => {
      throw new Error("spawn python3 ENOENT");
    },
  });
  const verdict = await check.check();
  assert.equal(verdict.state, "failed");
  assert.match(verdict.detail, /ENOENT/);
});
