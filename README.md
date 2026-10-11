# HomePod Speak

[![CI](https://github.com/bigbadcapers/homebridge-homepod-speak/actions/workflows/ci.yml/badge.svg)](https://github.com/bigbadcapers/homebridge-homepod-speak/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/homebridge-homepod-speak.svg)](https://www.npmjs.com/package/homebridge-homepod-speak)
[![Node.js](https://img.shields.io/badge/Node.js-22%20%7C%2024-339933)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Text-to-speech announcements and soundboards for HomePod.

HomePod Speak creates momentary phrase switches in Apple Home, accepts optional
speech requests from a small LAN API, and publishes audio folders as HomeKit
Television soundboards. It renders speech with Azure AI Speech when configured
and falls back to a checksum-verified offline Piper voice.

## Features

- Phrase switches with per-button voice, speed, volume, and HomePod routing.
- Azure AI Speech voices with automatic offline Piper fallback.
- Persistent, quality-aware WAV caching and optional startup pre-rendering.
- A memory gate, serialized synthesis, and cooldowns for constrained hosts.
- Optional authenticated `POST /speak` endpoint and open `GET /healthz` probe.
- One or more external HomeKit Television soundboards for existing audio files.
- HomePod Radio playback with direct pyatv fallback.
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
- `ffmpeg` on `PATH` only when a soundboard contains AIFF files.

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

## Speech Voices

The default voice is `piper:en_US-lessac-low`. The Homebridge UI offers several
verified local Piper voices and curated Azure voices. A button can use the
platform default or request a specific provider-qualified voice.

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
`HOMEPOD_SPEAK_AZURE_KEY` in the Homebridge service environment. When the
requested Azure voice cannot render, HomePod Speak logs the failure and tries
the configured local voice. A local cache hit does not contact a speech
provider.

Speech speed ranges from `0.5` to `2.0`, where `1.0` is normal speed. Each
button can independently override `voice`, `speed`, `volume`, and `atvId`.

## Playback

`playback: "auto"` first publishes the generated clip to `mediaPath` and calls
the HomePod Radio `/play` endpoint. If that path fails, it tries pyatv. Configure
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

Form bodies are also accepted with a `text` or `message` field and optional
`volume`. Authentication is accepted only through `Authorization: Bearer` or
`X-Auth-Token`; secrets in query strings are rejected. `GET /healthz` remains
open and reports renderer, memory-gate, and cache status.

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
| `defaultVolume`   | `75`                     | Playback volume from `0` to `100`.                       |
| `speed`           | `1.0`                    | Default speech speed from `0.5` to `2.0`.                |
| `playback`        | `auto`                   | HomePod Radio with pyatv fallback, or direct `pyatv`.    |
| `atvId`           | none                     | pyatv HomePod device ID.                                 |
| `chimeFile`       | none                     | Optional WAV played before each phrase.                  |
| `cacheEnabled`    | `true`                   | Reuse synthesized WAV files.                             |
| `cacheMaxEntries` | `64`                     | Maximum cached WAV variants.                             |
| `cacheDir`        | managed storage          | Optional absolute cache override.                        |
| `preRender`       | `false`                  | Prepare button phrases after startup.                    |
| `maxChars`        | `600`                    | Maximum characters accepted per utterance.               |
| `minAvailableMb`  | `90`                     | Refuse new Piper synthesis below this free-memory floor. |
| `cooldownSeconds` | `4`                      | Pause after each queued operation.                       |
| `piperThreads`    | engine default           | Optional Piper worker-thread cap.                        |
| `enableHttp`      | `false`                  | Enable `POST /speak` and `GET /healthz`.                 |
| `httpPort`        | `8095`                   | LAN API port.                                            |
| `httpToken`       | none                     | Optional header token for `POST /speak`.                 |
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
- When Azure is enabled, phrase text is sent to the configured Azure AI Speech
  regional endpoint for synthesis.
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
npm pack --dry-run
```

CI runs the same lint, test, and package checks on Node.js 22 and 24. See
[CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance.

## License and Acknowledgements

HomePod Speak is MIT licensed. The Piper engine and individual Piper voice
models retain their own licenses; review the upstream project and model card
before use. See [LICENSE](LICENSE) for attribution details.

This project builds on [Homebridge](https://github.com/homebridge/homebridge),
[homebridge-homepod-radio](https://github.com/homebridge-plugins/homebridge-homepod-radio),
[Piper](https://github.com/rhasspy/piper),
[Piper voices](https://huggingface.co/rhasspy/piper-voices), and
[pyatv](https://github.com/postlund/pyatv).

HomePod Speak is an independent project and is not affiliated with or endorsed
by Apple Inc. HomePod is a trademark of Apple Inc.
