# Use bash syntax, mitigates dash's printf on Debian
SHELL:=/usr/bin/env bash
export TOP:=$(shell dirname "$(abspath $(lastword $(MAKEFILE_LIST)))")
name:=$(shell basename "$(TOP)")
VERSION ?= $$(node -p 'require("./package.json").version' 2>/dev/null)
# The pi installation `make link` points node_modules at.
PI_HOME ?= $(HOME)/.pi/agent/install
PI_VER ?= $$(cat "$(PI_HOME)/current-version" 2>/dev/null)
# The pi packages the extension and the tests import.
PI_PKGS := pi-coding-agent pi-tui pi-ai pi-agent-core pi-telemetry
# A real model for `make compact-check`; halogen-check is the free, local one.
MODEL ?=
ARGS ?=
HALOGEN := halogen-flash-server/halogen-qwen3.8-flash-next


.PHONY: help
help:
	@echo
	@echo "▍Help"
	@echo "▀▀▀▀▀▀"
	@echo
	@echo "Available targets:"
	@echo "    setup:              init the mock_llm submodule and npm install the dev dependencies"
	@echo "    link:               point node_modules at the installed pi instead (optional: PI_VER=X.Y.Z)"
	@echo
	@echo "    test:               run the tests (node --test; the mock tests need python3 with aiohttp, msgspec)"
	@echo "    typecheck:          tsc --noEmit over the extension sources"
	@echo "    check:              typecheck + test + trail check (the branch against the team's learnings)"
	@echo "    verify-matrix:      test in Fedora 45 containers: pi 1.7.0/1.8.0 on Node 22/24 (podman)"
	@echo
	@echo "    compact-check:      forced /compact on a real model through pi (required: MODEL=provider/id,"
	@echo "                        optional: ARGS=...), PAID unless ARGS has --mock or --local"
	@echo "    halogen-check:      compact-check on $(HALOGEN), cut at pi's point"
	@echo "                        and again with summarize_kept, for docs/measurements.md's figures"
	@echo
	@echo "    graph:              refresh the trail graph (.trail/cache/) after big code changes"
	@echo
	@echo "    pack:               build the npm tarball and show what it ships"
	@echo "    publish:            publish to npm (requires: a token that bypasses 2FA)"
	@echo "    release:            bump, commit and tag a release (required: V=X.Y.Z), e.g. make V=0.1.1 release"
	@echo
	@echo "    clean:              clean the build tree"
	@echo "    distclean (dc):     clean everything (even node_modules)"
	@echo
	@printf "Makefile debug info:\n\t- name=%q\n\t- VERSION=%q\n\t- node=%q\n\t- pi=%q\n\t- PI_VER=%q\n\n" \
		"$(name)" "$(VERSION)" "$$(node --version 2>/dev/null)" "$$(pi --version 2>/dev/null)" "$(PI_VER)"


.PHONY: setup
setup:
	git submodule update --init
	npm install --ignore-scripts


.PHONY: link
link:
	@[ -n "$(PI_VER)" ] || { echo "Error: no pi version in $(PI_HOME)/current-version; set PI_VER=X.Y.Z"; exit 1; }
	@[ -d "$(PI_HOME)/releases/$(PI_VER)/node_modules/@earendil-works" ] || \
		{ echo "Error: pi $(PI_VER) is not installed in $(PI_HOME)/releases/"; exit 1; }
	mkdir -p node_modules/@earendil-works
	for pkg in $(PI_PKGS); do \
		ln -sfn "$(PI_HOME)/releases/$(PI_VER)/node_modules/@earendil-works/$$pkg" "node_modules/@earendil-works/$$pkg"; \
	done


.PHONY: test
test:
	node --test tests/*.test.ts


.PHONY: typecheck
typecheck:
	npx tsc --noEmit


.PHONY: check
check: typecheck test
	trail check


.PHONY: verify-matrix
verify-matrix:
	tools/verify-matrix.sh


.PHONY: compact-check
compact-check:
	@[ -n "$(MODEL)" ] || { echo "Error: MODEL is not set.  Usage: make MODEL=provider/id [ARGS=...] compact-check"; exit 1; }
	python3 -I tools/paid-compact-check.py "$(MODEL)" $(ARGS)


.PHONY: halogen-check
halogen-check:
	python3 -I tools/paid-compact-check.py "$(HALOGEN)" --local --turns --files 3 --thinking low
	python3 -I tools/paid-compact-check.py "$(HALOGEN)" --local --turns --files 3 --thinking low \
		--settings '{"summarize_kept": true}'


.PHONY: graph
graph:
	trail build


.PHONY: pack
pack:
	npm pack --dry-run


.PHONY: publish
publish:
	npm publish


.PHONY: release
release:
	@[ -n "$(V)" ] || { echo "Error: V is not set.  Usage: make V=X.Y.Z release"; exit 1; }
	@[ -z "$$(git status --porcelain)" ] || { echo "Error: the working tree is dirty; commit or stash first."; exit 1; }
	npm version "$(V)"
	@echo "Tagged v$(V). Push with: git push origin master --follow-tags"


.PHONY: clean
clean:
	find . -depth -type d \( -name '__pycache__' -o -name '.pytest_cache' \) \
		-not -path './.git/*' -not -path './node_modules/*' -not -path './tests/mock_llm/*' \
		-exec rm -rf {} +
	find . -depth -type f \( -name '*.pyc' -o -name '*.pyo' \) \
		-not -path './.git/*' -not -path './node_modules/*' -not -path './tests/mock_llm/*' \
		-exec rm -f {} +


.PHONY: distclean
distclean: clean
	# node_modules holds only links when it came from `make link`; rm does not follow them.
	rm -rf node_modules


.PHONY: dc
dc: distclean
