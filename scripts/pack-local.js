"use strict";

// Build a commit-labelled tarball for installing on a Homebridge host:
//   dist/<name>-<version>-<commit>.tgz and a matching .sha256 file.
// Refuses a dirty working tree so every installed build maps to a commit.

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const run = (cmd, args) =>
  execFileSync(cmd, args, { cwd: root, encoding: "utf8" }).trim();
// Under `npm run`, npm_execpath points at npm's CLI script; running it with
// this Node avoids a shell (Windows cannot spawn npm.cmd without one).
const npm = (args) =>
  process.env.npm_execpath
    ? run(process.execPath, [process.env.npm_execpath, ...args])
    : run("npm", args);

function main() {
  const dirty = run("git", ["status", "--porcelain"]);
  if (dirty && !process.argv.includes("--allow-dirty")) {
    console.error("Working tree is not clean; commit first (or pass --allow-dirty):");
    console.error(dirty);
    process.exitCode = 1;
    return;
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const commit = run("git", ["rev-parse", "--short=8", "HEAD"]);
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });

  const packed = JSON.parse(
    npm(["pack", "--json", "--pack-destination", "dist"]),
  )[0];
  const label = `${pkg.name}-${pkg.version}-${commit}${dirty ? "-dirty" : ""}.tgz`;
  const target = path.join(dist, label);
  fs.renameSync(path.join(dist, packed.filename), target);

  const digest = crypto
    .createHash("sha256")
    .update(fs.readFileSync(target))
    .digest("hex");
  fs.writeFileSync(`${target}.sha256`, `${digest}  ${label}\n`);

  console.log(path.relative(root, target));
  console.log(`sha256 ${digest}`);
  console.log(`${packed.entryCount} files, ${packed.size} bytes`);
}

main();
