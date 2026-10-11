# Changelog

All notable changes to HomePod Speak are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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

[Unreleased]: https://github.com/bigbadcapers/homebridge-homepod-speak/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/bigbadcapers/homebridge-homepod-speak/releases/tag/v1.0.0
