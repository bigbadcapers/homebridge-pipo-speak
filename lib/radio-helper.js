"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

// homebridge-homepod-radio's /play route answers "Started playing file" as soon
// as it spawns its stream.py helper, before that helper has connected to the
// HomePod. If the helper cannot even start (a Python or pyatv upgrade breaking
// it, as on 2026-10-24 when Python 3.14 rejected asyncio.get_event_loop()), every
// hand-off "succeeds" while nothing plays. This check runs `stream.py --help`
// with the same interpreter Radio uses: a healthy helper reaches argparse and
// prints its usage; a broken one dies first with a traceback.
const DEFAULT_STREAM_HELPER = path.join(
  __dirname,
  "..",
  "..",
  "@homebridge-plugins",
  "homebridge-homepod-radio",
  "dist",
  "stream.py",
);
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_OUTPUT = 16384;

class RadioHelperCheck {
  /**
   * @param {object} [opts]
   * @param {string} [opts.streamHelper] path to Radio's stream.py
   * @param {string} [opts.python] interpreter Radio spawns (resolved on PATH)
   * @param {number} [opts.ttlMs] how long a result stays fresh
   * @param {number} [opts.timeoutMs] watchdog for one probe
   * @param {Function} [opts.run] test seam: (python, args, timeoutMs) => {code, output}
   */
  constructor(opts = {}) {
    this.streamHelper = opts.streamHelper || DEFAULT_STREAM_HELPER;
    this.python = opts.python || "python3";
    this.ttlMs = opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_TTL_MS;
    this.timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.run = opts.run || runCapture;
    this.result = null;
    this.key = null;
    this.inflight = null;
  }

  /**
   * Current verdict: `{ ok, state, detail, checkedAt }` where state is
   * "ok" | "failed" | "missing". A fresh cached result returns at once; a stale
   * one is returned while a background re-check runs; a changed or new helper
   * file is probed before answering.
   */
  async check() {
    const key = this._fileKey();
    if (key === null) {
      this.key = null;
      this.result = {
        ok: false,
        state: "missing",
        detail: `stream helper not found at ${this.streamHelper}`,
        checkedAt: new Date().toISOString(),
      };
      return this.result;
    }
    if (this.result && this.key === key) {
      const age = Date.now() - Date.parse(this.result.checkedAt);
      if (!(age >= 0 && age < this.ttlMs)) {
        this._probe(key).catch(() => {});
      }
      return this.result;
    }
    return this._probe(key);
  }

  /** Last verdict without probing (null before the first check). */
  last() {
    return this.result;
  }

  _fileKey() {
    try {
      const st = fs.statSync(this.streamHelper);
      return st.isFile() ? `${st.size}:${st.mtimeMs}` : null;
    } catch (_e) {
      return null;
    }
  }

  _probe(key) {
    if (this.inflight) {
      return this.inflight;
    }
    this.inflight = (async () => {
      let verdict;
      try {
        const { code, output } = await this.run(
          this.python,
          [this.streamHelper, "--help"],
          this.timeoutMs,
        );
        verdict = judge(code, output);
      } catch (err) {
        verdict = { ok: false, detail: `could not run ${this.python}: ${err.message}` };
      }
      this.key = key;
      this.result = {
        ok: verdict.ok,
        state: verdict.ok ? "ok" : "failed",
        detail: verdict.detail,
        checkedAt: new Date().toISOString(),
      };
      return this.result;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}

function judge(code, output) {
  const text = String(output || "");
  if (/Traceback \(most recent call last\)/.test(text)) {
    return { ok: false, detail: lastLine(text) || "traceback" };
  }
  if (/usage:/i.test(text)) {
    return { ok: true, detail: "stream helper starts" };
  }
  return {
    ok: false,
    detail: `no usage output (exit ${code})${lastLine(text) ? `: ${lastLine(text)}` : ""}`,
  };
}

function lastLine(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 200) : "";
}

function runCapture(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const take = (d) => {
      if (output.length < MAX_OUTPUT) {
        output += d.toString();
      }
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code === null ? signal : code, output });
    });
  });
}

module.exports = { RadioHelperCheck, DEFAULT_STREAM_HELPER, judge };
