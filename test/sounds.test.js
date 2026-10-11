"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { resolveSound, listSounds } = require("../lib/sounds");

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "homepod-speak-sounds-"));
  const write = (rel, content = "x") => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  write("ding.wav");
  write("gallery/transport/station.mp3");
  write("notes.txt");
  write(".hidden.wav");
  write("station.m3u", "#EXTM3U\n\ngallery/transport/station.mp3\n");
  write("escape.m3u", "#EXTM3U\n../outside.wav\n");
  write("empty.m3u", "#EXTM3U\n");
  return { root, write };
}

test("resolveSound returns the real path of a file under the root", () => {
  const { root } = tree();
  try {
    const real = fs.realpathSync(root);
    assert.equal(resolveSound(root, "ding.wav"), path.join(real, "ding.wav"));
    assert.equal(
      resolveSound(root, " gallery/transport/station.mp3 "),
      path.join(real, "gallery", "transport", "station.mp3"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSound follows an m3u alias to its first entry", () => {
  const { root } = tree();
  try {
    assert.equal(
      resolveSound(root, "station.m3u"),
      path.join(fs.realpathSync(root), "gallery", "transport", "station.mp3"),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSound refuses traversal, absolute paths, and odd characters", () => {
  const { root } = tree();
  try {
    for (const name of [
      "../ding.wav",
      "gallery/../../x.wav",
      "/etc/passwd",
      "C:/Windows/win.ini",
      "gallery\\transport\\station.mp3",
      "ding.wav\u0000.txt",
      "gallery//station.mp3",
      "",
      "x".repeat(300),
    ]) {
      assert.throws(
        () => resolveSound(root, name),
        (err) => err.httpCode === 400,
        JSON.stringify(name),
      );
    }
    assert.throws(
      () => resolveSound(root, "escape.m3u"),
      (err) => err.httpCode === 400,
    );
    assert.throws(
      () => resolveSound(root, "notes.txt"),
      (err) => err.httpCode === 400,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveSound reports missing sounds and directories as 404", () => {
  const { root } = tree();
  try {
    for (const name of ["missing.wav", "gallery", "empty.m3u"]) {
      assert.throws(
        () => resolveSound(root, name),
        (err) => err.httpCode === 404,
        name,
      );
    }
    assert.throws(
      () => resolveSound(path.join(root, "nope"), "ding.wav"),
      (err) => err.httpCode === 404,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(
  "resolveSound rejects a symlink that leaves the root",
  { skip: process.platform === "win32" },
  () => {
    const { root } = tree();
    const outside = path.join(os.tmpdir(), `outside-${process.pid}.wav`);
    fs.writeFileSync(outside, "x");
    try {
      fs.symlinkSync(outside, path.join(root, "link.wav"));
      assert.throws(
        () => resolveSound(root, "link.wav"),
        (err) => err.httpCode === 400,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { force: true });
    }
  },
);

test("listSounds lists audio and playlists, skipping hidden and other files", () => {
  const { root } = tree();
  try {
    assert.deepEqual(listSounds(root), [
      "ding.wav",
      "empty.m3u",
      "escape.m3u",
      "gallery/transport/station.mp3",
      "station.m3u",
    ]);
    assert.deepEqual(listSounds(root, { limit: 2 }), ["ding.wav", "empty.m3u"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
