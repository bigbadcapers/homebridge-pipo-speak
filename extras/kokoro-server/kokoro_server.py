"""Kokoro-82M speech service for HomePod Speak.

A small, dependency-light HTTP wrapper that keeps the Kokoro-82M ONNX model
resident (ideally on an NVIDIA GPU) so each announcement renders in a fraction
of a second. HomePod Speak calls it with `"voice": "kokoro:<name>"`.

GET  /healthz   engine state JSON
GET  /voices    available voice names
POST /tts       JSON {"text", "voice"?, "speed"?, "lang"?} -> 24 kHz mono 16-bit WAV

The service has no authentication. Keep the default loopback bind unless the
port is protected by other means.
"""
import argparse
import io
import json
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import onnxruntime as rt
from kokoro_onnx import Kokoro

LANG = {"a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi", "i": "it", "p": "pt-br"}
ALLOWED_LANGS = set(LANG.values())
MAX_CHARS = 1000
MAX_BODY = 16 * 1024

ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
ap.add_argument("--models", default=str(Path(__file__).resolve().parent / "models"),
                help="directory holding kokoro-v1.0.onnx and voices-v1.0.bin")
ap.add_argument("--host", default="127.0.0.1")
ap.add_argument("--port", type=int, default=8093)
ap.add_argument("--device", choices=["cuda", "cpu"], default="cuda")
ap.add_argument("--threads", type=int, default=2, help="CPU threads per inference")
ap.add_argument("--warmup-voice", default="af_heart")
args = ap.parse_args()

model = str(Path(args.models) / "kokoro-v1.0.onnx")
voices_path = str(Path(args.models) / "voices-v1.0.bin")


def build_session():
    so = rt.SessionOptions()
    so.intra_op_num_threads = args.threads
    so.inter_op_num_threads = 1
    so.log_severity_level = 3
    if args.device == "cuda":
        rt.preload_dlls()
        # DEFAULT was fastest on a Quadro T500 (8.6x realtime vs 7.0x for HEURISTIC/EXHAUSTIVE).
        providers = [("CUDAExecutionProvider", {"device_id": 0, "cudnn_conv_algo_search": "DEFAULT",
                                                "arena_extend_strategy": "kSameAsRequested"}),
                     "CPUExecutionProvider"]
    else:
        providers = ["CPUExecutionProvider"]
    return rt.InferenceSession(model, so, providers=providers)


t0 = time.monotonic()
session = build_session()
engine = Kokoro.from_session(session, voices_path)
VOICES = sorted(np.load(voices_path).files)
lock = threading.Lock()
for warm in ("Ready.", "The speech engine is warming up for the house.",
             "This longer warm-up sentence primes the engine for typical announcement lengths, "
             "so the first real request is quick."):
    engine.create(warm, args.warmup_voice, speed=1.0, lang=LANG.get(args.warmup_voice[:1], "en-us"))
STATE = {"ok": True, "device": args.device, "providers": session.get_providers(), "voices": len(VOICES),
         "model": Path(model).name, "ready_s": round(time.monotonic() - t0, 2), "requests": 0, "errors": 0}
print(f"kokoro ready in {STATE['ready_s']} s on {STATE['providers'][0]}", file=sys.stderr, flush=True)
if args.device == "cuda" and STATE["providers"][0] != "CUDAExecutionProvider":
    print("warning: CUDA was requested but is unavailable; running on CPU", file=sys.stderr, flush=True)


def wav_bytes(samples, sr):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((np.clip(np.asarray(samples, np.float32), -1, 1) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    server_version = "homepod-speak-kokoro/1"

    def log_message(self, fmt, *a):
        print(f"{self.address_string()} {fmt % a}", file=sys.stderr, flush=True)

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/healthz":
            return self._json(200, STATE)
        if self.path == "/voices":
            return self._json(200, VOICES)
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/tts":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self._json(400, {"error": "bad length"})
        if not 0 < length <= MAX_BODY:
            return self._json(413, {"error": "body too large or empty"})
        try:
            req = json.loads(self.rfile.read(length))
            text = str(req["text"]).strip()
            voice = str(req.get("voice", "af_heart"))
            speed = float(req.get("speed", 1.0))
            lang = str(req.get("lang") or LANG.get(voice[:1], "en-us"))
        except (ValueError, KeyError, TypeError, AttributeError):
            return self._json(400, {"error": "expected JSON with text, optional voice/speed/lang"})
        if not text or len(text) > MAX_CHARS:
            return self._json(400, {"error": f"text must be 1-{MAX_CHARS} characters"})
        if voice not in VOICES:
            return self._json(400, {"error": "unknown voice"})
        if not 0.5 <= speed <= 2.0 or lang not in ALLOWED_LANGS:
            return self._json(400, {"error": "speed must be 0.5-2.0 and lang supported"})
        try:
            with lock:
                t1 = time.monotonic()
                samples, sr = engine.create(text, voice, speed=speed, lang=lang)
                synth = time.monotonic() - t1
                STATE["requests"] += 1
        except Exception as ex:  # keep serving; report a short reason
            STATE["errors"] += 1
            print(f"synthesis failed: {type(ex).__name__}: {ex}", file=sys.stderr, flush=True)
            return self._json(500, {"error": f"synthesis failed ({type(ex).__name__})"})
        body = wav_bytes(samples, sr)
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Synth-Seconds", f"{synth:.3f}")
        self.send_header("X-Audio-Seconds", f"{len(samples) / sr:.3f}")
        self.end_headers()
        self.wfile.write(body)


ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()
