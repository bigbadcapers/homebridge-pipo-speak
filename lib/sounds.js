"use strict";

const fs = require("fs");
const path = require("path");

const { AUDIO_EXTENSIONS } = require("./soundboard-scanner");

/**
 * Resolve and list the pre-roll sounds ("chimes") a caller may name on a
 * request. Every lookup is confined to one configured sounds directory: names
 * are relative paths, traversal and absolute paths are refused, and symlinks
 * that point outside the directory are rejected after real-path resolution.
 *
 * A `.m3u`/`.m3u8` alias (as used by homebridge-homepod-radio sound catalogs)
 * resolves to its first entry, which must itself stay inside the directory.
 */

const PLAYLIST_EXTENSIONS = new Set([".m3u", ".m3u8"]);
const MAX_NAME_LENGTH = 255;
const MAX_PLAYLIST_BYTES = 16 * 1024;
const DEFAULT_LIST_LIMIT = 500;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

class SoundError extends Error {
  constructor(message, httpCode) {
    super(message);
    this.httpCode = httpCode;
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

function realRoot(rootDir) {
  if (!rootDir) {
    throw new SoundError("no sounds directory is configured", 404);
  }
  try {
    return fs.realpathSync(path.resolve(rootDir));
  } catch (_e) {
    throw new SoundError("sounds directory is unavailable", 404);
  }
}

/** Reject anything that is not a plain relative path under the root. */
function validateName(name) {
  if (typeof name !== "string") {
    throw new SoundError("sound name must be a string", 400);
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new SoundError("sound name is empty", 400);
  }
  if (
    trimmed.length > MAX_NAME_LENGTH ||
    CONTROL_CHARS.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.split("/").some((part) => part === ".." || part === "")
  ) {
    throw new SoundError("invalid sound name", 400);
  }
  return trimmed;
}

function resolveInside(root, relative) {
  const candidate = path.resolve(root, relative);
  if (!isInside(root, candidate)) {
    throw new SoundError("invalid sound name", 400);
  }
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (_e) {
    throw new SoundError(`sound not found: ${relative}`, 404);
  }
  if (!isInside(root, real)) {
    throw new SoundError("invalid sound name", 400);
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch (_e) {
    throw new SoundError(`sound not found: ${relative}`, 404);
  }
  if (!stat.isFile()) {
    throw new SoundError(`sound not found: ${relative}`, 404);
  }
  return real;
}

function firstPlaylistEntry(playlistPath) {
  const stat = fs.statSync(playlistPath);
  if (stat.size > MAX_PLAYLIST_BYTES) {
    throw new SoundError("sound playlist is too large", 400);
  }
  const lines = fs.readFileSync(playlistPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line && !line.startsWith("#")) {
      return line;
    }
  }
  throw new SoundError("sound playlist is empty", 404);
}

/**
 * Resolve a caller-supplied sound name to an absolute audio file path.
 * @param {string} rootDir directory that bounds every lookup
 * @param {string} name relative path such as `chimes/ding.wav` or an m3u alias
 * @returns {string} real absolute path of a playable audio file
 * @throws {SoundError} with httpCode 400 (invalid) or 404 (missing)
 */
function resolveSound(rootDir, name) {
  const root = realRoot(rootDir);
  const relative = validateName(name);
  let resolved = resolveInside(root, relative);
  let ext = path.extname(resolved).toLowerCase();
  if (PLAYLIST_EXTENSIONS.has(ext)) {
    const entry = firstPlaylistEntry(resolved);
    const fromRoot = path.relative(
      root,
      path.resolve(path.dirname(resolved), entry),
    );
    resolved = resolveInside(root, validateName(fromRoot.split(path.sep).join("/")));
    ext = path.extname(resolved).toLowerCase();
  }
  if (!AUDIO_EXTENSIONS.has(ext)) {
    throw new SoundError("sound is not a supported audio file", 400);
  }
  return resolved;
}

/**
 * List sound names a caller can pass, relative to the root, sorted. Hidden
 * entries and symlinked directories are skipped; the walk is capped.
 * @param {string} rootDir
 * @param {object} [opts]
 * @param {number} [opts.limit=500]
 * @returns {string[]}
 */
function listSounds(rootDir, opts = {}) {
  const limit =
    Number.isInteger(opts.limit) && opts.limit > 0
      ? opts.limit
      : DEFAULT_LIST_LIMIT;
  const root = realRoot(rootDir);
  const names = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (names.length >= limit) {
        return;
      }
      if (entry.name.startsWith(".")) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      if (AUDIO_EXTENSIONS.has(ext) || PLAYLIST_EXTENSIONS.has(ext)) {
        names.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return names;
}

module.exports = { resolveSound, listSounds, SoundError };
