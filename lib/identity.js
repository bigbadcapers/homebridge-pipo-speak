"use strict";

const PRODUCT_NAME = "HomePod Speak";
const PLUGIN_NAME = "homebridge-homepod-speak";
const PLATFORM_NAME = "HomePodSpeak";
const SLUG = "homepod-speak";
const ENV_PREFIX = "HOMEPOD_SPEAK";
const PRIMARY_SOUNDBOARD_ID = "gallery";

function buttonUuidSeed(name) {
  return `${PLUGIN_NAME}:button:${name}`;
}

function soundboardUuidSeed(stableId) {
  return `${PLUGIN_NAME}:soundboard:${stableId}`;
}

function envName(suffix) {
  return `${ENV_PREFIX}_${suffix}`;
}

module.exports = Object.freeze({
  PRODUCT_NAME,
  PLUGIN_NAME,
  PLATFORM_NAME,
  SLUG,
  ENV_PREFIX,
  PRIMARY_SOUNDBOARD_ID,
  buttonUuidSeed,
  soundboardUuidSeed,
  envName,
});
