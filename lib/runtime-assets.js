"use strict";

const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const { PLUGIN_NAME, SLUG, envName } = require("./identity");
const { resolvePiperBin, resolveVoiceFile } = require("./paths");

const PIPER_RELEASE = "2023.11.14-2";
const PIPER_RELEASE_URL = `https://github.com/rhasspy/piper/releases/download/${PIPER_RELEASE}`;
const VOICE_REVISION = "f5a6e9094787fd865d65cb024472f977f9c542b5";
const VOICE_BASE_URL = `https://huggingface.co/rhasspy/piper-voices/resolve/${VOICE_REVISION}`;
const DEFAULT_VOICE = "en_US-lessac-low";
const PIPER_METADATA_FILE = ".homepod-speak-piper.json";
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 60000;

const PIPER_ASSETS = Object.freeze({
  "linux:arm64": Object.freeze({
    filename: "piper_linux_aarch64.tar.gz",
    sha256: "fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb",
  }),
  "linux:arm": Object.freeze({
    filename: "piper_linux_armv7l.tar.gz",
    sha256: "c6946fcd57c705ed1d4666ea880f80ba0bbbd14de62ecbdd13460baf3bac8e37",
  }),
  "linux:x64": Object.freeze({
    filename: "piper_linux_x86_64.tar.gz",
    sha256: "a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992",
  }),
  "darwin:arm64": Object.freeze({
    filename: "piper_macos_aarch64.tar.gz",
    sha256: "6b1eb03b3735946cb35216e063e7eebcc33a6bbf5dd96ec0217959bf1cdcb0ccb",
  }),
  "darwin:x64": Object.freeze({
    filename: "piper_macos_x64.tar.gz",
    sha256: "ced85c0a3df13945b1e623b878a48fdc2854d5c485b4b67f62857cf551deaf8b",
  }),
});

const VOICE_ASSETS = Object.freeze({
  "en_US-lessac-low": voiceAsset(
    "en/en_US/lessac/low/en_US-lessac-low",
    "f7d01dde371555732c4c314111ac79672b1a5ce2fc19266ab42178fd8df7f375",
    "45754dfdebb3b8661c3fc564713772deec6e064feeb5b4e9594857dc7305193a",
  ),
  "en_US-amy-low": voiceAsset(
    "en/en_US/amy/low/en_US-amy-low",
    "a5a91abb7de0f104358a25aded480ddacf1ff0762886325886ec406a2e86aab3",
    "2250a9a605b8dc35a116717fadc5056695dd809e34a15d02f72a0f52d53d3ebb",
  ),
  "en_US-ryan-low": voiceAsset(
    "en/en_US/ryan/low/en_US-ryan-low",
    "8d21a085cc4c0010f1f3e91d5008c8691277ccfa744eb0d747becd33a3444baf",
    "b27147e56b0525962609f82f58171f4618cbf17c6fb043d7d724ff28cc4aed60",
  ),
  "en_US-kathleen-low": voiceAsset(
    "en/en_US/kathleen/low/en_US-kathleen-low",
    "87adf17f5326bc0782282147a8b9788406236245f0f9b0e68dacb651bc1de8b6",
    "39ebab88416edce0f63781754651788620cb97b9bb73ddf3c01f28e29a648feb",
  ),
  "en_US-danny-low": voiceAsset(
    "en/en_US/danny/low/en_US-danny-low",
    "56a9ae9499e961514f060aac2866cb323a21e5989592fc4f208e56fdc323ab64",
    "191dea1ba9863199d8ca2e9048f83b219219fb450f62767ee02f1bc4568ce4f4",
  ),
  "en_GB-alan-low": voiceAsset(
    "en/en_GB/alan/low/en_GB-alan-low",
    "a1f60584620a2bed203de823d08f5abb336fb15f3d6f33f8c341e3e2cabf5dde",
    "c8164cc04b6ce102c651ce4a1e788e8429fa638501fca0723860718d4b44637e",
  ),
  "en_US-lessac-medium": voiceAsset(
    "en/en_US/lessac/medium/en_US-lessac-medium",
    "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f",
    "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0",
  ),
  "en_US-amy-medium": voiceAsset(
    "en/en_US/amy/medium/en_US-amy-medium",
    "b3a6e47b57b8c7fbe6a0ce2518161a50f59a9cdd8a50835c02cb02bdd6206c18",
    "95a23eb4d42909d38df73bb9ac7f45f597dbfcde2d1bf9526fdeaf5466977d77",
  ),
});

function voiceAsset(relativePath, modelSha256, configSha256) {
  return Object.freeze({ relativePath, modelSha256, configSha256 });
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(filePath);
    input.on("error", reject);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

async function fileMatches(filePath, expectedSha256) {
  try {
    return (await sha256File(filePath)) === expectedSha256.toLowerCase();
  } catch (_err) {
    return false;
  }
}

async function downloadVerified(
  url,
  destination,
  expectedSha256,
  options = {},
) {
  if (await fileMatches(destination, expectedSha256)) {
    return destination;
  }

  const request = options.request || https.get;
  const maxRedirects = Number.isInteger(options.maxRedirects)
    ? options.maxRedirects
    : MAX_REDIRECTS;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DOWNLOAD_TIMEOUT_MS;
  const temporary = `${destination}.${process.pid}.${Date.now()}.download`;
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });

  try {
    await new Promise((resolve, reject) => {
      const visit = (currentUrl, redirectCount) => {
        const parsed = new URL(currentUrl);
        if (parsed.protocol !== "https:") {
          reject(new Error(`refusing non-HTTPS asset URL: ${currentUrl}`));
          return;
        }

        const req = request(
          currentUrl,
          { headers: { "User-Agent": PLUGIN_NAME } },
          (response) => {
            if (
              response.statusCode >= 300 &&
              response.statusCode < 400 &&
              response.headers.location
            ) {
              response.resume();
              if (redirectCount >= maxRedirects) {
                reject(new Error("too many redirects"));
                return;
              }
              const next = new URL(
                response.headers.location,
                currentUrl,
              ).toString();
              visit(next, redirectCount + 1);
              return;
            }
            if (response.statusCode !== 200) {
              response.resume();
              reject(
                new Error(
                  `asset download returned HTTP ${response.statusCode}`,
                ),
              );
              return;
            }

            const output = fs.createWriteStream(temporary);
            let settled = false;
            const fail = (error) => {
              if (settled) {
                return;
              }
              settled = true;
              output.destroy();
              reject(error);
            };
            response.on("aborted", () => fail(new Error("download aborted")));
            response.on("error", fail);
            output.on("error", fail);
            output.on("finish", () => {
              if (settled) {
                return;
              }
              settled = true;
              output.close(resolve);
            });
            response.pipe(output);
          },
        );
        req.on("error", reject);
        if (typeof req.setTimeout === "function") {
          req.setTimeout(timeoutMs, () => {
            req.destroy(
              new Error(`asset download timed out after ${timeoutMs}ms`),
            );
          });
        }
      };
      visit(url, 0);
    });

    const actualSha256 = await sha256File(temporary);
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw new Error(
        `asset checksum mismatch: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
    await fs.promises.rename(temporary, destination);
    return destination;
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function extractTarball(archivePath, destination) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archivePath, "-C", destination], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 1000) {
        stderr += chunk.toString();
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(`Piper extraction failed (${code}): ${stderr.trim()}`),
        );
      }
    });
  });
}

class RuntimeAssets {
  constructor(options) {
    this.log = options.log || console;
    this.piperDir = options.piperDir;
    this.voicesDir = options.voicesDir;
    this.tmpDir = options.tmpDir;
    this.platform = options.platform || os.platform();
    this.arch = options.arch || os.arch();
    this.download = options.download || downloadVerified;
    this.extract = options.extract || extractTarball;
    this.piperAssets = options.piperAssets || PIPER_ASSETS;
    this.voiceAssets = options.voiceAssets || VOICE_ASSETS;
    this.preparePromise = null;
    this.piperPromise = null;
    this.voicePromises = new Map();
  }

  prepare(voice = DEFAULT_VOICE) {
    if (!this.preparePromise) {
      const run = Promise.all([
        this.ensurePiper(),
        this.ensureVoice(voice),
      ]).then(([piperBin, voiceFile]) => ({ piperBin, voiceFile }));
      this.preparePromise = run.catch((error) => {
        this.preparePromise = null;
        throw error;
      });
    }
    return this.preparePromise;
  }

  ensurePiper() {
    if (!this.piperPromise) {
      const run = this._ensurePiper();
      this.piperPromise = run.catch((error) => {
        this.piperPromise = null;
        throw error;
      });
    }
    return this.piperPromise;
  }

  async _ensurePiper() {
    const override = process.env[envName("PIPER_BIN")];
    if (override) {
      if (!fs.existsSync(override)) {
        throw new Error(`${envName("PIPER_BIN")} does not exist: ${override}`);
      }
      return override;
    }

    const asset = this.piperAssets[`${this.platform}:${this.arch}`];
    if (!asset) {
      throw new Error(
        `offline Piper is unsupported on ${this.platform}/${this.arch}; ` +
          `set ${envName("PIPER_BIN")} to a compatible executable`,
      );
    }
    const installed = resolvePiperBin(this.piperDir);
    if (await this._installedPiperMatches(installed, asset)) {
      return installed;
    }

    const archive = path.join(this.tmpDir, asset.filename);
    const staging = `${this.piperDir}.staging-${process.pid}-${Date.now()}`;
    const previous = `${this.piperDir}.previous-${process.pid}-${Date.now()}`;
    this.log.info(`${SLUG}: preparing offline Piper ${PIPER_RELEASE}...`);
    await this.download(
      `${PIPER_RELEASE_URL}/${asset.filename}`,
      archive,
      asset.sha256,
    );

    try {
      await fs.promises.rm(staging, { recursive: true, force: true });
      await fs.promises.mkdir(staging, { recursive: true });
      await this.extract(archive, staging);
      const stagedBinary = resolvePiperBin(staging);
      if (!fs.existsSync(stagedBinary)) {
        throw new Error(
          "Piper archive did not contain the expected executable",
        );
      }
      await fs.promises.chmod(stagedBinary, 0o755).catch(() => {});
      const metadata = {
        version: 1,
        release: PIPER_RELEASE,
        platform: this.platform,
        arch: this.arch,
        archiveSha256: asset.sha256,
        binarySha256: await sha256File(stagedBinary),
      };
      await fs.promises.writeFile(
        path.join(staging, PIPER_METADATA_FILE),
        `${JSON.stringify(metadata)}\n`,
        { encoding: "utf8", mode: 0o644 },
      );

      if (fs.existsSync(this.piperDir)) {
        await fs.promises.rename(this.piperDir, previous);
      }
      try {
        await fs.promises.rename(staging, this.piperDir);
      } catch (error) {
        if (!fs.existsSync(this.piperDir) && fs.existsSync(previous)) {
          await fs.promises.rename(previous, this.piperDir);
        }
        throw error;
      }
      await fs.promises.rm(previous, { recursive: true, force: true });
      this.log.info(`${SLUG}: offline Piper ready.`);
      return resolvePiperBin(this.piperDir);
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true });
      await fs.promises.rm(archive, { force: true });
    }
  }

  async _installedPiperMatches(installed, asset) {
    if (!fs.existsSync(installed)) {
      return false;
    }
    try {
      const metadata = JSON.parse(
        await fs.promises.readFile(
          path.join(this.piperDir, PIPER_METADATA_FILE),
          "utf8",
        ),
      );
      return (
        metadata.version === 1 &&
        metadata.release === PIPER_RELEASE &&
        metadata.platform === this.platform &&
        metadata.arch === this.arch &&
        metadata.archiveSha256 === asset.sha256 &&
        typeof metadata.binarySha256 === "string" &&
        (await fileMatches(installed, metadata.binarySha256))
      );
    } catch (_error) {
      return false;
    }
  }

  ensureVoice(voice = DEFAULT_VOICE) {
    if (!this.voicePromises.has(voice)) {
      const run = this._ensureVoice(voice).catch((error) => {
        this.voicePromises.delete(voice);
        throw error;
      });
      this.voicePromises.set(voice, run);
    }
    return this.voicePromises.get(voice);
  }

  async _ensureVoice(voice) {
    const override = process.env[envName("VOICE_FILE")];
    if (override) {
      if (!fs.existsSync(override)) {
        throw new Error(`${envName("VOICE_FILE")} does not exist: ${override}`);
      }
      return override;
    }

    const asset = this.voiceAssets[voice];
    if (!asset) {
      throw new Error(
        `no verified runtime asset is defined for voice "${voice}"`,
      );
    }
    const model = resolveVoiceFile(voice, this.voicesDir);
    const config = `${model}.json`;
    if (
      (await fileMatches(model, asset.modelSha256)) &&
      (await fileMatches(config, asset.configSha256))
    ) {
      return model;
    }

    this.log.info(`${SLUG}: preparing verified voice "${voice}"...`);
    await this.download(
      `${VOICE_BASE_URL}/${asset.relativePath}.onnx.json?download=true`,
      config,
      asset.configSha256,
    );
    await this.download(
      `${VOICE_BASE_URL}/${asset.relativePath}.onnx?download=true`,
      model,
      asset.modelSha256,
    );
    this.log.info(`${SLUG}: voice "${voice}" ready.`);
    return model;
  }
}

module.exports = {
  DEFAULT_VOICE,
  DOWNLOAD_TIMEOUT_MS,
  MAX_REDIRECTS,
  PIPER_ASSETS,
  PIPER_METADATA_FILE,
  PIPER_RELEASE,
  RuntimeAssets,
  VOICE_ASSETS,
  VOICE_REVISION,
  downloadVerified,
  extractTarball,
  fileMatches,
  sha256File,
};
