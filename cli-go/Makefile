# The Go build of termag's CLI. See README.md.
PKG       := github.com/example-org/termag/cli-go/internal/cli
VERSION   ?= $(shell ./version.sh)
LDFLAGS   := -s -w -X $(PKG).Version=$(VERSION)
PLATFORMS := darwin-arm64 darwin-amd64 linux-arm64 linux-amd64

.PHONY: build dist box-dist laptop-dist test vet generate check-generated

# dist/termag for this machine: static, stamped with version.sh's version.
build:
	CGO_ENABLED=0 go build -trimpath -ldflags '$(LDFLAGS)' -o dist/termag ./cmd/termag

# dist/termag-<os>-<arch> for every platform termag supports (no Windows).
dist: $(addprefix dist/termag-,$(PLATFORMS))

dist/termag-%: FORCE
	CGO_ENABLED=0 GOOS=$(word 1,$(subst -, ,$*)) GOARCH=$(word 2,$(subst -, ,$*)) \
	  go build -trimpath -ldflags '$(LDFLAGS)' -o $@ ./cmd/termag

FORCE:

# dist/box/: what a box runs (termag-linux-{arm64,amd64}), with SHA256SUMS and VERSION beside them.
# CI uploads it from each push to main as the Actions artifact termag-cli-go-$(./version.sh --key),
# which deploy/termag-cli-go-install fetches on a box that opted in (docs: README.md, "Box binaries").
box-dist: dist/termag-linux-arm64 dist/termag-linux-amd64
	rm -rf dist/box && mkdir -p dist/box
	cp dist/termag-linux-arm64 dist/termag-linux-amd64 dist/box/
	cd dist/box && { sha256sum termag-linux-arm64 termag-linux-amd64 2>/dev/null || shasum -a 256 termag-linux-arm64 termag-linux-amd64; } > SHA256SUMS
	printf '%s\n' '$(VERSION)' > dist/box/VERSION

# dist/laptop/: what a Mac runs (termag-darwin-{arm64,amd64}), with SHA256SUMS and VERSION beside them.
# CI builds it on macOS, checks it there, and uploads each push to main's as the Actions artifact
# termag-cli-go-darwin-$(./version.sh --key); the orchestrator hands a laptop that opted in a
# download link for it (docs: README.md, "Laptop binaries"). A Linux laptop takes the box binaries.
laptop-dist: dist/termag-darwin-arm64 dist/termag-darwin-amd64
	rm -rf dist/laptop && mkdir -p dist/laptop
	cp dist/termag-darwin-arm64 dist/termag-darwin-amd64 dist/laptop/
	cd dist/laptop && { sha256sum termag-darwin-arm64 termag-darwin-amd64 2>/dev/null || shasum -a 256 termag-darwin-arm64 termag-darwin-amd64; } > SHA256SUMS
	printf '%s\n' '$(VERSION)' > dist/laptop/VERSION

# go test's default 10-minute -timeout is a package's whole run; the parity suites can take
# minutes on a loaded machine.
test:
	go test -timeout 30m ./...

vet:
	go vet ./...

# Rewrites the help and parse fixtures from the spec table (spec.go), which is the source of truth
# for commands' help, options and limits, and ported.txt from the handlers table. Node is not
# involved: the spec is Go's (it was generated from cli/src/args.ts until the inversion), and the
# Node-parity fixtures (testdata/helpers.json, connect.json) are frozen.
generate:
	TERMAG_UPDATE_FIXTURES=1 go test -count=1 -run 'TestHelpMatchesNodeForEveryCommand|TestParserMatchesNode' ./internal/cli
	TERMAG_UPDATE_PORTED=1 go test -count=1 -run '^TestPortedListIsCurrent$$' ./internal/cli

# The fixture tests are part of plain `go test ./...`; this target is the drift check alone.
check-generated:
	go test -count=1 -run 'TestHelpMatchesNodeForEveryCommand|TestParserMatchesNode' ./internal/cli
