"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const { PLUGIN_NAME, SLUG } = require("./identity");

/**
 * Kokoro-82M text-to-speech through a small HTTP service (see
 * extras/kokoro-server). The service keeps the model resident (ideally on an
 * NVIDIA GPU), so each phrase is one short JSON POST that returns a 24 kHz mono
 * WAV. Nothing runs inside the Homebridge process, so the Piper memory gate
 * does not apply here.
 *
 * API used:
 *   POST <url>/tts      {"text","voice","speed"} -> audio/wav
 *   GET  <url>/healthz  engine state JSON
 *   GET  <url>/voices   ["af_heart", ...]
 */

const DEFAULT_URL = "http://127.0.0.1:8093";
const DEFAULT_VOICE = "af_heart";
const DEFAULT_TIMEOUT_MS = 30000;
const PROBE_TIMEOUT_MS = 1500;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;

/** Convert the plugin's lengthScale (1/speed) to Kokoro's speed in [0.5, 2]. */
function kokoroSpeed(lengthScale) {
  const ls = Number(lengthScale);
  if (!Number.isFinite(ls) || ls <= 0) {
    return 1;
  }
  const speed = Math.min(2, Math.max(0.5, 1 / ls));
  return Math.round(speed * 1000) / 1000;
}

function parseServiceUrl(value) {
  let parsed;
  try {
    parsed = new URL(value || DEFAULT_URL);
  } catch (_e) {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return parsed;
}

class KokoroTts {
  /**
   * @param {object} opts
   * @param {object} [opts.log]
   * @param {string} [opts.url] service base URL (default http://127.0.0.1:8093)
   * @param {string} [opts.voice] default Kokoro voice
   * @param {string} opts.tmpDir Homebridge-owned temporary directory
   * @param {number} [opts.timeoutMs] per-request timeout
   */
  constructor(opts = {}) {
    this.log = opts.log || console;
    this.base = parseServiceUrl(opts.url);
    this.url = this.base ? this.base.href.replace(/\/$/, "") : null;
    this.voice = (opts.voice || DEFAULT_VOICE).trim();
    this.tmpDir = opts.tmpDir || os.tmpdir();
    this.timeoutMs =
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    this.lastError = null;
    this.lastOkAt = null;
  }

  configured() {
    return this.base !== null;
  }

  /**
   * Render one phrase to a temp WAV and resolve its path. The caller owns the
   * file (caches then deletes it), matching the Azure and Piper contracts.
   * @param {string} text
   * @param {string} [voice]
   * @param {number} [lengthScale]
   * @returns {Promise<string>}
   */
  async synthesize(text, voice, lengthScale) {
    if (!this.base) {
      throw new Error("Kokoro service URL is invalid");
    }
    const payload = Buffer.from(
      JSON.stringify({
        text,
        voice: voice || this.voice,
        speed: kokoroSpeed(lengthScale),
      }),
      "utf8",
    );
    try {
      const res = await this._request("POST", "/tts", payload, {
        timeoutMs: this.timeoutMs,
        maxBytes: MAX_AUDIO_BYTES,
      });
      if (res.status !== 200) {
        throw new Error(`kokoro HTTP ${res.status}: ${serviceError(res.body)}`);
      }
      const body = res.body;
      if (
        body.length < 44 ||
        body.toString("ascii", 0, 4) !== "RIFF" ||
        body.toString("ascii", 8, 12) !== "WAVE"
      ) {
        throw new Error("kokoro returned a response that is not a WAV file");
      }
      const wav = path.join(
        this.tmpDir,
        `${SLUG}-kokoro-${process.pid}-${Date.now()}.wav`,
      );
      await fs.promises.writeFile(wav, body);
      this.lastError = null;
      this.lastOkAt = new Date().toISOString();
      return wav;
    } catch (err) {
      this.lastError = err.message;
      throw err;
    }
  }

  /** Engine health JSON, or null when unreachable. Never rejects. */
  async health() {
    return this._getJson("/healthz");
  }

  /** Voice names reported by the service, or null when unreachable. */
  async voices() {
    const list = await this._getJson("/voices");
    return Array.isArray(list) ? list.filter((v) => typeof v === "string") : null;
  }

  async _getJson(pathname) {
    if (!this.base) {
      return null;
    }
    try {
      const res = await this._request("GET", pathname, null, {
        timeoutMs: PROBE_TIMEOUT_MS,
        maxBytes: MAX_JSON_BYTES,
      });
      if (res.status !== 200) {
        return null;
      }
      return JSON.parse(res.body.toString("utf8"));
    } catch (_e) {
      return null;
    }
  }

  _request(method, pathname, payload, { timeoutMs, maxBytes }) {
    const target = new URL(pathname.replace(/^\//, ""), `${this.url}/`);
    const client = target.protocol === "https:" ? https : http;
    const headers = { "User-Agent": PLUGIN_NAME, Accept: "*/*" };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    return new Promise((resolve, reject) => {
      const req = client.request(target, { method, headers }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new Error("kokoro response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks) }),
        );
        res.on("error", reject);
      });
      req.setTimeout(timeoutMs, () =>
        req.destroy(
          new Error(`kokoro request timed out after ${Math.round(timeoutMs / 1000)}s`),
        ),
      );
      req.on("error", (err) =>
        reject(
          err.code === "ECONNREFUSED"
            ? new Error(`kokoro service is not running at ${this.url}`)
            : err,
        ),
      );
      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }
}

/** Short, printable error text from a service error body. */
function serviceError(body) {
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === "string") {
      return parsed.error.slice(0, 200);
    }
  } catch (_e) {
    // not JSON
  }
  return text.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200);
}

module.exports = {
  KokoroTts,
  kokoroSpeed,
  DEFAULT_KOKORO_URL: DEFAULT_URL,
  DEFAULT_KOKORO_VOICE: DEFAULT_VOICE,
};
