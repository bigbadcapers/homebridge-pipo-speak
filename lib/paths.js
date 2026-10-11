"use strict";

const fs = require("fs");
const path = require("path");
const { envName } = require("./identity");

/**
 * Resolve the Piper executable. Honors HOMEPOD_SPEAK_PIPER_BIN so an existing
 * system install can be reused. Otherwise, resolves the copy prepared in the
 * plugin's Homebridge-owned Piper directory.
 */
function resolvePiperBin(piperDir) {
  const override = process.env[envName("PIPER_BIN")];
  if (override) {
    return override;
  }
  if (!piperDir) {
    throw new Error("Piper directory is required");
  }
  // The official Piper tarball extracts to a nested "piper/" folder.
  const candidates = [
    path.join(piperDir, "piper", "piper"),
    path.join(piperDir, "piper"),
    path.join(piperDir, "piper.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  return candidates[0];
}

/**
 * Resolve a voice .onnx model by key (e.g. "en_US-lessac-low"). Honors
 * HOMEPOD_SPEAK_VOICE_FILE for an absolute override.
 */
function resolveVoiceFile(voiceKey, voicesDir) {
  const override = process.env[envName("VOICE_FILE")];
  if (override) {
    return override;
  }
  if (!voicesDir) {
    throw new Error("voices directory is required");
  }
  const key = voiceKey || "en_US-lessac-low";
  return path.join(voicesDir, key + ".onnx");
}

/**
 * Map a voice key to its path under the piper-voices repo.
 * e.g. en_US-lessac-low -> en/en_US/lessac/low/en_US-lessac-low
 */
function voiceRelPath(key) {
  const parts = key.split("-");
  if (parts.length < 3) {
    return null;
  }
  const locale = parts[0];
  const name = parts.slice(1, parts.length - 1).join("-");
  const quality = parts[parts.length - 1];
  const lang = locale.split("_")[0];
  return `${lang}/${locale}/${name}/${quality}/${key}`;
}

module.exports = {
  resolvePiperBin,
  resolveVoiceFile,
  voiceRelPath,
};
