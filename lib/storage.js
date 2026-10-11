"use strict";

const fs = require("fs");
const path = require("path");

const { SLUG } = require("./identity");

const DIRECTORY_NAMES = Object.freeze([
  "cache",
  "piper",
  "voices",
  "tmp",
  "media",
]);

function buildStorageLayout(storagePath) {
  if (typeof storagePath !== "string" || !storagePath.trim()) {
    throw new Error("Homebridge storage path is required");
  }

  const root = path.join(storagePath, SLUG);
  const layout = { root };
  for (const name of DIRECTORY_NAMES) {
    layout[name] = path.join(root, name);
  }
  return Object.freeze(layout);
}

function ensureStorageLayout(storagePath) {
  const layout = buildStorageLayout(storagePath);
  for (const name of DIRECTORY_NAMES) {
    fs.mkdirSync(layout[name], { recursive: true });
  }
  return layout;
}

module.exports = {
  DIRECTORY_NAMES,
  buildStorageLayout,
  ensureStorageLayout,
};
