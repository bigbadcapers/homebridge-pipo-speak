"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const { spawn } = require("child_process");

const { resolvePiperBin, resolveVoiceFile } = require("./paths");
const { PhraseCache } = require("./cache");
const { WarmPlayer } = require("./warm-player");
const { AzureTts } = require("./azure-tts");
const {
  KokoroTts,
  DEFAULT_KOKORO_URL,
  DEFAULT_KOKORO_VOICE,
} = require("./kokoro-tts");
const { resolveSound, listSounds } = require("./sounds");
const { RadioHelperCheck } = require("./radio-helper");
const { VOICE_ASSETS } = require("./runtime-assets");
const { SLUG, envName } = require("./identity");
const { version: PACKAGE_VERSION } = require("../package.json");
const {
  clampVolume,
  speedToLengthScale,
  normalizeText,
  wavDurationSeconds,
  computeTimeout,
  synthTimeoutMs,
} = require("./util");

// --- Watchdog tuning ---------------------------------------------------------
// atvremote stream_file blocks for the full clip, so the playback watchdog is
// sized to the measured audio length plus AirPlay-handshake headroom; an
// unreadable clip falls back to a generous cap. This mirrors the duration-aware
// timeout adopted upstream in homebridge-homepod-radio (issue #360), where a
// fixed ceiling cut long audio off mid-stream.
const PLAY_TIMEOUT_PADDING_MS = 30000;
const UNKNOWN_PLAY_TIMEOUT_MS = 10 * 60 * 1000;
// The proven 60 s ceiling comfortably covers the default 600-char limit; longer
// text (a raised maxChars) earns 100 ms/char more so a slow-but-healthy render
// on a constrained Pi is never killed prematurely.
const SYNTH_TIMEOUT_FLOOR_MS = 60000;
const SYNTH_TIMEOUT_PER_CHAR_MS = 100;
// A few KB is enough to reach the WAV `data` chunk's declared size field.
const WAV_HEADER_READ_BYTES = 4096;
const NORMALIZED_AUDIO_EXTENSIONS = new Set([".aif", ".aiff"]);
const PIPER_QUALITY = 10;
const KOKORO_QUALITY = 90;
const AZURE_QUALITY = 100;
const PROVIDERS = new Set(["kokoro", "azure", "piper"]);
const DEFAULT_PIPER_VOICE = "en_US-lessac-low";
const DEFAULT_AZURE_VOICE = "en-US-Ava:DragonHDLatestNeural";
const RADIO_PROBE_TIMEOUT_MS = 750;
const ATVREMOTE_LAUNCHER = path.join(__dirname, "atvremote.py");
// homepod-radio's /play returns as soon as streaming starts. Hold the queue for
// the clip length plus AirPlay buffering so the next utterance cannot cut the
// current one off mid-sentence.
const RADIO_TAIL_MS = 2500;
const DEFAULT_CHIME_GAP_MS = 250;
const MAX_CHIME_GAP_MS = 5000;
const MIX_TIMEOUT_MS = 30000;

/**
 * Speaker — the memory-safe synthesis + playback engine.
 *
 * Everything here is built around one hard constraint learned on a 416 MB
 * Raspberry Pi with a 15 s hardware watchdog: only ever run ONE short-lived
 * Piper process at a time, refuse to start when free RAM is below a floor, and
 * pace successive runs with a cooldown. Piper is an external binary that exits
 * after each clip, so its memory is fully reclaimed between utterances — we
 * never load a speech model inside the Homebridge process.
 *
 * A small on-disk WAV cache (see lib/cache.js) means a repeated phrase is
 * replayed from a file instead of re-synthesized — so the memory gate only ever
 * gates a genuine cache miss.
 */
class Speaker {
  /**
   * @param {object} opts
   * @param {object} opts.log Homebridge logger
   * @param {string} opts.voice provider-qualified default voice
   * @param {number} opts.defaultVolume 0-100
   * @param {number} [opts.speed] default speech speed (0.5-2.0, 1 = normal)
   * @param {number} opts.maxChars
   * @param {number} opts.minAvailableMb pre-flight MemAvailable floor (0 = off)
   * @param {number} opts.cooldownSeconds
   * @param {number} [opts.piperThreads]
   * @param {string} opts.playback "auto" | "homepod-radio" | "pyatv"
   * @param {string} opts.homepodRadioPlayBase
   * @param {string} opts.mediaPath
   * @param {string} [opts.atvId]
   * @param {string} [opts.chimeFile] optional sound played before each phrase
   * @param {string} [opts.soundsDir] root for per-request pre-roll sounds
   * @param {number} [opts.chimeGapMs] silence between pre-roll and phrase
   * @param {object} [opts.kokoro] { enabled, url, timeoutSeconds }
   * @param {string[]} [opts.fallbackVoices] ordered provider-qualified voices
   * @param {boolean} [opts.warmSpeech] also speak over the warm pyatv link
   * @param {boolean} [opts.restoreVolume] restore prior pyatv volume after play
   * @param {boolean} [opts.cacheEnabled] cache synthesized phrases (default true)
   * @param {number} [opts.cacheMaxEntries] cache eviction cap (default 64)
   * @param {string} opts.cacheDir persistent cache directory
   * @param {string} opts.piperDir Homebridge-owned Piper directory
   * @param {string} opts.voicesDir Homebridge-owned voice directory
   * @param {string} opts.tmpDir Homebridge-owned temporary directory
   */
  constructor(opts) {
    this.log = opts.log;
    this.defaultVoice = normalizeVoiceId(opts.voice) || {
      provider: "piper",
      voice: DEFAULT_PIPER_VOICE,
    };
    this.voice =
      this.defaultVoice.provider === "piper"
        ? this.defaultVoice.voice
        : DEFAULT_PIPER_VOICE;
    this.defaultVolume = clampVolume(opts.defaultVolume, 75);
    this.speed = Number.isFinite(opts.speed) && opts.speed > 0 ? opts.speed : 1;
    this.maxChars = opts.maxChars > 0 ? opts.maxChars : 600;
    this.minAvailableMb = opts.minAvailableMb >= 0 ? opts.minAvailableMb : 90;
    this.cooldownMs = Math.max(0, (opts.cooldownSeconds || 0) * 1000);
    this.piperThreads = opts.piperThreads;
    this.playback = opts.playback || "auto";
    this.homepodRadioPlayBase = (
      opts.homepodRadioPlayBase || "http://127.0.0.1:7654/play"
    ).replace(/\/$/, "");
    this.mediaPath = opts.mediaPath;
    this.piperDir = opts.piperDir;
    this.voicesDir = opts.voicesDir;
    this.tmpDir = opts.tmpDir;
    this.assets = opts.assets || null;
    for (const [name, value] of Object.entries({
      cacheDir: opts.cacheDir,
      mediaPath: this.mediaPath,
      piperDir: this.piperDir,
      voicesDir: this.voicesDir,
      tmpDir: this.tmpDir,
    })) {
      if (!value) {
        throw new Error(`${name} is required`);
      }
    }
    this.atvId = opts.atvId;
    this.chimeFile = opts.chimeFile || null;
    this.soundsDir = opts.soundsDir || this.mediaPath;
    this.chimeGapMs =
      Number.isFinite(opts.chimeGapMs) && opts.chimeGapMs >= 0
        ? Math.min(MAX_CHIME_GAP_MS, Math.round(opts.chimeGapMs))
        : DEFAULT_CHIME_GAP_MS;
    this.restoreVolume = opts.restoreVolume === true;
    this.outputName = `${SLUG}-latest.wav`;

    // Radio's /play only proves its helper was spawned, so probe that helper
    // separately; a broken one makes "auto" playback use pyatv instead.
    this.radioHelper =
      opts.radioHelper ||
      (this.playback === "pyatv"
        ? null
        : new RadioHelperCheck({ streamHelper: opts.radioStreamHelper }));
    this._radioHelperState = null;
    if (this.radioHelper) {
      this._radioHelperVerdict().catch(() => {});
    }

    // Optional warm pyatv connection for low-latency playback. A resident
    // worker holds one AirPlay connection open so a clip plays almost instantly
    // instead of paying the cold connect each time; if it isn't ready playback
    // falls back to the normal route, so this is purely additive. Soundboards
    // always use it when it exists; speech uses it only when warmSpeech is on.
    this.warmConnection =
      (opts.warmConnection === true || opts.warmSpeech === true) &&
      !!this.atvId;
    this.warmSpeech = opts.warmSpeech === true && this.warmConnection;
    this.warm = null;
    if (this.warmConnection) {
      this.warm = new WarmPlayer({
        log: this.log,
        atvId: this.atvId,
        verbose: opts.warmVerbose === true,
      });
      this.warm.start();
    }

    this.cache = new PhraseCache({
      log: opts.log,
      dir: opts.cacheDir,
      enabled: opts.cacheEnabled !== false,
      maxEntries: opts.cacheMaxEntries != null ? opts.cacheMaxEntries : 64,
    });

    // Optional Azure cloud voice. When enabled and configured, a cache miss is
    // rendered by Azure over HTTPS instead of by the local Piper model — a plain
    // network+file operation, so the RAM/watchdog gate that protects the offline
    // path does not apply. Falls back to offline Piper when the key is missing.
    this.azure = null;
    this.azureVoice = null;
    if (opts.azure && opts.azure.enabled) {
      const azure = new AzureTts({
        log: this.log,
        region: opts.azure.region,
        key: opts.azure.key || process.env[envName("AZURE_KEY")],
        tmpDir: this.tmpDir,
        voice:
          this.defaultVoice.provider === "azure"
            ? this.defaultVoice.voice
            : DEFAULT_AZURE_VOICE,
      });
      this.azureVoice = azure.voice;
      if (azure.configured()) {
        this.azure = azure;
        this.log.info(
          `${SLUG}: Azure cloud voice enabled (${azure.voice} @ ${azure.region})`,
        );
      } else {
        this.log.warn(
          `${SLUG}: Azure cloud voice enabled but no subscription key set ` +
            `(config.azure.key or ${envName("AZURE_KEY")}); Azure voices are skipped.`,
        );
      }
    }

    // Optional Kokoro-82M voice served by a resident local engine (see
    // extras/kokoro-server). Recommended primary voice where a small NVIDIA GPU
    // or a fast CPU is available; Azure and Piper remain fallbacks.
    this.kokoro = null;
    this.kokoroVoice = null;
    if (opts.kokoro && opts.kokoro.enabled) {
      const kokoro = new KokoroTts({
        log: this.log,
        url: opts.kokoro.url || DEFAULT_KOKORO_URL,
        tmpDir: this.tmpDir,
        timeoutMs:
          Number(opts.kokoro.timeoutSeconds) > 0
            ? Number(opts.kokoro.timeoutSeconds) * 1000
            : undefined,
        voice:
          this.defaultVoice.provider === "kokoro"
            ? this.defaultVoice.voice
            : DEFAULT_KOKORO_VOICE,
      });
      this.kokoroVoice = kokoro.voice;
      if (kokoro.configured()) {
        this.kokoro = kokoro;
        this.log.info(
          `${SLUG}: Kokoro local voice enabled (${kokoro.voice} @ ${kokoro.url})`,
        );
      } else {
        this.log.warn(
          `${SLUG}: Kokoro enabled but its service URL is invalid; skipping Kokoro.`,
        );
      }
    }

    this.fallbackVoices = this._fallbackVoices(opts);

    // Serialize every utterance: at most one Piper process at any time, and
    // one clip on the speaker at a time.
    this._chain = Promise.resolve();
  }

  /**
   * Ordered fallbacks tried after the requested and default voices. An explicit
   * list wins; otherwise every configured engine is tried, best first, with
   * offline Piper last so speech still works without a network or GPU.
   */
  _fallbackVoices(opts) {
    if (Array.isArray(opts.fallbackVoices) && opts.fallbackVoices.length > 0) {
      const explicit = opts.fallbackVoices
        .map((value) => normalizeVoiceId(value))
        .filter(Boolean);
      if (explicit.length > 0) {
        return explicit;
      }
    }
    const fallbacks = [];
    if (this.kokoro) {
      fallbacks.push({ provider: "kokoro", voice: this.kokoroVoice });
    }
    if (opts.azure && opts.azure.enabled) {
      fallbacks.push({
        provider: "azure",
        voice: this.azureVoice || DEFAULT_AZURE_VOICE,
      });
    }
    fallbacks.push({ provider: "piper", voice: this.voice });
    return fallbacks;
  }

  /** True for "default" or a provider-qualified voice this plugin can route. */
  isVoiceId(value) {
    return value === "default" || normalizeVoiceId(value) !== null;
  }

  /**
   * Run `task` after everything already queued. A task may return `holdMs` to
   * keep the queue closed while its audio is still playing; that field is
   * stripped from the result handed back to the caller.
   */
  _enqueue(task) {
    const next = this._chain.then(task, task);
    this._chain = next.then(
      (result) =>
        result && result.holdMs > 0 ? delay(result.holdMs) : undefined,
      () => undefined,
    );
    return next.then((result) => {
      if (!result || result.holdMs === undefined) {
        return result;
      }
      const { holdMs: _holdMs, ...rest } = result;
      return rest;
    });
  }

  /**
   * Queue an utterance. Resolves to { code, message }. Never rejects.
   * Back-compatible: the second argument may be a plain volume number, or an
   * options object { volume, voice, speed, atvId, playback, mediaPath }.
   * @param {string} text
   * @param {number|object} [volumeOrOpts]
   */
  say(text, volumeOrOpts) {
    const opts = normalizeOpts(volumeOrOpts);
    return this._enqueue(() => this._sayNow(text, opts));
  }

  /**
   * Synthesize + cache a phrase WITHOUT playing it (startup pre-render). Same
   * serialized, memory-gated path as say(). Resolves to { code, message }.
   * @param {string} text
   * @param {number|object} [volumeOrOpts]
   */
  prime(text, volumeOrOpts) {
    const opts = normalizeOpts(volumeOrOpts);
    return this._enqueue(() => this._primeNow(text, opts));
  }

  /**
   * Queue playback of an EXISTING audio file (no synthesis) on the same target
   * as say(). Used by the soundboard. Resolves to { code, message }; never
   * rejects. Goes through the same serialized chain so a clip can't overlap a
   * spoken phrase. The memory gate does not apply — nothing is synthesized.
   * @param {string} filePath absolute path to a playable audio file
   * @param {number|object} [volumeOrOpts]
   */
  playFile(filePath, volumeOrOpts) {
    const opts = normalizeOpts(volumeOrOpts);
    return this._enqueue(() => this._playFileNow(filePath, opts));
  }

  /** Stop background workers (warm pyatv connection) on shutdown. */
  stop() {
    if (this.warm) {
      this.warm.stop();
      this.warm = null;
    }
  }

  /** Lightweight status snapshot for the /healthz route. */
  stats() {
    return {
      status: "ok",
      version: PACKAGE_VERSION,
      voice: formatVoiceId(this.defaultVoice),
      backend: this.defaultVoice.provider,
      fallbacks: this.fallbackVoices.map(formatVoiceId),
      availableMb: availableMb(),
      minAvailableMb: this.minAvailableMb,
      cacheEnabled: this.cache.enabled,
      cacheSize: this.cache.size(),
      chime: Boolean(this.chimeFile),
      warmSpeech: this.warmSpeech,
      warmReady: Boolean(this.warm && this.warm.isReady()),
    };
  }

  /** stats() plus a short live probe of the Kokoro engine, when enabled. */
  async health() {
    const status = this.stats();
    if (this.kokoro) {
      const engine = await this.kokoro.health();
      status.kokoro = {
        url: this.kokoro.url,
        reachable: Boolean(engine && engine.ok),
        device: engine ? engine.device : undefined,
        lastError: this.kokoro.lastError || undefined,
      };
    }
    if (this.azure || this.azureVoice) {
      status.azure = { configured: Boolean(this.azure) };
    }
    if (this.radioHelper) {
      const helper = await this._radioHelperVerdict();
      status.radio = {
        playback: this.playback,
        streamHelper: helper.state,
        detail: helper.ok ? undefined : helper.detail,
        checkedAt: helper.checkedAt,
      };
    }
    return status;
  }

  /** Radio helper verdict, logging only when its state changes. */
  async _radioHelperVerdict() {
    const verdict = await this.radioHelper.check();
    if (verdict.state !== this._radioHelperState) {
      const previous = this._radioHelperState;
      this._radioHelperState = verdict.state;
      if (verdict.state === "failed") {
        this.log.warn(
          `${SLUG}: HomePod Radio's stream helper cannot start (${verdict.detail}); ` +
            `${this.playback === "auto" ? "speech will use pyatv directly" : "Radio playback will fail"} until it is fixed`,
        );
      } else if (verdict.state === "ok" && previous === "failed") {
        this.log.info(`${SLUG}: HomePod Radio's stream helper starts again`);
      }
    }
    return verdict;
  }

  /** Voices callers can request, grouped by provider. */
  async voices() {
    const result = {
      default: formatVoiceId(this.defaultVoice),
      fallbacks: this.fallbackVoices.map(formatVoiceId),
      providers: {},
    };
    if (this.kokoro) {
      const names = await this.kokoro.voices();
      result.providers.kokoro = (names || []).map((v) => `kokoro:${v}`);
    }
    if (this.azure) {
      result.providers.azure = [`azure:${this.azureVoice}`];
    }
    result.providers.piper = Object.keys(VOICE_ASSETS).map((v) => `piper:${v}`);
    return result;
  }

  /** Pre-roll sound names callers can pass as `chime`. */
  sounds(limit) {
    return listSounds(this.soundsDir, { limit });
  }

  /**
   * Resolve the pre-roll for one utterance: an explicit per-request sound,
   * "none" to skip the configured chime, or the configured chimeFile.
   * Throws a 400/404-tagged error for an invalid or missing requested sound.
   */
  _chimeFor(opts) {
    const requested = opts.chime;
    if (requested != null && String(requested).trim() !== "") {
      const name = String(requested).trim();
      if (name.toLowerCase() === "none") {
        return null;
      }
      return resolveSound(this.soundsDir, name);
    }
    if (this.chimeFile && fs.existsSync(this.chimeFile)) {
      return this.chimeFile;
    }
    return null;
  }

  async _sayNow(rawText, opts) {
    const text = this._clean(rawText);
    if (!text) {
      return { code: 400, message: "empty text" };
    }
    const voice = opts.voice;
    const lengthScale = speedToLengthScale(
      opts.speed != null ? opts.speed : this.speed,
    );
    const vol = clampVolume(opts.volume, this.defaultVolume);
    const route = this._route(opts);

    let prepared;
    let mixed = null;
    try {
      // Validate the pre-roll before synthesizing so a bad name fails fast.
      const chime = this._chimeFor(opts);
      prepared = await this._prepareWav(text, voice, lengthScale);
      if (opts.dryRun) {
        return {
          code: 200,
          message: `ok: rendered ${text.length} chars${prepared.fromCache ? " (cached)" : ""}; not played`,
          provider: prepared.provider,
          voice: prepared.voice,
          cached: prepared.fromCache,
          chime: chime ? path.basename(chime) : null,
          played: false,
          holdMs: 0,
        };
      }
      let playPath = prepared.path;
      if (chime) {
        mixed = await this._withChime(chime, prepared.path).catch((err) => {
          this.log.warn(
            `${SLUG}: could not join pre-roll and phrase (${err.message}); playing them separately`,
          );
          return null;
        });
        if (mixed) {
          playPath = mixed;
        } else {
          try {
            const first = await this._play(chime, vol, route);
            if (first.async) {
              // Let a WAV pre-roll finish before the phrase replaces it.
              const seconds = readWavDurationSeconds(chime);
              if (seconds > 0) {
                await delay(Math.ceil(seconds * 1000) + RADIO_TAIL_MS);
              }
            }
          } catch (err) {
            this.log.warn(`${SLUG}: chime failed (${err.message})`);
          }
        }
      }
      const playback = await this._play(playPath, vol, route, {
        warm: this.warmSpeech,
      });
      this.log.info(
        `${SLUG}: spoke ${text.length} chars at volume ${vol}` +
          ` with ${prepared.provider} voice "${prepared.voice}"` +
          `${prepared.fromCache ? " (cached)" : ""}` +
          `${chime ? ` after "${path.basename(chime)}"` : ""}` +
          ` via ${playback.via}`,
      );
      return {
        code: 200,
        message: `ok: spoke ${text.length} chars${prepared.fromCache ? " (cached)" : ""}`,
        provider: prepared.provider,
        voice: prepared.voice,
        cached: prepared.fromCache,
        chime: chime ? path.basename(chime) : null,
        played: true,
        route: playback.via,
        holdMs: this._holdAfter(playback, playPath),
      };
    } catch (err) {
      const code = err.httpCode || 500;
      if (code === 503 || code === 400 || code === 404) {
        this.log.warn(`${SLUG}: ${err.message}`);
      } else {
        this.log.error(`${SLUG}: ${err.message}`);
      }
      return { code, message: err.message, holdMs: this.cooldownMs };
    } finally {
      if (prepared && prepared.temp && prepared.path) {
        fs.promises.unlink(prepared.path).catch(() => {});
      }
      if (mixed) {
        fs.promises.unlink(mixed).catch(() => {});
      }
    }
  }

  /**
   * How long the queue must stay closed after a playback hand-off. A blocking
   * route (pyatv, warm link) already waited for the clip; homepod-radio only
   * started it, so wait out the clip's measured length as well.
   */
  _holdAfter(playback, playedPath) {
    if (!playback || !playback.async) {
      return this.cooldownMs;
    }
    const seconds = readWavDurationSeconds(playedPath);
    const playingMs =
      seconds && seconds > 0 ? Math.ceil(seconds * 1000) + RADIO_TAIL_MS : 0;
    return Math.max(this.cooldownMs, playingMs);
  }

  /**
   * Join a pre-roll sound and a phrase into one 44.1 kHz stereo WAV with a
   * short gap, so they play back-to-back in a single AirPlay session (no second
   * connection handshake between the tone and the announcement).
   * @returns {Promise<string>} temp WAV path owned by the caller
   */
  async _withChime(chimePath, speechPath) {
    if (!hasBin("ffmpeg")) {
      throw new Error("ffmpeg is not installed");
    }
    const output = path.join(
      this.tmpDir,
      `${SLUG}-preroll-${process.pid}-${Date.now()}.wav`,
    );
    const format =
      "aformat=sample_fmts=s16:sample_rates=44100:channel_layouts=stereo";
    const gap =
      this.chimeGapMs > 0 ? `,apad=pad_dur=${this.chimeGapMs / 1000}` : "";
    try {
      await spawnOk(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          chimePath,
          "-i",
          speechPath,
          "-filter_complex",
          `[0:a]${format}${gap}[a0];[1:a]${format}[a1];[a0][a1]concat=n=2:v=0:a=1[out]`,
          "-map",
          "[out]",
          "-c:a",
          "pcm_s16le",
          output,
        ],
        "ffmpeg pre-roll mix",
        MIX_TIMEOUT_MS,
      );
      return output;
    } catch (err) {
      await fs.promises.unlink(output).catch(() => {});
      throw err;
    }
  }

  async _playFileNow(filePath, opts) {
    if (!filePath || typeof filePath !== "string") {
      return { code: 400, message: "no file path" };
    }
    if (!fs.existsSync(filePath)) {
      return { code: 404, message: `file not found: ${filePath}` };
    }
    const vol = clampVolume(opts.volume, this.defaultVolume);
    const route = this._route(opts);
    let prepared;
    try {
      prepared = await this._normalizeForPlayback(filePath);
      const playbackPath = prepared.path;
      // Fast path: replay on the held warm AirPlay connection if available.
      if (this.warm && this.warm.isReady()) {
        const ok = await this.warm.playFile(playbackPath, vol);
        if (ok) {
          this.log.info(
            `${SLUG}: played "${path.basename(filePath)}" at volume ${vol} (warm)`,
          );
          return {
            code: 200,
            message: `ok: played ${path.basename(filePath)}`,
            holdMs: this.cooldownMs,
          };
        }
        this.log.warn(
          `${SLUG}: warm playback unavailable; falling back to /play route`,
        );
      }
      const ext = path.extname(playbackPath).toLowerCase() || ".wav";
      route.outName = `${SLUG}-soundboard${ext}`;
      const playback = await this._play(playbackPath, vol, route);
      this.log.info(
        `${SLUG}: played "${path.basename(filePath)}" at volume ${vol}`,
      );
      return {
        code: 200,
        message: `ok: played ${path.basename(filePath)}`,
        holdMs: this._holdAfter(playback, playbackPath),
      };
    } catch (err) {
      const code = err.httpCode || 500;
      this.log.error(`${SLUG}: ${err.message}`);
      return { code, message: err.message, holdMs: this.cooldownMs };
    } finally {
      if (prepared && prepared.temp) {
        await fs.promises.unlink(prepared.path).catch(() => {});
      }
    }
  }

  async _normalizeForPlayback(filePath) {
    if (
      !NORMALIZED_AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase())
    ) {
      return { path: filePath, temp: false };
    }
    if (!hasBin("ffmpeg")) {
      throw new Error("ffmpeg is required to normalize AIFF audio");
    }
    const output = path.join(
      this.tmpDir,
      `${SLUG}-normalized-${process.pid}-${Date.now()}.wav`,
    );
    try {
      await spawnOk(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          filePath,
          "-vn",
          "-acodec",
          "pcm_s16le",
          "-ar",
          "44100",
          "-ac",
          "2",
          output,
        ],
        "ffmpeg AIFF normalization",
        UNKNOWN_PLAY_TIMEOUT_MS,
      );
      return { path: output, temp: true };
    } catch (err) {
      await fs.promises.unlink(output).catch(() => {});
      throw err;
    }
  }

  async _primeNow(rawText, opts) {
    const text = this._clean(rawText);
    if (!text) {
      return { code: 400, message: "empty text" };
    }
    const voice = opts.voice;
    const lengthScale = speedToLengthScale(
      opts.speed != null ? opts.speed : this.speed,
    );

    let prepared;
    try {
      prepared = await this._resolveWav(text, voice, lengthScale);
      return {
        code: 200,
        message: prepared.fromCache ? "already cached" : "primed",
        holdMs: prepared.fromCache ? 0 : this.cooldownMs,
      };
    } catch (err) {
      const code = err.httpCode || 500;
      return { code, message: err.message, holdMs: this.cooldownMs };
    } finally {
      if (prepared && prepared.temp) {
        fs.promises.unlink(prepared.path).catch(() => {});
      }
    }
  }

  _clean(rawText) {
    let text = normalizeText(rawText);
    if (text.length > this.maxChars) {
      text = text.slice(0, this.maxChars);
    }
    return text;
  }

  _route(opts) {
    return {
      atvId: opts.atvId || this.atvId,
      playback: opts.playback || this.playback,
      mediaPath: opts.mediaPath || this.mediaPath,
      restoreVolume:
        opts.restoreVolume != null ? opts.restoreVolume : this.restoreVolume,
    };
  }

  /** Throw a 503-tagged error if free RAM is below the floor. */
  _gate() {
    if (this.minAvailableMb > 0) {
      const avail = availableMb();
      if (avail != null && avail < this.minAvailableMb) {
        const err = new Error(
          `low memory; refused (available=${avail} MiB, need=${this.minAvailableMb} MiB)`,
        );
        err.httpCode = 503;
        throw err;
      }
    }
  }

  /**
   * Resolve a ready-to-play WAV for this rendering. Cache hit → the cached file
   * (temp:false, never deleted). Miss → memory gate, then synth + cache copy,
   * returning the temp synth file (temp:true, deleted by the caller).
   * @returns {Promise<{path:string, temp:boolean, fromCache:boolean}>}
   */
  async _prepareWav(text, voice, lengthScale) {
    return this._resolveWav(text, voice, lengthScale);
  }

  async _resolveWav(text, voice, lengthScale) {
    const renderers = this._renderers(voice);
    const generated = await this._generateFirstAvailable(
      text,
      lengthScale,
      renderers,
      true,
    );
    return {
      path: generated.path,
      temp: !generated.fromCache,
      fromCache: generated.fromCache === true,
      provider: generated.provider,
      voice: generated.voice,
    };
  }

  _renderers(voice) {
    const requested = normalizeVoiceId(voice) || this.defaultVoice;
    const choices = [requested, this.defaultVoice, ...this.fallbackVoices];
    const seen = new Set();
    const renderers = [];
    for (const choice of choices) {
      const id = formatVoiceId(choice);
      if (!choice || seen.has(id)) {
        continue;
      }
      seen.add(id);
      if (choice.provider === "kokoro") {
        renderers.push({
          provider: "kokoro",
          voice: choice.voice,
          quality: KOKORO_QUALITY,
          synthesize: (text, lengthScale) => {
            if (!this.kokoro) {
              throw new Error("Kokoro is not enabled");
            }
            return this.kokoro.synthesize(text, choice.voice, lengthScale);
          },
        });
      } else if (choice.provider === "azure") {
        renderers.push({
          provider: "azure",
          voice: choice.voice,
          quality: AZURE_QUALITY,
          synthesize: (text, lengthScale) => {
            if (!this.azure) {
              throw new Error(
                "Azure is not configured (no usable subscription key)",
              );
            }
            return this.azure.synthesize(text, choice.voice, lengthScale);
          },
        });
      } else if (choice.provider === "piper") {
        renderers.push({
          provider: "piper",
          voice: choice.voice,
          quality: PIPER_QUALITY,
          synthesize: async (text, lengthScale) => {
            this._gate();
            await this._ensureVoice(choice.voice);
            return this._synthesize(text, choice.voice, lengthScale);
          },
        });
      }
    }
    return renderers;
  }

  async _generate(text, lengthScale, renderer) {
    const path = await renderer.synthesize(text, lengthScale);
    const stored = await this.cache.store(path, text, lengthScale, renderer);
    return { path, stored, ...renderer };
  }

  async _generateFirstAvailable(
    text,
    lengthScale,
    renderers,
    useCache = false,
  ) {
    let lastError;
    for (let index = 0; index < renderers.length; index++) {
      const renderer = renderers[index];
      try {
        if (useCache) {
          const cached = this.cache.getBest(text, lengthScale, renderer);
          if (cached) {
            return { ...cached, fromCache: true };
          }
        }
        return {
          ...(await this._generate(text, lengthScale, renderer)),
          fromCache: false,
        };
      } catch (err) {
        lastError = err;
        const next = renderers[index + 1];
        this.log.warn(
          `${SLUG}: ${renderer.provider} voice "${renderer.voice}" failed ` +
            `(${err.message}); ${next ? `trying ${next.provider} voice "${next.voice}"` : "no fallback voice remains"}.`,
        );
      }
    }
    throw lastError || new Error("no speech renderer available");
  }

  /**
   * Render a cache miss to a temp WAV: Azure cloud voice when enabled (a
   * network+file op, no memory gate), otherwise the memory-gated offline Piper
   * path. Returns the temp WAV path; the caller caches and cleans it up.
   */
  async _render(text, voice, lengthScale) {
    const generated = await this._generateFirstAvailable(
      text,
      lengthScale,
      this._renderers(voice),
    );
    return generated.path;
  }

  /** Prepare the verified Piper engine and selected voice on demand. */
  async _ensureVoice(voice) {
    const v = voice || this.voice;
    if (!this.assets) {
      throw new Error("runtime asset manager is unavailable");
    }
    await Promise.all([this.assets.ensurePiper(), this.assets.ensureVoice(v)]);
  }

  /**
   * Synthesize text to a temp WAV with Piper, applying the same memory pacing
   * proven on the constrained Pi (nice/ionice + capped glibc arenas + optional
   * thread cap). Text is passed on stdin and never interpolated into a shell.
   * @returns {Promise<string>} path to the WAV
   */
  _synthesize(text, voice, lengthScale) {
    return new Promise((resolve, reject) => {
      const piperBin = resolvePiperBin(this.piperDir);
      const voiceFile = resolveVoiceFile(voice || this.voice, this.voicesDir);
      if (!fs.existsSync(piperBin)) {
        return reject(new Error(`piper binary not found: ${piperBin}`));
      }
      if (!fs.existsSync(voiceFile)) {
        return reject(new Error(`voice model not found: ${voiceFile}`));
      }

      const wav = path.join(
        this.tmpDir,
        `${SLUG}-${process.pid}-${Date.now()}.wav`,
      );
      const piperArgs = ["--model", voiceFile, "--output_file", wav];
      if (lengthScale && lengthScale !== 1) {
        piperArgs.push("--length_scale", String(lengthScale));
      }
      if (this.piperThreads) {
        piperArgs.push("--num-threads", String(this.piperThreads));
      }

      // Lower CPU priority (nice) and, where available, idle IO priority
      // (ionice) so a synthesis spike never starves the watchdog feeder.
      let command;
      let args;
      if (process.platform === "linux" && hasBin("ionice")) {
        command = "nice";
        args = ["-n", "10", "ionice", "-c", "3", piperBin, ...piperArgs];
      } else if (process.platform === "linux" && hasBin("nice")) {
        command = "nice";
        args = ["-n", "10", piperBin, ...piperArgs];
      } else {
        command = piperBin;
        args = piperArgs;
      }

      const env = Object.assign({}, process.env, {
        // Cap glibc arenas so onnxruntime worker threads don't inflate Piper's
        // peak RSS with per-thread heap arenas (meaningful on small boards).
        MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || "2",
      });

      const child = spawn(command, args, {
        env,
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      let timedOut = false;
      // Scale the synthesis ceiling to the text length so a long phrase on a
      // slow Pi isn't killed while still rendering (a silent failure mode).
      const synthLimitMs = synthTimeoutMs(
        text.length,
        SYNTH_TIMEOUT_FLOOR_MS,
        SYNTH_TIMEOUT_PER_CHAR_MS,
      );
      const killTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, synthLimitMs);

      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("error", (err) => {
        clearTimeout(killTimer);
        reject(new Error(`failed to start piper: ${err.message}`));
      });
      child.on("close", (codeNum) => {
        clearTimeout(killTimer);
        if (timedOut) {
          fs.promises.unlink(wav).catch(() => {});
          return reject(
            new Error(
              `piper timed out after ${Math.round(synthLimitMs / 1000)}s ` +
                `synthesizing ${text.length} chars`,
            ),
          );
        }
        if (codeNum !== 0) {
          fs.promises.unlink(wav).catch(() => {});
          return reject(
            new Error(
              `piper exited ${codeNum}: ${stderr.trim().slice(0, 200)}`,
            ),
          );
        }
        resolve(wav);
      });

      child.stdin.on("error", () => {});
      child.stdin.write(text);
      child.stdin.end();
    });
  }

  /**
   * Play a WAV on the target. Prefers the homepod-radio /play route (the warm,
   * low-latency path), falling back to pyatv direct streaming. Routing fields
   * (atvId/playback/mediaPath) default to the instance config but can be
   * overridden per call for per-button room routing.
   */
  async _play(wav, volume, route, options = {}) {
    const r = route || {};
    const playback = r.playback || this.playback;
    const mediaPath = r.mediaPath || this.mediaPath;
    const atvId = r.atvId || this.atvId;
    // Reuse the held AirPlay connection when it targets the same speaker.
    if (
      options.warm &&
      this.warm &&
      this.warm.isReady() &&
      atvId === this.atvId
    ) {
      const ok = await this.warm.playFile(wav, volume, this._playTimeoutMs(wav));
      if (ok) {
        return { via: "warm pyatv", async: false };
      }
      this.log.warn(
        `${SLUG}: warm playback unavailable; falling back to the normal route`,
      );
    }
    // Only a helper proven broken ("failed") vetoes Radio; "missing" is
    // inconclusive because the play route may live on another host.
    const helperFailed =
      playback !== "pyatv" &&
      this.radioHelper &&
      (await this._radioHelperVerdict()).state === "failed";
    if (playback === "homepod-radio" && helperFailed) {
      const err = new Error(
        `HomePod Radio's stream helper cannot start (${this.radioHelper.last().detail}); nothing was played`,
      );
      err.httpCode = 500;
      throw err;
    }
    const wantRadio =
      playback === "homepod-radio" ||
      (playback === "auto" &&
        !helperFailed &&
        (await this._homepodRadioReachable()));
    if (wantRadio) {
      try {
        await this._playViaHomepodRadio(wav, volume, mediaPath, r.outName);
        return { via: "homepod-radio", async: true };
      } catch (err) {
        if (playback === "homepod-radio") {
          throw err;
        }
        this.log.warn(
          `${SLUG}: homepod-radio playback failed (${err.message}); falling back to pyatv`,
        );
      }
    }
    await this._playViaPyatv(wav, volume, atvId, r.restoreVolume);
    return { via: "pyatv", async: false };
  }

  _homepodRadioReachable() {
    return tcpEndpointReachable(
      this.homepodRadioPlayBase,
      RADIO_PROBE_TIMEOUT_MS,
    );
  }

  async _playViaHomepodRadio(wav, volume, mediaPath, outName) {
    const dir = mediaPath || this.mediaPath;
    if (!fs.existsSync(dir)) {
      throw new Error(`media path not found: ${dir}`);
    }
    // Atomically publish the clip under a fixed, URL-safe name so the
    // homepod-radio plugin never reads a half-written file. The soundboard
    // passes its own name so the clip keeps its real extension.
    const name = outName || this.outputName;
    const dest = path.join(dir, name);
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    await fs.promises.copyFile(wav, tmp);
    await fs.promises.chmod(tmp, 0o644).catch(() => {});
    await fs.promises.rename(tmp, dest);
    const url = `${this.homepodRadioPlayBase}/${name}/${volume}`;
    await httpGet(url, 20000);
  }

  async _playViaPyatv(wav, volume, atvId, restoreVolume) {
    const id = atvId || this.atvId;
    if (!id) {
      throw new Error("pyatv playback requires a device ID (atvId)");
    }
    if (!hasBin("atvremote")) {
      throw new Error("atvremote (pyatv) not found on PATH");
    }

    let prior = null;
    if (restoreVolume) {
      prior = await this._readPyatvVolume(id).catch(() => null);
    }

    await spawnOk(
      "python3",
      atvremoteArgs(["--id", id, `set_volume=${volume}`, `stream_file=${wav}`]),
      "atvremote",
      this._playTimeoutMs(wav),
    );

    if (restoreVolume && prior != null) {
      await spawnOk(
        "python3",
        atvremoteArgs(["--id", id, `set_volume=${prior}`]),
        "atvremote",
      ).catch(() => {});
    }
  }

  /** Best-effort read of the current pyatv device volume (0-100), or null. */
  async _readPyatvVolume(id) {
    const out = await spawnCapture("python3", atvremoteArgs(["--id", id, "volume"]));
    const m = out.match(/(\d+(?:\.\d+)?)/);
    if (!m) {
      return null;
    }
    const n = Math.round(parseFloat(m[1]));
    return n >= 0 && n <= 100 ? n : null;
  }

  /**
   * Size the pyatv stream_file watchdog to the clip about to play. atvremote
   * blocks for the full audio duration, so a fixed ceiling would cut a long
   * phrase off mid-sentence (the failure mode fixed upstream in homepod-radio
   * #360). The WAV header gives the exact length; an unreadable header falls
   * back to a generous cap.
   * @param {string} wav
   * @returns {number} watchdog in milliseconds
   */
  _playTimeoutMs(wav) {
    const seconds = readWavDurationSeconds(wav);
    const { timeoutMs } = computeTimeout(
      seconds,
      PLAY_TIMEOUT_PADDING_MS,
      UNKNOWN_PLAY_TIMEOUT_MS,
    );
    return timeoutMs;
  }
}

/**
 * Coerce say()/prime()'s second argument into an options object. A bare number
 * (or numeric string) is treated as a volume for backward compatibility.
 */
function normalizeOpts(volumeOrOpts) {
  if (volumeOrOpts == null) {
    return {};
  }
  if (typeof volumeOrOpts === "object") {
    return volumeOrOpts;
  }
  return { volume: volumeOrOpts };
}

function normalizeVoiceId(value) {
  if (!value || value === "default") {
    return null;
  }
  const separator = value.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  const provider = value.slice(0, separator);
  const voice = value.slice(separator + 1);
  if (!PROVIDERS.has(provider) || !voice) {
    return null;
  }
  return { provider, voice };
}

function formatVoiceId(value) {
  return value ? `${value.provider}:${value.voice}` : "default";
}

/**
 * Arguments for `python3 atvremote.py ...`: pyatv's own atvremote entry point
 * fails on Python 3.14 (it calls asyncio.get_event_loop() with no loop set).
 */
function atvremoteArgs(args) {
  return [ATVREMOTE_LAUNCHER, ...args];
}

function availableMb() {
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "ascii");
    const m = meminfo.match(/^MemAvailable:\s+(\d+)\s*kB/m);
    if (m) {
      return Math.floor(parseInt(m[1], 10) / 1024);
    }
  } catch (_e) {
    // Not Linux, or unreadable — treat as "unknown" and don't gate.
  }
  return null;
}

/**
 * Read just the WAV header region of `wav` and return the clip duration in
 * seconds, or null when it can't be parsed (the caller then uses a generous
 * fallback timeout). Reads a few KB rather than the whole file.
 * @param {string} wav
 * @returns {number|null}
 */
function readWavDurationSeconds(wav) {
  let fd;
  try {
    fd = fs.openSync(wav, "r");
    const buf = Buffer.alloc(WAV_HEADER_READ_BYTES);
    const bytes = fs.readSync(fd, buf, 0, WAV_HEADER_READ_BYTES, 0);
    return wavDurationSeconds(buf.subarray(0, bytes));
  } catch (_e) {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (_e) {
        // ignore close failures
      }
    }
  }
}

const _binCache = new Map();
function hasBin(name) {
  if (_binCache.has(name)) {
    return _binCache.get(name);
  }
  const dirs = (process.env.PATH || "").split(path.delimiter);
  const exts =
    process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  let found = false;
  for (const dir of dirs) {
    for (const ext of exts) {
      if (dir && fs.existsSync(path.join(dir, name + ext))) {
        found = true;
        break;
      }
    }
    if (found) break;
  }
  _binCache.set(name, found);
  return found;
}

/**
 * Spawn a command, resolve on exit code 0, reject otherwise. An optional
 * watchdog (`timeoutMs`, default 60 s) kills a run that overshoots and surfaces
 * a clear "timed out" error instead of a misleading "exited null".
 */
function spawnOk(command, args, label, timeoutMs) {
  const limitMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, limitMs);
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(killTimer);
      reject(new Error(`failed to start ${label}: ${err.message}`));
    });
    child.on("close", (codeNum) => {
      clearTimeout(killTimer);
      if (timedOut) {
        return reject(
          new Error(
            `${label} timed out after ${Math.round(limitMs / 1000)}s and was stopped`,
          ),
        );
      }
      if (codeNum !== 0) {
        return reject(
          new Error(
            `${label} exited ${codeNum}: ${stderr.trim().slice(0, 200)}`,
          ),
        );
      }
      resolve();
    });
  });
}

/** Spawn a command and resolve with its captured stdout. */
function spawnCapture(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.on("error", (err) => {
      clearTimeout(killTimer);
      reject(err);
    });
    child.on("close", () => {
      clearTimeout(killTimer);
      resolve(stdout);
    });
  });
}

/**
 * GET the homepod-radio play route. It answers HTTP 200 even when it refuses
 * (`{"error":true}`) or cannot find the file ("File does not exist"), so the
 * JSON body is checked as well as the status code.
 */
function httpGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        if (body.length < 4096) {
          body += d;
        }
      });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`play route returned HTTP ${res.statusCode}`));
          return;
        }
        const refusal = playRouteRefusal(body);
        if (refusal) {
          reject(new Error(`play route refused: ${refusal}`));
          return;
        }
        resolve();
      });
    });
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error("play route timeout")),
    );
    req.on("error", reject);
  });
}

function playRouteRefusal(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (_e) {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const message = typeof parsed.message === "string" ? parsed.message : "";
  if (parsed.error === true || /^File does not exist/i.test(message)) {
    return message.slice(0, 200) || "error";
  }
  return null;
}

function tcpEndpointReachable(endpoint, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(endpoint);
    } catch (_error) {
      resolve(false);
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      resolve(false);
      return;
    }

    const port = parsed.port || (parsed.protocol === "https:" ? 443 : 80);
    const socket = net.createConnection({ host: parsed.hostname, port });
    let settled = false;
    const finish = (reachable) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { Speaker };
