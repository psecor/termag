#!/usr/bin/env bash
# Vulnerability scan of a built termag Operaton image (
# "Image scan"): Trivy, pinned by version and digest, over the OS packages and
# the jars. CI runs it on every PR and before each publish; run it by hand on a
# local build the same way.
#
#   operaton/local/scan.sh <image> [report dir, default ./trivy-report]
#
# Fails when a HIGH or CRITICAL finding has a fixed version; lists the ones
# without a fix and passes. The report dir gets trivy.json (every severity),
# trivy.txt (the same as a table) and summary.md (counts and HIGH/CRITICAL).
set -euo pipefail

# aquasec/trivy and ghcr.io/aquasecurity/trivy publish the same digest.
TRIVY_IMAGE="${TRIVY_IMAGE:-aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36}"

image="${1:?usage: scan.sh <image> [report dir]}"
out="$(mkdir -p "${2:-trivy-report}" && cd "${2:-trivy-report}" && pwd)"

trivy() {
  docker run --rm \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$out:/out" \
    -v termag-operaton-trivy-cache:/root/.cache \
    "$TRIVY_IMAGE" "$@"
}

# --skip-files: the base image's CycloneDX SBOM, which the Dockerfile deletes.
# Trivy reads SBOM files from each layer without applying a later layer's
# delete, so without this it reports the removed web apps' npm packages.
trivy image --quiet --scanners vuln \
  --skip-files /operaton/sbom.cdx.json \
  --format json --output /out/trivy.json "$image"
trivy convert --quiet --format table --output /out/trivy.txt /out/trivy.json

python3 -I - "$out/trivy.json" "$out/summary.md" <<'PY'
import collections, json, sys

report = json.load(open(sys.argv[1]))
sevs = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"]
lines = [f"### Image scan: `{report.get('ArtifactName')}`", "",
         "| Target | " + " | ".join(sevs) + " |",
         "|---|" + "---|" * len(sevs)]
fixable, unfixed = [], []
for r in report.get("Results") or []:
    vulns = r.get("Vulnerabilities") or []
    n = collections.Counter(v["Severity"] for v in vulns)
    lines.append(f"| {r['Target']} ({r['Type']}) | " + " | ".join(str(n.get(s, 0)) for s in sevs) + " |")
    for v in vulns:
        if v["Severity"] not in ("HIGH", "CRITICAL"):
            continue
        row = (f"| {v['Severity']} | {v['VulnerabilityID']} | {v['PkgName']} {v['InstalledVersion']} "
               f"| {v.get('FixedVersion') or 'no fix'} | {v.get('PkgPath') or r['Target']} |")
        (fixable if v.get("FixedVersion") else unfixed).append(row)
head = ["| Severity | ID | Package | Fixed in | Where |", "|---|---|---|---|---|"]
for title, rows in (("HIGH or CRITICAL with a fix (fails the scan)", fixable),
                    ("HIGH or CRITICAL without a fix (listed, passes)", unfixed)):
    lines += ["", f"**{title}:** {len(rows) or 'none'}"]
    if rows:
        lines += [""] + head + rows
text = "\n".join(lines) + "\n"
open(sys.argv[2], "w").write(text)
print(text)
sys.exit(1 if fixable else 0)
PY
