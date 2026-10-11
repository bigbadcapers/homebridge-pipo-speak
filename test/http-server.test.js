"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { SpeakHttpServer } = require("../lib/http-server");

// A fake speaker that records calls and never touches synthesis or audio.
function fakeSpeaker() {
  const calls = [];
  return {
    calls,
    say(text, opts) {
      calls.push({ text, opts });
      return Promise.resolve({
        code: 200,
        message: `ok: spoke ${text.length} chars`,
        provider: "kokoro",
        voice: "af_heart",
        cached: false,
        chime: opts && opts.chime ? opts.chime : null,
        played: !(opts && opts.dryRun),
      });
    },
    isVoiceId(value) {
      return value === "default" || /^(kokoro|azure|piper):.+/.test(value);
    },
    stats() {
      return { status: "ok", voice: "test", cacheSize: 0 };
    },
    async health() {
      return { status: "ok", voice: "kokoro:af_heart", backend: "kokoro" };
    },
    async voices() {
      return { default: "kokoro:af_heart", providers: {} };
    },
    sounds() {
      return ["chimes/ding.wav"];
    },
  };
}

const noopLog = { info() {}, warn() {}, error() {} };

function startServer(opts) {
  const speaker = fakeSpeaker();
  const server = new SpeakHttpServer({
    log: noopLog,
    speaker,
    port: 0, // ephemeral
    bind: "127.0.0.1",
    ...opts,
  });
  server.start();
  return new Promise((resolve, reject) => {
    const s = server.server;
    const done = () => resolve({ server, speaker, port: s.address().port });
    if (s.listening) {
      return done();
    }
    s.once("listening", done);
    s.once("error", reject);
  });
}

function req(port, pathname, { method = "GET", headers, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: { Connection: "close", ...headers },
        agent: false,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            type: res.headers["content-type"] || "",
            body: data.trim(),
          }),
        );
      },
    );
    r.setTimeout(8000, () => r.destroy(new Error("client request timeout")));
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

const textPost = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  body,
});

async function withServer(opts, fn) {
  const ctx = await startServer(opts);
  try {
    await fn(ctx);
  } finally {
    ctx.server.stop();
  }
}

test("GET /healthz is open and returns live health JSON", () =>
  withServer({ token: "sekret" }, async ({ port }) => {
    const res = await req(port, "/healthz");
    assert.equal(res.status, 200);
    const json = JSON.parse(res.body);
    assert.equal(json.status, "ok");
    assert.equal(json.backend, "kokoro");
  }));

test("GET / describes the endpoint; unknown routes are 404", () =>
  withServer({}, async ({ port }) => {
    const root = await req(port, "/");
    assert.equal(root.status, 200);
    assert.match(root.body, /POST \/speak/);
    assert.match(root.body, /chime=/);
    assert.equal((await req(port, "/nope")).status, 404);
  }));

test("/speak only accepts POST", () =>
  withServer({}, async ({ port, speaker }) => {
    const res = await req(port, "/speak?text=hello");
    assert.equal(res.status, 405);
    assert.equal(speaker.calls.length, 0);
  }));

test("POST /speak reads a plain-text body and keeps the text reply", () =>
  withServer({}, async ({ port, speaker }) => {
    const res = await req(port, "/speak", textPost("from the body"));
    assert.equal(res.status, 200);
    assert.equal(res.body, "ok: spoke 13 chars");
    assert.equal(speaker.calls[0].text, "from the body");
    assert.deepEqual(speaker.calls[0].opts, {});
  }));

test("query volume, chime, voice, and speed reach the speaker", () =>
  withServer({}, async ({ port, speaker }) => {
    const res = await req(
      port,
      "/speak?volume=40&chime=chimes%2Fding.wav&voice=kokoro%3Aam_michael&speed=0.9",
      textPost("Train arriving"),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(speaker.calls[0].opts, {
      volume: 40,
      chime: "chimes/ding.wav",
      voice: "kokoro:am_michael",
      speed: 0.9,
    });
  }));

test("form fields work, with sound= as an alias for chime", () =>
  withServer({}, async ({ port, speaker }) => {
    const res = await req(port, "/speak", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "text=Dinner+is+ready&volume=25&sound=chimes%2Fding.wav",
    });
    assert.equal(res.status, 200);
    assert.equal(speaker.calls[0].text, "Dinner is ready");
    assert.deepEqual(speaker.calls[0].opts, {
      volume: 25,
      chime: "chimes/ding.wav",
    });
  }));

test("JSON requests get JSON replies and support dryRun", () =>
  withServer({}, async ({ port, speaker }) => {
    const res = await req(port, "/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "Testing",
        chime: "chimes/ding.wav",
        dryRun: true,
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.type, /application\/json/);
    const json = JSON.parse(res.body);
    assert.equal(json.ok, true);
    assert.equal(json.provider, "kokoro");
    assert.equal(json.played, false);
    assert.deepEqual(speaker.calls[0].opts, {
      chime: "chimes/ding.wav",
      dryRun: true,
    });
  }));

test("Accept: application/json switches a text request to a JSON reply", () =>
  withServer({}, async ({ port }) => {
    const res = await req(
      port,
      "/speak",
      textPost("hi", { accept: "application/json" }),
    );
    assert.equal(JSON.parse(res.body).ok, true);
  }));

test("invalid volume, voice, speed, or JSON is a 400 before speaking", () =>
  withServer({}, async ({ port, speaker }) => {
    for (const query of ["volume=101", "voice=af_heart", "speed=3"]) {
      const res = await req(port, `/speak?${query}`, textPost("hello"));
      assert.equal(res.status, 400, query);
    }
    const bad = await req(port, "/speak", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    });
    assert.equal(bad.status, 400);
    assert.equal((await req(port, "/speak", { method: "POST" })).status, 400);
    assert.equal(speaker.calls.length, 0);
  }));

test("a token guards /speak, /voices, and /sounds but not /healthz", () =>
  withServer({ token: "sekret" }, async ({ port, speaker }) => {
    assert.equal((await req(port, "/speak", textPost("a"))).status, 401);
    assert.equal((await req(port, "/voices")).status, 401);
    assert.equal((await req(port, "/sounds")).status, 401);
    assert.equal(
      (await req(port, "/speak?token=sekret", textPost("a"))).status,
      401,
      "query-string tokens are not accepted",
    );
    assert.equal(
      (
        await req(
          port,
          "/speak",
          textPost("b", { authorization: "Bearer sekret" }),
        )
      ).status,
      200,
    );
    assert.equal(
      (await req(port, "/speak", textPost("c", { "x-auth-token": "sekret" })))
        .status,
      200,
    );
    const sounds = await req(port, "/sounds", {
      headers: { authorization: "Bearer sekret" },
    });
    assert.deepEqual(JSON.parse(sounds.body), { sounds: ["chimes/ding.wav"] });
    assert.equal(speaker.calls.length, 2);
  }));

test("GET /voices returns the speaker's voice catalog", () =>
  withServer({}, async ({ port }) => {
    const res = await req(port, "/voices");
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).default, "kokoro:af_heart");
  }));
