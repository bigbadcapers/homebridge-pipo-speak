"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Build a minimal 44-byte PCM WAV header declaring `dataBytes` of audio. */
function makeWavHeader(dataBytes, sampleRate, channels, bits) {
  const byteRate = (sampleRate * channels * bits) / 8;
  const blockAlign = (channels * bits) / 8;
  const buf = Buffer.alloc(44);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

// Point every Homebridge-owned directory at a throwaway tree.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "homepod-speak-test-"));
const DIRS = {};
for (const name of ["cache", "media", "piper", "voices", "tmp", "sounds"]) {
  DIRS[name] = path.join(TEST_ROOT, name);
  fs.mkdirSync(DIRS[name], { recursive: true });
}
process.on("exit", () => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));

const { Speaker } = require("../lib/speaker");

function makeSpeaker(opts = {}) {
  const logged = [];
  const log = {
    info: (m) => logged.push(["info", m]),
    warn: (m) => logged.push(["warn", m]),
    error: (m) => logged.push(["error", m]),
  };
  return {
    speaker: new Speaker({
      log,
      cacheDir: DIRS.cache,
      mediaPath: DIRS.media,
      piperDir: DIRS.piper,
      voicesDir: DIRS.voices,
      tmpDir: DIRS.tmp,
      soundsDir: DIRS.sounds,
      ...opts,
    }),
    logged,
  };
}

test("say() with empty/whitespace text returns 400 without synthesizing", async () => {
  const { speaker } = makeSpeaker();
  assert.deepEqual(await speaker.say(""), { code: 400, message: "empty text" });
  assert.deepEqual(await speaker.say("   \n\t "), {
    code: 400,
    message: "empty text",
  });
});

test("_clean trims, collapses whitespace, and enforces maxChars", () => {
  const { speaker } = makeSpeaker({ maxChars: 5 });
  assert.equal(speaker._clean("  hello world  "), "hello"); // truncated to 5
  assert.equal(speaker._clean("a\nb"), "a b");
});

test("stats() reports shape used by /healthz", () => {
  const { speaker } = makeSpeaker({ minAvailableMb: 90 });
  const s = speaker.stats();
  assert.equal(s.status, "ok");
  assert.equal(typeof s.voice, "string");
  assert.equal(s.minAvailableMb, 90);
  assert.equal(typeof s.cacheEnabled, "boolean");
  assert.equal(typeof s.cacheSize, "number");
});

test("_route applies per-call overrides over instance defaults", () => {
  const { speaker } = makeSpeaker({
    atvId: "DEFAULT",
    playback: "auto",
    mediaPath: "/var/www/tones",
  });
  const def = speaker._route({});
  assert.equal(def.atvId, "DEFAULT");
  assert.equal(def.playback, "auto");

  const over = speaker._route({
    atvId: "ROOM2",
    playback: "pyatv",
    mediaPath: "/tmp/x",
  });
  assert.equal(over.atvId, "ROOM2");
  assert.equal(over.playback, "pyatv");
  assert.equal(over.mediaPath, "/tmp/x");
});

test("constructor honors speed and cache toggles", () => {
  const { speaker: on } = makeSpeaker();
  assert.equal(on.speed, 1);
  assert.equal(on.cache.enabled, true);

  const { speaker: off } = makeSpeaker({ speed: 1.5, cacheEnabled: false });
  assert.equal(off.speed, 1.5);
  assert.equal(off.cache.enabled, false);
});

test("_render falls back to Piper with detailed logging when Azure fails", async () => {
  const { speaker, logged } = makeSpeaker({
    voice: "azure:en-US-Ava:DragonHDLatestNeural",
  });
  const calls = [];
  speaker.azure = {
    synthesize: async () => {
      calls.push("azure");
      throw new Error("service unavailable");
    },
  };
  speaker._gate = () => calls.push("gate");
  speaker._ensureVoice = async (voice) => calls.push(["ensure", voice]);
  speaker._synthesize = async (_text, voice) => {
    calls.push(["piper", voice]);
    return "/tmp/fallback.wav";
  };

  assert.equal(
    await speaker._render("hello", "default", 1),
    "/tmp/fallback.wav",
  );
  assert.deepEqual(calls, [
    "azure",
    "gate",
    ["ensure", "en_US-lessac-low"],
    ["piper", "en_US-lessac-low"],
  ]);
  assert.ok(
    logged.some(
      ([level, message]) =>
        level === "warn" &&
        message.includes(
          'azure voice "en-US-Ava:DragonHDLatestNeural" failed',
        ) &&
        message.includes('trying piper voice "en_US-lessac-low"'),
    ),
  );
});

test("explicit Piper voice is first even when Azure is configured", () => {
  const { speaker } = makeSpeaker({
    voice: "azure:en-US-Ava:DragonHDLatestNeural",
  });
  speaker.azureVoice = "en-US-Ava:DragonHDLatestNeural";
  speaker.azure = { synthesize: async () => "/tmp/azure.wav" };
  const renderers = speaker._renderers("piper:en_US-amy-medium");
  assert.deepEqual(
    renderers.map(({ provider, voice }) => ({ provider, voice })),
    [
      { provider: "piper", voice: "en_US-amy-medium" },
      { provider: "azure", voice: "en-US-Ava:DragonHDLatestNeural" },
      { provider: "piper", voice: "en_US-lessac-low" },
    ],
  );
});

test("explicit voice only reuses its exact cached provider and voice", async () => {
  const { speaker } = makeSpeaker({ voice: "piper:en_US-lessac-low" });
  const phrase = `exact local cache ${process.pid}`;
  const source = path.join(os.tmpdir(), `pipo-exact-cache-${process.pid}.wav`);
  fs.writeFileSync(source, makeWavHeader(16000, 24000, 1, 16));
  await speaker.cache.store(source, phrase, 1, {
    provider: "azure",
    voice: "en-US-Ava:DragonHDLatestNeural",
    quality: 100,
  });
  let synthesized;
  speaker._gate = () => {};
  speaker._ensureVoice = async () => {};
  speaker._synthesize = async (_text, voice) => {
    synthesized = voice;
    return source;
  };
  try {
    const prepared = await speaker._prepareWav(
      phrase,
      "piper:en_US-amy-medium",
      1,
    );
    assert.equal(synthesized, "en_US-amy-medium");
    assert.equal(prepared.fromCache, false);
  } finally {
    fs.rmSync(source, { force: true });
  }
});

test("stored Azure audio is used when the live endpoint is unavailable", async () => {
  const { speaker } = makeSpeaker({
    voice: "azure:en-US-Ava:DragonHDLatestNeural",
    azure: {
      enabled: true,
    },
  });
  const phrase = `offline cloud hit ${process.pid}`;
  const source = path.join(os.tmpdir(), `pipo-cloud-hit-${process.pid}.wav`);
  fs.writeFileSync(source, makeWavHeader(16000, 24000, 1, 16));
  try {
    assert.equal(speaker.azure, null);
    const artifact = {
      provider: "azure",
      voice: speaker.azureVoice,
      quality: 100,
    };
    await speaker.cache.store(source, phrase, 1, artifact);
    speaker._synthesize = async () => {
      throw new Error("Piper should not run for a stored Azure phrase");
    };

    const prepared = await speaker._prepareWav(phrase, "default", 1);
    assert.equal(prepared.fromCache, true);
    assert.equal(prepared.temp, false);
    assert.equal(
      prepared.path,
      speaker.cache.artifactPath(phrase, 1, artifact),
    );
  } finally {
    fs.rmSync(source, { force: true });
  }
});

test("default Azure voice does not reuse a cached Piper variant", async () => {
  const { speaker } = makeSpeaker();
  const phrase = `exact default ${process.pid}`;
  const low = path.join(os.tmpdir(), `pipo-low-${process.pid}.wav`);
  const high = path.join(os.tmpdir(), `pipo-high-${process.pid}.wav`);
  fs.writeFileSync(low, makeWavHeader(16000, 16000, 1, 16));
  fs.writeFileSync(high, makeWavHeader(24000, 24000, 1, 16));
  const lowArtifact = {
    provider: "piper",
    voice: speaker.voice,
    quality: 10,
  };
  await speaker.cache.store(low, phrase, 1, lowArtifact);

  let calls = 0;
  speaker.azureVoice = "en-US-Ava:DragonHDLatestNeural";
  speaker.defaultVoice = {
    provider: "azure",
    voice: speaker.azureVoice,
  };
  speaker.azure = {
    synthesize: async () => {
      calls += 1;
      return high;
    },
  };

  try {
    const first = await speaker._prepareWav(phrase, "default", 1);
    assert.equal(first.path, high);
    assert.equal(first.fromCache, false);
    assert.equal(calls, 1);
    const best = speaker.cache.getBest(phrase, 1);
    assert.equal(best.provider, "azure");
    assert.equal(best.quality, 100);
  } finally {
    fs.rmSync(low, { force: true });
    fs.rmSync(high, { force: true });
  }
});

test("a failed explicit Azure voice uses the exact cached Piper fallback", async () => {
  const { speaker, logged } = makeSpeaker();
  const phrase = `failed promotion ${process.pid}`;
  const low = path.join(os.tmpdir(), `pipo-failed-low-${process.pid}.wav`);
  fs.writeFileSync(low, makeWavHeader(16000, 16000, 1, 16));
  await speaker.cache.store(low, phrase, 1, {
    provider: "piper",
    voice: speaker.voice,
    quality: 10,
  });
  speaker.azureVoice = "en-US-Ava:DragonHDLatestNeural";
  speaker.azure = {
    synthesize: async () => {
      throw new Error("offline");
    },
  };

  try {
    const prepared = await speaker._prepareWav(
      phrase,
      `azure:${speaker.azureVoice}`,
      1,
    );
    assert.equal(prepared.fromCache, true);
    assert.equal(prepared.provider, "piper");
    assert.equal(speaker.cache.getBest(phrase, 1).quality, 10);
    assert.ok(
      logged.some(
        ([level, message]) =>
          level === "warn" &&
          message.includes(`azure voice "${speaker.azureVoice}" failed`) &&
          message.includes(`trying piper voice "${speaker.voice}"`),
      ),
    );
  } finally {
    fs.rmSync(low, { force: true });
  }
});

test("foreground Azure and Piper generation share cache.store", async () => {
  const { speaker } = makeSpeaker();
  const calls = [];
  speaker.cache.store = async (_path, text, lengthScale, artifact) => {
    calls.push({ text, lengthScale, provider: artifact.provider });
    return "/cache/stored.wav";
  };
  speaker.azureVoice = "en-US-Ava:DragonHDLatestNeural";
  speaker.azure = {
    synthesize: async () => "/tmp/azure.wav",
  };

  await speaker._render("cloud", `azure:${speaker.azureVoice}`, 1);
  speaker.azure = null;
  speaker._gate = () => {};
  speaker._ensureVoice = async () => {};
  speaker._synthesize = async () => "/tmp/piper.wav";
  await speaker._render("offline", speaker.voice, 0.8);

  assert.deepEqual(calls, [
    { text: "cloud", lengthScale: 1, provider: "azure" },
    { text: "offline", lengthScale: 0.8, provider: "piper" },
  ]);
});

test("_playTimeoutMs sizes the watchdog to the measured clip length", () => {
  const { speaker } = makeSpeaker();
  const wav = path.join(os.tmpdir(), `pipo-speak-pt-${process.pid}.wav`);
  fs.writeFileSync(wav, makeWavHeader(2 * 32000, 16000, 1, 16)); // 2 s clip
  try {
    // 2 s audio + 30 s AirPlay-handshake padding.
    assert.equal(speaker._playTimeoutMs(wav), 2000 + 30000);
  } finally {
    fs.rmSync(wav, { force: true });
  }
});

test("_playTimeoutMs falls back to a generous cap for an unreadable clip", () => {
  const { speaker } = makeSpeaker();
  const bad = path.join(os.tmpdir(), `pipo-speak-pt-bad-${process.pid}.bin`);
  fs.writeFileSync(bad, Buffer.from("not a wav"));
  try {
    assert.ok(speaker._playTimeoutMs(bad) >= 10 * 60 * 1000);
  } finally {
    fs.rmSync(bad, { force: true });
  }
  // A missing file must not throw — it also uses the generous fallback.
  const missing = path.join(
    os.tmpdir(),
    `pipo-speak-pt-missing-${process.pid}.wav`,
  );
  assert.ok(speaker._playTimeoutMs(missing) >= 10 * 60 * 1000);
});

test("playFile() returns 400 for no path and 404 for a missing file", async () => {
  const { speaker } = makeSpeaker();
  assert.deepEqual(await speaker.playFile(), {
    code: 400,
    message: "no file path",
  });
  const missing = path.join(os.tmpdir(), `pipo-sb-missing-${process.pid}.wav`);
  const res = await speaker.playFile(missing);
  assert.equal(res.code, 404);
});

test("playFile() routes an existing clip through _play with a kept extension", async () => {
  const { speaker } = makeSpeaker({ defaultVolume: 60 });
  const clip = path.join(os.tmpdir(), `pipo-sb-${process.pid}.mp3`);
  fs.writeFileSync(clip, makeWavHeader(16000, 16000, 1, 16));
  const calls = [];
  speaker._play = async (wav, volume, route) => {
    calls.push({ wav, volume, outName: route.outName });
  };
  try {
    const res = await speaker.playFile(clip);
    assert.equal(res.code, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].wav, clip);
    assert.equal(calls[0].volume, 60);
    assert.equal(calls[0].outName, "homepod-speak-soundboard.mp3");
  } finally {
    fs.rmSync(clip, { force: true });
  }
});

test("playFile() routes AIFF as normalized WAV and removes the temporary file", async () => {
  const { speaker } = makeSpeaker({ defaultVolume: 60 });
  const clip = path.join(os.tmpdir(), `pipo-sb-${process.pid}.aiff`);
  const normalized = path.join(
    os.tmpdir(),
    `pipo-sb-${process.pid}-normalized.wav`,
  );
  fs.writeFileSync(clip, Buffer.from("FORM"));
  fs.writeFileSync(normalized, makeWavHeader(16000, 44100, 2, 16));
  const calls = [];
  speaker._normalizeForPlayback = async () => ({
    path: normalized,
    temp: true,
  });
  speaker._play = async (wav, volume, route) => {
    calls.push({ wav, volume, outName: route.outName });
  };
  try {
    const res = await speaker.playFile(clip);
    assert.equal(res.code, 200);
    assert.deepEqual(calls, [
      { wav: normalized, volume: 60, outName: "homepod-speak-soundboard.wav" },
    ]);
    assert.equal(fs.existsSync(normalized), false);
  } finally {
    fs.rmSync(clip, { force: true });
    fs.rmSync(normalized, { force: true });
  }
});

// --- 1.1: Kokoro, fallbacks, pre-roll sounds, queue hold -------------------

function voiceList(renderers) {
  return renderers.map(({ provider, voice }) => `${provider}:${voice}`);
}

/** A speaker whose synthesis and playback are stubbed and recorded. */
function stubbedSpeaker(opts = {}) {
  const made = makeSpeaker(opts);
  const { speaker } = made;
  const calls = [];
  const speech = path.join(DIRS.tmp, `speech-${Math.random()}.wav`);
  fs.writeFileSync(speech, makeWavHeader(48000, 24000, 1, 16)); // 1 s
  speaker._prepareWav = async (_text, voice) => {
    calls.push(["prepare", voice]);
    return {
      path: speech,
      temp: false,
      fromCache: false,
      provider: "kokoro",
      voice: "af_heart",
    };
  };
  speaker._withChime = async (chime, speechPath) => {
    calls.push(["mix", path.basename(chime), path.basename(speechPath)]);
    return speechPath;
  };
  speaker._play = async (wav, volume) => {
    calls.push(["play", path.basename(wav), volume]);
    return { via: "test", async: false };
  };
  return { ...made, calls, speech };
}

test("Kokoro default falls back to Azure, then offline Piper", () => {
  const { speaker } = makeSpeaker({
    voice: "kokoro:af_heart",
    kokoro: { enabled: true },
    azure: { enabled: true },
  });
  assert.deepEqual(voiceList(speaker._renderers("default")), [
    "kokoro:af_heart",
    "azure:en-US-Ava:DragonHDLatestNeural",
    "piper:en_US-lessac-low",
  ]);
  assert.deepEqual(voiceList(speaker._renderers("piper:en_US-amy-low")), [
    "piper:en_US-amy-low",
    "kokoro:af_heart",
    "azure:en-US-Ava:DragonHDLatestNeural",
    "piper:en_US-lessac-low",
  ]);
  assert.deepEqual(speaker.stats().fallbacks, [
    "kokoro:af_heart",
    "azure:en-US-Ava:DragonHDLatestNeural",
    "piper:en_US-lessac-low",
  ]);
  assert.equal(speaker.stats().backend, "kokoro");
});

test("an explicit fallbackVoices list replaces the automatic order", () => {
  const { speaker } = makeSpeaker({
    voice: "kokoro:am_michael",
    kokoro: { enabled: true },
    azure: { enabled: true },
    fallbackVoices: ["piper:en_US-lessac-medium", "bogus", "kokoro:af_heart"],
  });
  assert.deepEqual(voiceList(speaker._renderers("default")), [
    "kokoro:am_michael",
    "piper:en_US-lessac-medium",
    "kokoro:af_heart",
  ]);
});

test("a failed Kokoro render uses the next voice and logs why", async () => {
  const { speaker, logged } = makeSpeaker({
    voice: "kokoro:af_heart",
    kokoro: { enabled: true },
    azure: { enabled: true },
  });
  speaker.kokoro.synthesize = async () => {
    throw new Error("kokoro service is not running");
  };
  speaker.azure = { synthesize: async () => "/tmp/azure.wav" };
  speaker.cache.store = async () => null;
  const generated = await speaker._generateFirstAvailable(
    "hello",
    1,
    speaker._renderers("default"),
  );
  assert.equal(generated.provider, "azure");
  assert.ok(
    logged.some(
      ([level, message]) =>
        level === "warn" &&
        message.includes('kokoro voice "af_heart" failed') &&
        message.includes("trying azure voice"),
    ),
  );
});

test("isVoiceId accepts default and provider-qualified voices only", () => {
  const { speaker } = makeSpeaker();
  assert.equal(speaker.isVoiceId("default"), true);
  assert.equal(speaker.isVoiceId("kokoro:af_heart"), true);
  assert.equal(speaker.isVoiceId("azure:en-US-Ava:DragonHDLatestNeural"), true);
  assert.equal(speaker.isVoiceId("piper:en_US-lessac-low"), true);
  assert.equal(speaker.isVoiceId("af_heart"), false);
  assert.equal(speaker.isVoiceId("espeak:en"), false);
});

test("a requested pre-roll sound is joined to the phrase and played once", async () => {
  fs.mkdirSync(path.join(DIRS.sounds, "chimes"), { recursive: true });
  fs.writeFileSync(
    path.join(DIRS.sounds, "chimes", "ding.wav"),
    makeWavHeader(4410, 44100, 1, 16),
  );
  const { speaker, calls, speech } = stubbedSpeaker();
  const result = await speaker.say("Train arriving", {
    chime: "chimes/ding.wav",
    volume: 30,
  });
  assert.equal(result.code, 200);
  assert.equal(result.chime, "ding.wav");
  assert.equal("holdMs" in result, false);
  assert.deepEqual(calls, [
    ["prepare", undefined],
    ["mix", "ding.wav", path.basename(speech)],
    ["play", path.basename(speech), 30],
  ]);
});

test("an invalid or missing pre-roll sound fails before synthesis", async () => {
  const { speaker, calls } = stubbedSpeaker();
  const bad = await speaker.say("hello", { chime: "../secret.wav" });
  assert.equal(bad.code, 400);
  const missing = await speaker.say("hello", { chime: "nope.wav" });
  assert.equal(missing.code, 404);
  assert.deepEqual(calls, []);
});

test("chime none skips the configured chime; dryRun renders without playing", async () => {
  const chimeFile = path.join(DIRS.sounds, "always.wav");
  fs.writeFileSync(chimeFile, makeWavHeader(4410, 44100, 1, 16));
  const { speaker, calls } = stubbedSpeaker({ chimeFile });
  await speaker.say("one", { chime: "none" });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["prepare", "play"],
  );
  calls.length = 0;
  const dry = await speaker.say("two", { dryRun: true });
  assert.equal(dry.code, 200);
  assert.equal(dry.played, false);
  assert.equal(dry.chime, "always.wav");
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["prepare"],
  );
});

test("the queue stays closed while homepod-radio is still playing", () => {
  const { speaker } = makeSpeaker({ cooldownSeconds: 1 });
  const wav = path.join(DIRS.tmp, "two-seconds.wav");
  fs.writeFileSync(wav, makeWavHeader(2 * 32000, 16000, 1, 16));
  assert.equal(speaker._holdAfter({ async: true }, wav), 2000 + 2500);
  assert.equal(speaker._holdAfter({ async: false }, wav), 1000);
  assert.equal(speaker._holdAfter({ async: true }, "/missing.mp3"), 1000);
});

test("_enqueue delays the next task by holdMs and strips it", async () => {
  const { speaker } = makeSpeaker();
  const first = await speaker._enqueue(async () => ({
    code: 200,
    message: "a",
    holdMs: 120,
  }));
  assert.deepEqual(first, { code: 200, message: "a" });
  const started = Date.now();
  await speaker._enqueue(async () => ({ code: 200, message: "b" }));
  assert.ok(Date.now() - started >= 100);
});

test("homepod-radio refusals in an HTTP 200 body are treated as failures", async () => {
  const http = require("node:http");
  const replies = [
    { error: false, message: "File does not exist: /var/www/tones/x.wav" },
    { error: true, message: "Unsupported request" },
    { error: false, message: "Started playing file: /var/www/tones/x.wav" },
  ];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(replies.shift()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const { speaker } = makeSpeaker({
    homepodRadioPlayBase: `http://127.0.0.1:${port}/play`,
  });
  const wav = path.join(DIRS.tmp, "radio.wav");
  fs.writeFileSync(wav, makeWavHeader(1600, 16000, 1, 16));
  try {
    await assert.rejects(
      speaker._playViaHomepodRadio(wav, 20, DIRS.media),
      /File does not exist/,
    );
    await assert.rejects(
      speaker._playViaHomepodRadio(wav, 20, DIRS.media),
      /Unsupported request/,
    );
    await speaker._playViaHomepodRadio(wav, 20, DIRS.media);
  } finally {
    server.close();
  }
});

function fakeHelper(state, detail = "RuntimeError: There is no current event loop") {
  const verdict = {
    ok: state === "ok",
    state,
    detail: state === "ok" ? "stream helper starts" : detail,
    checkedAt: new Date().toISOString(),
  };
  return { check: async () => verdict, last: () => verdict };
}

function stubRoutes(speaker) {
  const used = [];
  speaker._homepodRadioReachable = async () => true;
  speaker._playViaHomepodRadio = async () => used.push("homepod-radio");
  speaker._playViaPyatv = async () => used.push("pyatv");
  return used;
}

test("auto playback skips Radio when its stream helper cannot start", async () => {
  const { speaker, logged } = makeSpeaker({
    playback: "auto",
    atvId: "AA8809535FB6",
    radioHelper: fakeHelper("failed"),
  });
  const used = stubRoutes(speaker);
  const result = await speaker._play("/x.wav", 40);
  assert.deepEqual(used, ["pyatv"]);
  assert.equal(result.via, "pyatv");
  assert.equal(result.async, false);
  assert.ok(
    logged.some(
      ([level, m]) => level === "warn" && /stream helper cannot start/.test(m),
    ),
  );
});

test("auto playback keeps Radio when its helper is healthy or not local", async () => {
  for (const state of ["ok", "missing"]) {
    const { speaker } = makeSpeaker({
      playback: "auto",
      radioHelper: fakeHelper(state),
    });
    const used = stubRoutes(speaker);
    const result = await speaker._play("/x.wav", 40);
    assert.deepEqual(used, ["homepod-radio"], state);
    assert.equal(result.via, "homepod-radio");
  }
});

test("forced homepod-radio playback fails loudly when the helper is broken", async () => {
  const { speaker } = makeSpeaker({
    playback: "homepod-radio",
    radioHelper: fakeHelper("failed"),
  });
  const used = stubRoutes(speaker);
  await assert.rejects(speaker._play("/x.wav", 40), (err) => {
    assert.equal(err.httpCode, 500);
    assert.match(err.message, /nothing was played/);
    return true;
  });
  assert.deepEqual(used, []);
});

test("health() reports the Radio stream helper state", async () => {
  const { speaker } = makeSpeaker({
    playback: "auto",
    radioHelper: fakeHelper("failed"),
  });
  const status = await speaker.health();
  assert.equal(status.status, "ok");
  assert.equal(status.radio.playback, "auto");
  assert.equal(status.radio.streamHelper, "failed");
  assert.match(status.radio.detail, /event loop/);

  const { speaker: direct } = makeSpeaker({ playback: "pyatv" });
  assert.equal((await direct.health()).radio, undefined);
});
