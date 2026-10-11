"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");

const { KokoroTts, kokoroSpeed } = require("../lib/kokoro-tts");

const WAV = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WAVE"),
  Buffer.alloc(32),
]);

/** Start a stub Kokoro service; `handler` gets (req, body, res). */
async function stub(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      handler(req, body, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("kokoroSpeed inverts lengthScale and clamps to 0.5-2", () => {
  assert.equal(kokoroSpeed(1), 1);
  assert.equal(kokoroSpeed(0.8), 1.25);
  assert.equal(kokoroSpeed(4), 0.5);
  assert.equal(kokoroSpeed(0.1), 2);
  assert.equal(kokoroSpeed("bad"), 1);
});

test("synthesize posts JSON and writes the returned WAV", async () => {
  const svc = await stub((_req, _body, res) => {
    res.writeHead(200, { "Content-Type": "audio/wav" });
    res.end(WAV);
  });
  const tts = new KokoroTts({ url: svc.url, tmpDir: os.tmpdir() });
  try {
    const wav = await tts.synthesize("Hello there", "am_michael", 0.8);
    assert.deepEqual(fs.readFileSync(wav), WAV);
    fs.rmSync(wav, { force: true });
    assert.equal(svc.requests[0].url, "/tts");
    assert.deepEqual(JSON.parse(svc.requests[0].body), {
      text: "Hello there",
      voice: "am_michael",
      speed: 1.25,
    });
    assert.equal(tts.lastError, null);
  } finally {
    await svc.close();
  }
});

test("service errors and non-WAV bodies reject with a short message", async () => {
  const replies = [
    [400, "application/json", JSON.stringify({ error: "unknown voice" })],
    [200, "text/html", "<html>proxy page</html>"],
  ];
  const svc = await stub((_req, _body, res) => {
    const [code, type, body] = replies.shift();
    res.writeHead(code, { "Content-Type": type });
    res.end(body);
  });
  const tts = new KokoroTts({ url: svc.url, tmpDir: os.tmpdir() });
  try {
    await assert.rejects(tts.synthesize("x", "zz_none", 1), /HTTP 400: unknown voice/);
    await assert.rejects(tts.synthesize("x"), /not a WAV/);
    assert.match(tts.lastError, /not a WAV/);
  } finally {
    await svc.close();
  }
});

test("a stopped service yields a clear error and null probes", async () => {
  const svc = await stub(() => {});
  const url = svc.url;
  await svc.close();
  const tts = new KokoroTts({ url, tmpDir: os.tmpdir() });
  await assert.rejects(tts.synthesize("x"), /not running/);
  assert.equal(await tts.health(), null);
  assert.equal(await tts.voices(), null);
});

test("health and voices read the service JSON", async () => {
  const svc = await stub((req, _body, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      req.url === "/healthz"
        ? JSON.stringify({ ok: true, device: "cuda" })
        : JSON.stringify(["af_heart", "am_michael", 7]),
    );
  });
  const tts = new KokoroTts({ url: `${svc.url}/`, tmpDir: os.tmpdir() });
  try {
    assert.deepEqual(await tts.health(), { ok: true, device: "cuda" });
    assert.deepEqual(await tts.voices(), ["af_heart", "am_michael"]);
  } finally {
    await svc.close();
  }
});

test("only http and https service URLs are accepted", () => {
  assert.equal(new KokoroTts({ url: "file:///etc/passwd" }).configured(), false);
  assert.equal(new KokoroTts({ url: "not a url" }).configured(), false);
  assert.equal(new KokoroTts({}).url, "http://127.0.0.1:8093");
});
