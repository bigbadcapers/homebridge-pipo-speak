# Changelog

All notable changes to HomePod Speak are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.2] - 2026-12-06

### Added

- A HomePod Radio helper check: `python3 stream.py --help` against Radio's
  installed helper at startup, every 10 minutes, and whenever the file changes.
  `GET /healthz` reports it as `radio.streamHelper` (`ok`, `failed`, `missing`).
- JSON `/speak` results include `route` (`homepod-radio`, `pyatv`, or
  `warm pyatv`).

### Fixed

- Announcements no longer report success while nothing plays when Radio's
  helper cannot start (seen 2026-10-24 to 2026-12-06 after a Radio upgrade
  restored `asyncio.get_event_loop()`, which fails on Python 3.14). `auto`
  playback now uses pyatv directly while the helper is broken, and forced
  `homepod-radio` playback returns HTTP 500.

## [1.1.1] - 2026-10-11

### Fixed

- Direct pyatv playback and volume reads run `atvremote` through
  `lib/atvremote.py`, so they keep working on Python 3.14, where pyatv 0.18's
  own `atvremote` entry point fails without an event loop.

## [1.1.0] - 2026-10-11

### Added

- Kokoro-82M voices (`kokoro:<voice>`) through a resident local service, with
  the service, a pinned GPU lock file, a systemd user unit, and an installer in
  `extras/kokoro-server`. Documented as the recommended setup.
- Ordered fallback chain: requested voice, default voice, then every enabled
  engine (Kokoro, Azure, Piper) or an explicit `fallbackVoices` list.
- Pre-roll sounds: `chime` on the LAN API and per button, `chime=none`, a
  bounded `soundsDir`, `.m3u` alias support, and `chimeGapMs`. The sound and the
  phrase are joined with ffmpeg into one clip so they share one AirPlay session.
- LAN API: JSON request bodies and JSON results, `voice`, `speed`, `chime`, and
  `dryRun` parameters with validation, plus `GET /voices`, `GET /sounds`, and
  `GET /` usage text. `/healthz` probes the Kokoro service.
- `warmSpeech` speaks over the held pyatv connection when it is ready.
- `npm run pack:local` builds a commit-labelled tarball with its SHA-256.

### Changed

- With HomePod Radio, the queue stays closed for the clip's measured length, so
  a queued phrase no longer cuts off the one playing. The cooldown is now a
  minimum pause and no longer delays the HTTP response.
- HomePod Radio refusals returned with HTTP 200 (`error: true`, "File does not
  exist") are treated as playback failures, so pyatv fallback can run.
- A configured `chimeFile` now plays in the same clip as the phrase.
- With a token configured, `/voices` and `/sounds` require it too.

## [1.0.0] - 2026-08-17

### Added

- Dynamic Homebridge platform with configurable momentary phrase switches.
- Azure AI Speech and verified offline Piper renderers with automatic fallback.
- Quality-aware persistent phrase cache and startup pre-rendering.
- HomePod Radio and direct pyatv playback paths.
- Optional authenticated `POST /speak` API and `GET /healthz` probe.
- External HomeKit Television soundboards with optional warm pyatv playback.
- Homebridge-owned runtime storage and checksum-verified asset preparation.
- Memory gating, serialized synthesis, cooldowns, and duration-aware watchdogs.

### Security

- Runtime assets are pinned, downloaded over HTTPS, checksum verified, and
  installed atomically.
- npm installation has no lifecycle hook or machine mutation.
- LAN API credentials are accepted only through request headers.

[Unreleased]: https://github.com/bigbadcapers/homebridge-homepod-speak/compare/v1.1.1...HEAD
[1.1.1]: https://github.com/bigbadcapers/homebridge-homepod-speak/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/bigbadcapers/homebridge-homepod-speak/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/bigbadcapers/homebridge-homepod-speak/releases/tag/v1.0.0
