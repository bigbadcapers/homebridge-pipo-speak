"use strict";

const http = require("http");
const { URL } = require("url");

const { cleanVolume, safeTokenEqual } = require("./util");
const { SLUG } = require("./identity");

const MAX_SOUNDS_LISTED = 500;
const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

const USAGE = [
  "HomePod Speak LAN endpoint",
  "",
  "POST /speak    body: text/plain, form (text=...), or JSON {\"text\": ...}",
  "  optional (query, form, or JSON): volume=0-100,",
  "  voice=default|kokoro:af_heart|azure:<voice>|piper:<voice>, speed=0.5-2,",
  "  chime=<sound under the sounds folder, or none>, dryRun=1 (render only, no audio)",
  "  send Accept: application/json (or format=json) for a JSON result",
  "GET  /healthz  status JSON (never needs a token)",
  "GET  /voices   voices that can be requested",
  "GET  /sounds   sound names accepted by chime",
].join("\n");

/**
 * Optional LAN "speak anything" HTTP endpoint. Off by default. By design there
 * is no auth unless a token is configured — intended for a trusted LAN.
 *
 * When a token is set, /speak, /voices, and /sounds must present it via
 * Authorization: Bearer <token> or X-Auth-Token. /healthz stays open so uptime
 * probes work without embedding the secret.
 *
 * All requests funnel through the same serialized, memory-gated Speaker, so the
 * HTTP path can never run a second synthesis concurrently with a button press.
 */
class SpeakHttpServer {
  constructor({ log, speaker, port, bind, maxChars, token }) {
    this.log = log;
    this.speaker = speaker;
    this.port = port != null ? port : 8095;
    this.bind = bind || "0.0.0.0";
    this.maxBody = 65536;
    this.maxChars = maxChars || 600;
    this.token = token || null;
    this.server = null;
  }

  start() {
    this.server = http.createServer((req, res) => this._handle(req, res));
    this.server.on("error", (err) => {
      this.log.error(`${SLUG} HTTP server error: ${err.message}`);
    });
    this.server.listen(this.port, this.bind, () => {
      const auth = this.token ? "token required" : "no auth";
      this.log.info(
        `${SLUG}: LAN HTTP endpoint listening on ${this.bind}:${this.port} (POST /speak, ${auth})`,
      );
    });
  }

  stop() {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  _reply(res, code, msg, headers = {}) {
    const body = Buffer.from(msg + "\n", "utf8");
    res.writeHead(code, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
      ...headers,
    });
    res.end(body);
  }

  _replyJson(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj) + "\n", "utf8");
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  /** Extract a presented token from Authorization or X-Auth-Token. */
  _presentedToken(req) {
    const auth = req.headers["authorization"];
    if (auth && /^Bearer\s+/i.test(auth)) {
      return auth.replace(/^Bearer\s+/i, "").trim();
    }
    const x = req.headers["x-auth-token"];
    if (x) {
      return String(x).trim();
    }
    return "";
  }

  _authorized(req) {
    return (
      !this.token || safeTokenEqual(this._presentedToken(req), this.token)
    );
  }

  async _handle(req, res) {
    let parsed;
    try {
      parsed = new URL(req.url, "http://localhost");
    } catch (_e) {
      return this._reply(res, 400, "bad request");
    }
    const route = parsed.pathname.replace(/\/+$/, "") || "/";

    try {
      switch (route) {
        case "/":
          return this._get(req, res, () => this._reply(res, 200, USAGE));
        case "/healthz":
          return await this._get(req, res, async () =>
            this._replyJson(
              res,
              200,
              typeof this.speaker.health === "function"
                ? await this.speaker.health()
                : this.speaker.stats(),
            ),
          );
        case "/voices":
          return await this._get(req, res, async () => {
            if (!this._authorized(req)) {
              return this._reply(res, 401, "unauthorized");
            }
            return this._replyJson(res, 200, await this.speaker.voices());
          });
        case "/sounds":
          return this._get(req, res, () => {
            if (!this._authorized(req)) {
              return this._reply(res, 401, "unauthorized");
            }
            try {
              return this._replyJson(res, 200, {
                sounds: this.speaker.sounds(MAX_SOUNDS_LISTED),
              });
            } catch (err) {
              return this._reply(res, err.httpCode || 500, err.message);
            }
          });
        case "/speak":
          if (req.method !== "POST") {
            return this._reply(res, 405, "method not allowed; use POST", {
              Allow: "POST",
            });
          }
          return await this._speak(req, res, parsed);
        default:
          return this._reply(res, 404, "not found; use POST /speak");
      }
    } catch (err) {
      this.log.error(`${SLUG} HTTP: ${err.message}`);
      return this._reply(res, 500, "internal error");
    }
  }

  _get(req, res, handler) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return this._reply(res, 405, "method not allowed", { Allow: "GET" });
    }
    return handler();
  }

  async _speak(req, res, parsed) {
    if (!this._authorized(req)) {
      return this._reply(res, 401, "unauthorized");
    }
    const body = await this._readBody(req);
    if (body === null) {
      return this._reply(res, 400, "missing or oversized body");
    }

    const ctype = (req.headers["content-type"] || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const fields = {};
    let text = body;
    if (ctype === "application/json") {
      let json;
      try {
        json = JSON.parse(body);
      } catch (_e) {
        return this._reply(res, 400, "invalid JSON body");
      }
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        return this._reply(res, 400, "JSON body must be an object");
      }
      text = json.text != null ? json.text : json.message;
      Object.assign(fields, json);
    } else if (
      ctype === "application/x-www-form-urlencoded" &&
      body.includes("=")
    ) {
      const form = new URLSearchParams(body);
      const field = form.get("text") || form.get("message");
      if (field !== null && field !== undefined) {
        text = field;
        for (const [key, value] of form) {
          fields[key] = value;
        }
      }
    }
    if (typeof text !== "string") {
      return this._reply(res, 400, "text must be a string");
    }

    // Query parameters take precedence over body fields.
    const pick = (name) => {
      const q = parsed.searchParams.get(name);
      return q !== null ? q : fields[name];
    };
    const wantsJson =
      ctype === "application/json" ||
      String(pick("format") || "").toLowerCase() === "json" ||
      /application\/json/i.test(req.headers["accept"] || "");

    const opts = {};
    const rawVolume = pick("volume");
    if (rawVolume != null && rawVolume !== "") {
      opts.volume = cleanVolume(rawVolume);
      if (opts.volume === undefined) {
        return this._reply(res, 400, "volume must be an integer 0-100");
      }
    }
    const rawVoice = pick("voice");
    if (rawVoice != null && rawVoice !== "") {
      if (
        typeof rawVoice !== "string" ||
        (typeof this.speaker.isVoiceId === "function" &&
          !this.speaker.isVoiceId(rawVoice))
      ) {
        return this._reply(
          res,
          400,
          "voice must be default or provider:voice (kokoro, azure, piper)",
        );
      }
      opts.voice = rawVoice;
    }
    const rawSpeed = pick("speed");
    if (rawSpeed != null && rawSpeed !== "") {
      const speed = Number(rawSpeed);
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) {
        return this._reply(res, 400, "speed must be a number 0.5-2");
      }
      opts.speed = speed;
    }
    const rawChime = pick("chime") != null ? pick("chime") : pick("sound");
    if (rawChime != null && rawChime !== "") {
      if (typeof rawChime !== "string") {
        return this._reply(res, 400, "chime must be a sound name");
      }
      opts.chime = rawChime;
    }
    const rawDry = pick("dryRun");
    if (rawDry != null && TRUE_VALUES.has(String(rawDry).toLowerCase())) {
      opts.dryRun = true;
    }

    const result = await this.speaker.say(text, opts);
    if (wantsJson) {
      return this._replyJson(res, result.code, {
        ok: result.code === 200,
        ...result,
      });
    }
    return this._reply(res, result.code, result.message);
  }

  _readBody(req) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      let aborted = false;
      req.on("data", (chunk) => {
        if (aborted) return;
        size += chunk.length;
        if (size > this.maxBody) {
          aborted = true;
          resolve(null);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (aborted) return;
        if (size === 0) {
          return resolve(null);
        }
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", () => resolve(null));
    });
  }
}

module.exports = { SpeakHttpServer };
