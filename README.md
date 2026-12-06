# HomePod Speak

[![CI](https://github.com/bigbadcapers/homebridge-homepod-speak/actions/workflows/ci.yml/badge.svg)](https://github.com/bigbadcapers/homebridge-homepod-speak/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/homebridge-homepod-speak.svg)](https://www.npmjs.com/package/homebridge-homepod-speak)
[![Node.js](https://img.shields.io/badge/Node.js-22%20%7C%2024-339933)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Text-to-speech announcements and soundboards for HomePod.

HomePod Speak creates momentary phrase switches in Apple Home, accepts optional
speech requests from a small LAN API, and publishes audio folders as HomeKit
Television soundboards. It renders speech with a local Kokoro-82M engine, Azure
AI Speech, or a checksum-verified offline Piper voice, and falls back between
them automatically.

**Recommended setup:** run the bundled [Kokoro-82M service](#recommended-kokoro-82m-local-voice)
on the Homebridge host (an entry-level NVIDIA GPU is ideal) and use
`kokoro:af_heart` as the default voice, with Azure and Piper as fallbacks. It is
expressive, private, free to run, and renders a typical announcement in well
under a second.

## Features

- Phrase switches with per-button voice, speed, volume, pre-roll sound, and
  HomePod routing.
- Kokoro-82M local voices (recommended), Azure AI Speech voices, and offline
  Piper voices, with an ordered, logged fallback chain.
- Optional pre-roll sound before a phrase (like a station chime before an
  announcement), joined into one clip so both play in a single AirPlay session.
- Persistent, quality-aware WAV caching and optional startup pre-rendering.
- A memory gate, serialized synthesis, and a playback-aware queue, so one
  announcement never cuts off another.
- Optional `POST /speak` LAN endpoint (text, form, or JSON) with `/healthz`,
  `/voices`, and `/sounds` discovery routes.
- One or more external HomeKit Television soundboards for existing audio files.
- HomePod Radio playback with direct pyatv fallback, and an optional warm pyatv
  connection for lower latency.
- Zero npm runtime dependencies and no install-time downloads or system changes.

## Requirements

- Homebridge `1.8.0` or later, or a Homebridge `2.0` beta.
- Node.js `22` or `24`.
- A HomePod reachable through one of these playback paths:
  - [homebridge-homepod-radio](https://www.npmjs.com/package/homebridge-homepod-radio),
    recommended for lower-latency playback; or
  - [pyatv](https://pyatv.dev/) with `atvremote` on `PATH` and the HomePod device
    ID in `atvId`.
- `tar` on `PATH` when HomePod Speak prepares its managed Piper engine.
- `ffmpeg` on `PATH` to join a pre-roll sound to a phrase (without it the two
  play back to back) and when a soundboard contains AIFF files.
- Optional, recommended: the Kokoro-82M service from `extras/kokoro-server`
  (Linux, Python 3.10-3.13; an NVIDIA GPU with about 1 GiB free VRAM, or a
  CPU-only install).

Automatic Piper preparation supports Linux on `x64`, `arm64`, and `arm`, plus
macOS on `x64` and `arm64`. On another platform, configure a compatible local
binary with `HOMEPOD_SPEAK_PIPER_BIN`. Azure speech can continue without an
offline engine when runtime preparation is unavailable.

## Installation

Install **HomePod Speak** from the Homebridge UI, or install it globally:

```bash
npm install -g homebridge-homepod-speak
```

Installation performs no downloads. After Homebridge starts, the plugin
asynchronously prepares its pinned Piper engine and selected local voice under
Homebridge storage. Every downloaded asset is HTTPS-only and SHA-256 verified
before it replaces a managed file. A preparation failure is logged without
crashing Homebridge.

## Quick Start

Add a platform in the Homebridge UI or use this minimal configuration:

```json
{
  "platform": "HomePodSpeak",
  "name": "HomePod Speak",
  "playback": "auto",
  "defaultVolume": 75,
  "buttons": [
    {
      "name": "Dinner",
      "phrase": "Dinner is ready."
    },
    {
      "name": "Leaving",
      "phrase": "Leaving in five minutes.",
      "volumeOverride": true,
      "volume": 60
    }
  ]
}
```

Each valid button appears as a switch. Turning it on queues the phrase and the
switch returns to off automatically.

## Recommended: Kokoro-82M Local Voice

[Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) is a small open-weight
speech model with natural, expressive English voices (plus Spanish, French,
Italian, Portuguese, Hindi, Japanese, and Mandarin voices). HomePod Speak talks
to it through a tiny loopback HTTP service that keeps the model loaded, so the
Homebridge process never hosts a neural model.

Measured on a Lenovo ThinkPad with a 4 GB NVIDIA Quadro T500: about 8.6x
realtime, roughly 0.4 s to render a typical announcement, about one CPU core
and 0.8 GiB of VRAM while speaking. A CPU-only install works too, at about half
the speed and with every core busy while rendering.

Install the service as the user that should own it (a systemd user unit):

```bash
cd "$(npm root -g)/homebridge-homepod-speak/extras/kokoro-server"   # or a git checkout
./install.sh           # NVIDIA GPU
./install.sh --cpu     # no GPU
sudo loginctl enable-linger "$USER"   # start at boot without a login session
```

The installer creates a Python virtual environment, installs pinned packages
(the GPU build brings its own CUDA and cuDNN libraries; only the NVIDIA driver
is needed), downloads the SHA-256-verified model files, and starts
`homepod-speak-kokoro.service` on `127.0.0.1:8093`. Then configure:

```json
{
  "voice": "kokoro:af_heart",
  "kokoro": { "enabled": true, "url": "http://127.0.0.1:8093" },
  "azure": { "enabled": true, "region": "eastus" }
}
```

With that configuration a phrase is rendered by Kokoro first, then by Azure if
the Kokoro service is down, then by offline Piper. Good voices to start with are
`af_heart`, `af_bella`, `am_michael`, `am_fenrir`, `bf_emma`, and `bm_george`;
`GET /voices` on the LAN API lists every voice the service offers.

## Speech Voices

Voices are provider-qualified:

| Provider | Example                                | Runs on                                   |
| -------- | -------------------------------------- | ----------------------------------------- |
| `kokoro` | `kokoro:af_heart`                      | The Kokoro service (recommended).         |
| `azure`  | `azure:en-US-Ava:DragonHDLatestNeural` | Azure AI Speech (cloud, needs a key).     |
| `piper`  | `piper:en_US-lessac-low`               | Managed offline Piper on the host.        |

The plugin default stays `piper:en_US-lessac-low` because it needs nothing
else installed. The Homebridge UI offers curated voices from all three
providers; a button can use the platform default or request a specific voice.

When a voice cannot render, HomePod Speak logs the failure and tries the next
one: the requested voice, the default voice, then the fallbacks. By default the
fallbacks are every enabled engine in the order Kokoro, Azure, Piper. Set
`fallbackVoices` to an explicit ordered list to change that, for example
`["azure:en-US-Ava:DragonHDLatestNeural", "piper:en_US-lessac-medium"]`.

To enable Azure AI Speech:

```json
{
  "voice": "azure:en-US-Ava:DragonHDLatestNeural",
  "azure": {
    "enabled": true,
    "region": "eastus",
    "key": "<speech-resource-key>"
  }
}
```

For better secret isolation, omit `azure.key` and set
`HOMEPOD_SPEAK_AZURE_KEY` in the Homebridge service environment. A local cache
hit does not contact a speech provider.

Speech speed ranges from `0.5` to `2.0`, where `1.0` is normal speed. Each
button can independently override `voice`, `speed`, `volume`, `chime`, and
`atvId`.

## Playback

`playback: "auto"` first publishes the generated clip to `mediaPath` and calls
the HomePod Radio `/play` endpoint. If that path fails, it tries pyatv.

Radio's `/play` answers as soon as it spawns its `stream.py` helper, before the
helper reaches the HomePod, so a helper that cannot start would otherwise look
like a successful announcement. HomePod Speak therefore runs Radio's helper
(`../@homebridge-plugins/homebridge-homepod-radio/dist/stream.py` beside this
plugin) with `python3 stream.py --help` at startup and every 10 minutes, and
again whenever that file changes. If the helper dies before printing its usage,
`auto` plays through pyatv directly (which waits for the clip and reports
errors) and `playback: "homepod-radio"` returns HTTP 500 instead of a false
success. A helper that is not installed locally does not change routing.

Configure
HomePod Radio to serve the same media directory; the HomePod Speak default is:

```text
<Homebridge storage>/homepod-speak/media
```

On the standard Homebridge image this is normally
`/var/lib/homebridge/homepod-speak/media`. Both services must be able to access
that directory.

Set `playback: "pyatv"` and provide `atvId` to bypass HomePod Radio. Find the
identifier with `atvremote scan`. Direct playback can optionally restore the
previous HomePod volume after an announcement.

HomePod Radio answers as soon as streaming starts, so HomePod Speak keeps its
queue closed for the clip's measured length (plus AirPlay buffering) before the
next phrase or soundboard sound. Queued requests therefore play one after
another instead of interrupting each other. `cooldownSeconds` adds a minimum
pause on top; `1` is plenty on a fast host.

`warmSpeech: true` (with `atvId`) keeps one pyatv connection to the HomePod open
and speaks over it, avoiding the cold AirPlay handshake on every phrase. If the
warm link is not ready the normal route is used. Listen to a few phrases after
enabling it: some HomePod firmware and network combinations stream more
cleanly through HomePod Radio.

## Pre-roll Sounds

A phrase can start with a sound that already exists on disk, the way a train
station plays a chime before an announcement. Name the sound relative to the
sounds folder (`soundsDir`, which defaults to `mediaPath`):

- per request: `chime=chimes/ding.wav` on the LAN API;
- per button: the button's `chime` field;
- always: `chimeFile`, an absolute path. A request can skip it with
  `chime=none`.

When `ffmpeg` is available the sound, a short gap (`chimeGapMs`, default
`250`), and the phrase are joined into one clip, so they play in a single
AirPlay session with no second connection delay. Any audio format listed under
Soundboards works, and a `.m3u` alias (as used by HomePod Radio sound catalogs)
resolves to its first entry. Names that leave the sounds folder, absolute paths,
and non-audio files are refused with HTTP 400; a missing sound is HTTP 404, and
nothing is spoken in either case.

## Phrase Cache

Caching is enabled by default. HomePod Speak stores separate provider and voice
variants for each normalized phrase and speed, then reuses the matching cached
WAV on later requests. Azure results have a higher quality rank than Piper
results without allowing one explicitly selected voice to masquerade as
another.

Set `preRender: true` to prepare configured button phrases after startup. The
same serialized queue and memory gate used for live requests protect this work.
`cacheMaxEntries` defaults to `64`; raise it before pre-rendering a larger
library.

## LAN API

The HTTP server is disabled by default. Enable it only on a trusted network:

```json
{
  "enableHttp": true,
  "httpPort": 8095,
  "httpToken": "<long-random-token>"
}
```

Speak plain text:

```bash
curl --fail \
  --request POST \
  --header "Authorization: Bearer <token>" \
  --header "Content-Type: text/plain" \
  --data-binary "Dinner is ready." \
  "http://homebridge.local:8095/speak?volume=70"
```

Announce with a pre-roll sound and get a JSON result:

```bash
curl --fail --request POST \
  --header "Content-Type: application/json" \
  --data '{"text":"The 5:15 to the city is now boarding.","chime":"chimes/ding.wav","volume":45}' \
  "http://homebridge.local:8095/speak"
```

```powershell
$body = @{ text = 'Dinner is ready.'; chime = 'chimes/ding.wav' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://homebridge.local:8095/speak' `
  -ContentType 'application/json; charset=utf-8' -Body $body
```

| Parameter | Values                                                    |
| --------- | --------------------------------------------------------- |
| `text`    | Body (plain text), or the `text`/`message` form or JSON field. |
| `volume`  | Integer `0`-`100`.                                        |
| `voice`   | `default` or a provider-qualified voice.                  |
| `speed`   | `0.5`-`2.0`.                                              |
| `chime`   | Sound name under `soundsDir` (alias `sound`), or `none`.  |
| `dryRun`  | `1` renders and caches the phrase without playing it.     |
| `format`  | `json` for a JSON result (also chosen by `Accept: application/json` or a JSON body). |

Parameters can be query-string, form, or JSON fields; the query string wins.
Invalid values are rejected with HTTP 400 before anything is spoken. A JSON
result reports `provider`, `voice`, `cached`, `chime`, `played`, and `route`.
`route` is `homepod-radio` when the clip was handed to HomePod Radio (playback
started, not confirmed), or `pyatv` / `warm pyatv` when HomePod Speak streamed
it itself and waited for it to finish.

| Route          | Purpose                                                   |
| -------------- | --------------------------------------------------------- |
| `POST /speak`  | Queue a phrase. Answers once playback has started.        |
| `GET /healthz` | Status, fallbacks, cache, a live Kokoro probe, and the HomePod Radio helper check (`radio.streamHelper`: `ok`, `failed`, or `missing`). Never needs the token. |
| `GET /voices`  | Default, fallbacks, and requestable voices per provider.  |
| `GET /sounds`  | Sound names accepted by `chime`.                          |
| `GET /`        | Short usage text.                                         |

Authentication is accepted only through `Authorization: Bearer` or
`X-Auth-Token`; secrets in query strings are rejected. With a token configured,
`/speak`, `/voices`, and `/sounds` require it.

The endpoint has no TLS and binds to `0.0.0.0` by default. Use `httpBind` in raw
configuration to restrict the listener, and use host firewall rules or a
trusted reverse proxy when the network is not fully trusted.

## Soundboards

A soundboard publishes an external HomeKit Television whose inputs represent
audio files. Selecting an input queues that file through the same playback path
as speech and returns the input to `None` so it can be selected again.

```json
{
  "soundboard": {
    "enabled": true,
    "name": "Soundboard",
    "sourceFolder": "/var/lib/homebridge/homepod-speak/media",
    "maxSounds": 10,
    "volume": 60
  }
}
```

HomeKit allows only one Television per bridge, so each soundboard is published
as an external accessory. In Apple Home, choose **Add Accessory**, select the
soundboard under **More Options**, and use the Homebridge setup code. Additional
soundboards can be configured in `soundboards`; give each one a stable `id` so
its HomeKit identity survives display-name or ordering changes.

Supported source extensions are `.wav`, `.mp3`, `.m4a`, `.aac`, `.flac`,
`.ogg`, `.opus`, `.aif`, `.aiff`, and `.wma`. Playback format support ultimately
depends on the selected backend. AIFF files are normalized with `ffmpeg`.

## Configuration Reference

| Setting           | Default                  | Purpose                                                  |
| ----------------- | ------------------------ | -------------------------------------------------------- |
| `buttons`         | `[]`                     | Phrase switches exposed through HomeKit.                 |
| `voice`           | `piper:en_US-lessac-low` | Default provider-qualified voice.                        |
| `kokoro`          | disabled                 | `{ enabled, url, timeoutSeconds }` for the Kokoro service. |
| `azure`           | disabled                 | `{ enabled, region, key }` for Azure AI Speech.          |
| `fallbackVoices`  | Kokoro, Azure, Piper     | Ordered fallback voices after requested and default.     |
| `defaultVolume`   | `75`                     | Playback volume from `0` to `100`.                       |
| `speed`           | `1.0`                    | Default speech speed from `0.5` to `2.0`.                |
| `playback`        | `auto`                   | HomePod Radio with pyatv fallback, or direct `pyatv`.    |
| `atvId`           | none                     | pyatv HomePod device ID.                                 |
| `warmSpeech`      | `false`                  | Speak over a held pyatv connection (needs `atvId`).      |
| `chimeFile`       | none                     | Optional sound played before every phrase.               |
| `soundsDir`       | `mediaPath`              | Folder that bounds per-request and per-button `chime`.   |
| `chimeGapMs`      | `250`                    | Silence between a pre-roll sound and the phrase.         |
| `cacheEnabled`    | `true`                   | Reuse synthesized WAV files.                             |
| `cacheMaxEntries` | `64`                     | Maximum cached WAV variants.                             |
| `cacheDir`        | managed storage          | Optional absolute cache override.                        |
| `preRender`       | `false`                  | Prepare button phrases after startup.                    |
| `maxChars`        | `600`                    | Maximum characters accepted per utterance.               |
| `minAvailableMb`  | `90`                     | Refuse new Piper synthesis below this free-memory floor. |
| `cooldownSeconds` | `4`                      | Minimum pause after each queued operation.               |
| `piperThreads`    | engine default           | Optional Piper worker-thread cap.                        |
| `enableHttp`      | `false`                  | Enable the LAN API.                                      |
| `httpPort`        | `8095`                   | LAN API port.                                            |
| `httpToken`       | none                     | Optional header token for the LAN API.                   |
| `soundboard`      | disabled                 | Primary external Television soundboard.                  |
| `soundboards`     | `[]`                     | Additional external Television soundboards.              |

The Homebridge UI exposes the commonly used settings and their nested fields.
Advanced raw configuration also accepts `mediaPath`, `homepodRadioPlayBase`,
and `httpBind`.

## Storage and Overrides

All plugin-owned writable data defaults to Homebridge storage:

```text
homepod-speak/
  cache/
  media/
  piper/
  tmp/
  voices/
```

These optional environment variables are supported:

| Variable                   | Purpose                               |
| -------------------------- | ------------------------------------- |
| `HOMEPOD_SPEAK_AZURE_KEY`  | Azure AI Speech subscription key.     |
| `HOMEPOD_SPEAK_PIPER_BIN`  | Existing compatible Piper executable. |
| `HOMEPOD_SPEAK_VOICE_FILE` | Existing Piper `.onnx` model.         |
| `HOMEPOD_SPEAK_CACHE_DIR`  | Absolute persistent cache override.   |

Explicit binary and model overrides are read in place and are never modified.

## Security and Privacy

- HomePod Speak contains no analytics, telemetry, advertising, or remote-control
  service.
- Piper synthesis stays on the Homebridge host. First use may download pinned
  engine and voice assets from GitHub and Hugging Face.
- Kokoro synthesis stays on the host running the Kokoro service. That service
  has no authentication and binds to loopback by default; keep it that way or
  firewall it.
- When Azure is enabled, phrase text is sent to the configured Azure AI Speech
  regional endpoint for synthesis, including when Azure is only a fallback.
- Generated speech, cache metadata, and runtime assets remain on local storage
  until the Homebridge administrator removes them.
- The optional LAN endpoint is unauthenticated unless `httpToken` is set. It is
  not intended to be exposed directly to the internet.
- `GET /healthz` is intentionally unauthenticated and exposes basic operational
  status, including available memory and cache size.

Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Troubleshooting

**A request reports low memory**

Piper synthesis was refused before launch. Wait for memory pressure to clear,
reduce competing workloads, use a cached phrase or Azure voice, or deliberately
adjust `minAvailableMb` after measuring the host.

**Offline speech assets are unavailable**

Check outbound HTTPS access, free disk space, write access to Homebridge
storage, and that `tar` is on `PATH`. Confirm the operating system and
architecture are supported, or set the explicit Piper and voice overrides.

**`/speak` succeeds but nothing plays**

Check `radio.streamHelper` in `GET /healthz`. `failed` means HomePod Radio's
`stream.py` cannot start (its `detail` holds the last error line); speech still
plays through pyatv under `auto`, but Radio's own buttons and `/play` stay
silent until the Radio plugin is fixed. With `ok`, check the HomePod's
identifier (`atvremote scan`), its volume, and the Homebridge log for the
`[PlatformWebActions]` streaming exit code.

**Kokoro falls back to Azure or Piper**

`GET /healthz` shows `kokoro.reachable` and the last Kokoro error. Check
`systemctl --user status homepod-speak-kokoro` and its journal as the service
user, and that `kokoro.url` matches the service port. `"device": "cpu"` in the
Kokoro health output means CUDA was unavailable (driver or VRAM).

**Azure falls back to Piper**

Check `azure.enabled`, the region, the subscription key, outbound HTTPS access,
and the detailed Homebridge log entry for the failed voice.

**Speech renders but the HomePod is silent**

For HomePod Radio, verify its `/play` endpoint and shared `mediaPath`. For
pyatv, verify `atvremote` is on `PATH` and `atvId` still identifies the HomePod.

**A soundboard does not appear**

Confirm the source folder contains supported files, inspect the Homebridge log,
and pair the external Television separately in Apple Home with the Homebridge
setup code.

## Development

```bash
npm ci
npm run check
npm run pack:local   # dist/homebridge-homepod-speak-<version>-<commit>.tgz + .sha256
```

`pack:local` runs the checks, refuses a dirty working tree, and writes a
commit-labelled tarball with its SHA-256, so the exact build installed on a
Homebridge host can be traced back to its source. Install that tarball with the
Homebridge UI's npm or `npm install <tarball>` in the Homebridge storage
directory.

CI runs the same lint, test, and package checks on Node.js 22 and 24. See
[CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance.

## License and Acknowledgements

HomePod Speak is MIT licensed. The Piper engine and individual Piper voice
models retain their own licenses; review the upstream project and model card
before use. See [LICENSE](LICENSE) for attribution details.

This project builds on [Homebridge](https://github.com/homebridge/homebridge),
[homebridge-homepod-radio](https://github.com/homebridge-plugins/homebridge-homepod-radio),
[Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M),
[kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx),
[Piper](https://github.com/rhasspy/piper),
[Piper voices](https://huggingface.co/rhasspy/piper-voices), and
[pyatv](https://github.com/postlund/pyatv).

HomePod Speak is an independent project and is not affiliated with or endorsed
by Apple Inc. HomePod is a trademark of Apple Inc.
