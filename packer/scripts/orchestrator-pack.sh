#!/usr/bin/env bash
# Packs the termag checkout for the orchestrator bake (packer/orchestrator.pkr.hcl,
# shell-local, on the machine running packer) into one tarball, which the file
# provisioner uploads and orchestrator-setup.sh unpacks to /opt/termag.
#
#   orchestrator-pack.sh <checkout root> <tarball>
#
# One file instead of the checkout's ~5,400: packer's file provisioner copies a
# directory file by file over the SSM tunnel, which took two minutes of the bake
# (run 46914074000). The tunnel moves about 0.75 MB/s (the box bake's 48 MB
# bundle took 65 s in the same run), so size matters as much as the file count.
# Left out: what orchestrator-setup.sh would delete anyway (.git, packer,
# terraform, relay); every node_modules, which is installed on the builder for
# its arm64 binaries; and the dictation model (frontend/public/speech and its
# copy in frontend/dist/speech, 76 MB that barely compress), which the builder
# fetches from Hugging Face in seconds (frontend/scripts/speech-assets.mjs).
# A local build's .env files stay behind too: nothing in the image reads them
# (cloud-init renders the backend's), and they hold someone's credentials.
# Kept: backend/dist and frontend/dist when CI built them (publish-ami.yml) with
# the .termag-prebuilt marker, which tells orchestrator-setup.sh not to build
# them again.
set -euo pipefail

root=${1:?usage: orchestrator-pack.sh <checkout root> <tarball>}
out=${2:?usage: orchestrator-pack.sh <checkout root> <tarball>}
[ -d "$root/backend" ] && [ -d "$root/frontend" ] || { echo "orchestrator-pack: $root is not a termag checkout" >&2; exit 2; }

# macOS tar would add AppleDouble (._*) files for a local build.
export COPYFILE_DISABLE=1
tmp="$out.partial"
tar -C "$root" -czf "$tmp" \
  --exclude='./.git' \
  --exclude='./packer' \
  --exclude='./terraform' \
  --exclude='./relay' \
  --exclude='./frontend/public/speech' \
  --exclude='./frontend/dist/speech' \
  --exclude='node_modules' \
  --exclude='./voice-runtime/.venv' \
  --exclude='.env' \
  --exclude='*.env' \
  --exclude='.env.local' \
  --exclude='.env.*.local' \
  --exclude='.env.development' \
  --exclude='.env.production' \
  --exclude='.env.test' \
  .
mv -f "$tmp" "$out"

prebuilt=no
[ -f "$root/.termag-prebuilt" ] && prebuilt="yes ($(cat "$root/.termag-prebuilt"))"
echo "orchestrator-pack: $out, $(du -h "$out" | cut -f1), prebuilt app: $prebuilt"
