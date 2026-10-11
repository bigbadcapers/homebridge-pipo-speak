"use strict";

const { Speaker } = require("./lib/speaker");
const { SpeakHttpServer } = require("./lib/http-server");
const { scanSounds } = require("./lib/soundboard-scanner");
const {
  buildSoundboardInputs,
  setupSoundboardAccessory,
} = require("./lib/soundboard");
const {
  PRODUCT_NAME,
  PLUGIN_NAME,
  PLATFORM_NAME,
  SLUG,
  PRIMARY_SOUNDBOARD_ID,
  buttonUuidSeed,
  soundboardUuidSeed,
  envName,
} = require("./lib/identity");
const { ensureStorageLayout } = require("./lib/storage");
const { RuntimeAssets } = require("./lib/runtime-assets");

let Service;
let Characteristic;

module.exports = (api) => {
  Service = api.hap.Service;
  Characteristic = api.hap.Characteristic;
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, HomePodSpeakPlatform);
};

class HomePodSpeakPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.accessories = [];
    this.storage = ensureStorageLayout(this.api.user.storagePath());

    this.buttons = Array.isArray(this.config.buttons)
      ? this.config.buttons
      : [];

    this.soundboard = this.config.soundboard || {};
    this.soundboards = this._soundboardConfigs();
    const warmSoundboard = this.soundboards.find(
      ({ config }) =>
        config.enabled === true && config.warmConnection !== false,
    );
    const defaultAtvId =
      this.config.atvId ||
      (warmSoundboard && warmSoundboard.config.atvId) ||
      this.soundboard.atvId;

    this.assets = new RuntimeAssets({
      log: this.log,
      piperDir: this.storage.piper,
      voicesDir: this.storage.voices,
      tmpDir: this.storage.tmp,
    });

    this.speaker = new Speaker({
      log,
      voice: this.config.voice,
      defaultVolume:
        this.config.defaultVolume != null ? this.config.defaultVolume : 75,
      speed: this.config.speed,
      maxChars: this.config.maxChars,
      minAvailableMb:
        this.config.minAvailableMb != null ? this.config.minAvailableMb : 90,
      cooldownSeconds:
        this.config.cooldownSeconds != null ? this.config.cooldownSeconds : 4,
      piperThreads: this.config.piperThreads,
      playback: this.config.playback || "auto",
      homepodRadioPlayBase: this.config.homepodRadioPlayBase,
      mediaPath: this.config.mediaPath || this.storage.media,
      atvId: defaultAtvId,
      chimeFile: this.config.chimeFile,
      soundsDir:
        this.config.soundsDir || this.config.mediaPath || this.storage.media,
      chimeGapMs: this.config.chimeGapMs,
      kokoro: this.config.kokoro,
      fallbackVoices: this.config.fallbackVoices,
      restoreVolume: this.config.restoreVolume === true,
      cacheEnabled: this.config.cacheEnabled !== false,
      cacheMaxEntries: this.config.cacheMaxEntries,
      cacheDir:
        this.config.cacheDir ||
        process.env[envName("CACHE_DIR")] ||
        this.storage.cache,
      piperDir: this.storage.piper,
      voicesDir: this.storage.voices,
      tmpDir: this.storage.tmp,
      assets: this.assets,
      azure: this.config.azure,
      warmConnection: !!warmSoundboard && !!defaultAtvId,
      warmSpeech: this.config.warmSpeech === true,
    });

    this.httpServer = null;

    this.api.on("didFinishLaunching", () => {
      this.prepareRuntimeAssets();
      this.discoverButtons();
      this.maybeStartHttp();
      this.maybePreRender();
      this.maybeSetupSoundboards();
    });

    this.api.on("shutdown", () => {
      if (this.httpServer) {
        this.httpServer.stop();
      }
      if (this.speaker) {
        this.speaker.stop();
      }
    });
  }

  prepareRuntimeAssets() {
    this.assets.prepare(this.speaker.voice).catch((error) => {
      this.log.warn(
        `${SLUG}: offline speech assets are unavailable (${error.message}); ` +
          "Kokoro or Azure speech can continue when configured.",
      );
    });
  }

  // Restore cached accessories on startup.
  configureAccessory(accessory) {
    this.accessories.push(accessory);
  }

  _soundboardConfigs() {
    const soundboards = [];
    if (this.soundboard && typeof this.soundboard === "object") {
      soundboards.push({
        config: this.soundboard,
        defaultId: PRIMARY_SOUNDBOARD_ID,
        index: 0,
      });
    }
    const extraSoundboards = Array.isArray(this.config.soundboards)
      ? this.config.soundboards
      : [];
    for (let index = 0; index < extraSoundboards.length; index++) {
      const config = extraSoundboards[index];
      if (config && typeof config === "object") {
        soundboards.push({
          config,
          defaultId: `additional-${index + 1}`,
          index: index + 1,
        });
      }
    }
    return soundboards;
  }

  /**
   * Build the per-utterance options for a button: per-button volume (only when
   * the override is on — legacy bare-volume configs still honored), and optional
   * per-button voice, speed, and speaker (atvId) for room routing.
   */
  _buttonOpts(button) {
    const overrideOn =
      button.volumeOverride === true ||
      (button.volumeOverride === undefined && Number.isInteger(button.volume));
    return {
      volume:
        overrideOn && Number.isInteger(button.volume)
          ? button.volume
          : undefined,
      voice: button.voice || undefined,
      speed: Number.isFinite(button.speed) ? button.speed : undefined,
      atvId: button.atvId || undefined,
      chime: button.chime || undefined,
    };
  }

  discoverButtons() {
    const valid = this.buttons.filter((b) => b && b.name && b.phrase);
    if (valid.length === 0) {
      this.log.warn(`${SLUG}: no phrase buttons configured.`);
    }

    const wantedUuids = new Set();
    for (const button of valid) {
      const uuid = this.api.hap.uuid.generate(buttonUuidSeed(button.name));
      wantedUuids.add(uuid);
      let accessory = this.accessories.find((a) => a.UUID === uuid);
      if (accessory) {
        accessory.context.button = button;
        this.setupSwitch(accessory, button);
        this.api.updatePlatformAccessories([accessory]);
      } else {
        accessory = new this.api.platformAccessory(button.name, uuid);
        accessory.context.button = button;
        this.setupSwitch(accessory, button);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.accessories.push(accessory);
        this.log.info(`${SLUG}: added button "${button.name}"`);
      }
    }

    // Remove cached accessories that are no longer in config.
    const stale = this.accessories.filter((a) => !wantedUuids.has(a.UUID));
    if (stale.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.accessories = this.accessories.filter((a) =>
        wantedUuids.has(a.UUID),
      );
      for (const a of stale) {
        this.log.info(`${SLUG}: removed stale button "${a.displayName}"`);
      }
    }
  }

  setupSwitch(accessory, button) {
    const info =
      accessory.getService(Service.AccessoryInformation) ||
      accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, PRODUCT_NAME)
      .setCharacteristic(Characteristic.Model, "Phrase Button")
      .setCharacteristic(
        Characteristic.SerialNumber,
        accessory.UUID.slice(0, 8),
      );

    const service =
      accessory.getService(Service.Switch) ||
      accessory.addService(Service.Switch, button.name);

    // Keep the displayed name in sync if the user renamed the button.
    service.setCharacteristic(Characteristic.Name, button.name);

    const onChar = service.getCharacteristic(Characteristic.On);
    onChar.removeAllListeners("get");
    onChar.removeAllListeners("set");

    onChar.on("get", (cb) => cb(null, false));
    onChar.on("set", (value, cb) => {
      // Acknowledge immediately so HomeKit doesn't block.
      cb(null);
      if (!value) {
        return;
      }
      const current = accessory.context.button || button;
      this.speaker
        .say(current.phrase, this._buttonOpts(current))
        .then((result) => {
          if (result.code !== 200) {
            this.log.warn(
              `${SLUG}: "${current.name}" -> ${result.code} ${result.message}`,
            );
          }
        });
      // Momentary: snap back to off so it behaves like a button.
      setTimeout(() => {
        service.updateCharacteristic(Characteristic.On, false);
      }, 800);
    });
  }

  maybeStartHttp() {
    if (!this.config.enableHttp) {
      return;
    }
    this.httpServer = new SpeakHttpServer({
      log: this.log,
      speaker: this.speaker,
      port: this.config.httpPort || 8095,
      bind: this.config.httpBind || "0.0.0.0",
      maxChars: this.config.maxChars,
      token: this.config.httpToken,
    });
    this.httpServer.start();
  }

  /**
   * Opt-in: synthesize + cache every fixed phrase once, in the background, so the
   * first real press replays a file instead of synthesizing on demand. Paced
   * through the speaker's serialized, memory-gated chain so it can't OOM a small
   * board even with many buttons.
   */
  maybePreRender() {
    if (!this.config.preRender) {
      return;
    }
    const valid = this.buttons.filter((b) => b && b.name && b.phrase);
    if (valid.length === 0) {
      return;
    }
    this.log.info(
      `${SLUG}: pre-rendering ${valid.length} phrase(s) in the background...`,
    );
    (async () => {
      for (const button of valid) {
        const result = await this.speaker.prime(
          button.phrase,
          this._buttonOpts(button),
        );
        if (result.code !== 200) {
          this.log.warn(
            `${SLUG}: pre-render "${button.name}" -> ${result.code} ${result.message}`,
          );
        }
      }
      this.log.info(`${SLUG}: pre-render complete.`);
    })();
  }

  /**
   * Opt-in: expose one or more HomeKit Televisions whose "inputs" are playable
   * audio files. Selecting an input plays that file on the same speaker the
   * plugin speaks through. TVs are published as EXTERNAL accessories because
   * HomeKit only surfaces one Television per bridge.
   */
  maybeSetupSoundboards() {
    for (const soundboard of this.soundboards) {
      this.maybeSetupSoundboard(soundboard);
    }
  }

  maybeSetupSoundboard(soundboard) {
    const sb = soundboard.config || {};
    if (!sb.enabled) {
      return;
    }
    const folder = sb.sourceFolder;
    if (!folder) {
      this.log.warn(
        `${SLUG}: soundboard enabled but no source folder set; skipping.`,
      );
      return;
    }
    const name = (sb.name && String(sb.name).trim()) || "Soundboard";
    const maxSounds =
      Number.isInteger(sb.maxSounds) && sb.maxSounds > 0 ? sb.maxSounds : 10;
    const soundFiles = Array.isArray(sb.soundFiles)
      ? sb.soundFiles.filter((file) => typeof file === "string" && file.trim())
      : [];
    const sourceDescription =
      soundFiles.length > 0
        ? `configured sound files under "${folder}"`
        : `playable audio under "${folder}"`;

    let sounds;
    try {
      sounds = scanSounds(folder, { maxSounds, soundFiles });
    } catch (err) {
      this.log.error(
        `${SLUG}: soundboard scan of "${folder}" failed (${err.message}).`,
      );
      return;
    }
    if (sounds.length === 0) {
      this.log.warn(
        `${SLUG}: soundboard found no ${sourceDescription}; skipping.`,
      );
      return;
    }
    this.log.info(
      `${SLUG}: soundboard "${name}" found ${sounds.length} ${sourceDescription}.`,
    );

    const inputs = buildSoundboardInputs(sounds);

    const stableId = (sb.id && String(sb.id).trim()) || soundboard.defaultId;
    const uuid = this.api.hap.uuid.generate(soundboardUuidSeed(stableId));
    const accessory = new this.api.platformAccessory(
      name,
      uuid,
      this.api.hap.Categories.TELEVISION,
    );

    const opts = {
      volume: Number.isInteger(sb.volume) ? sb.volume : undefined,
      atvId: sb.atvId || undefined,
      warmConnection: sb.warmConnection !== false,
      cooldown: false,
    };

    setupSoundboardAccessory({
      api: this.api,
      Service,
      Characteristic,
      log: this.log,
      accessory,
      name,
      inputs,
      onSelect: (filePath, input) => {
        this.speaker.playFile(filePath, opts).then((result) => {
          if (result.code !== 200) {
            this.log.warn(
              `${SLUG}: soundboard "${input.name}" -> ${result.code} ${result.message}`,
            );
          }
        });
      },
    });

    // A Television must be published outside the bridge (one TV per bridge).
    this.api.publishExternalAccessories(PLUGIN_NAME, [accessory]);
    this.log.info(
      `${SLUG}: soundboard "${name}" published with ${inputs.length - 1} input(s) + None.`,
    );
  }
}
