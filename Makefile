# Makefile -- Coremail Mail Automation
# Supports: OpenAI Codex + Anthropic Claude Code

.DEFAULT_GOAL := help
.DELETE_ON_ERROR:
# .NOTPARALLEL: npm ci and pack must not overlap; install-skill is pure IO
.NOTPARALLEL:

# Allow callers and CI to select an explicit Node/npm toolchain.
NODE ?= node
NPM  ?= npm

# -- ANSI colors -------------------------------------------------------

B    := \033[1m
D    := \033[2m
R    := \033[0m
G    := \033[32m
Y    := \033[33m
C    := \033[36m
RED  := \033[31m

# -- Project variables -------------------------------------------------

PACKAGE_JSON := $(CURDIR)/package.json
DIST_DIR     := $(CURDIR)/dist
RELEASE_DIST_DIR := $(DIST_DIR)
VERSION      := $(shell $(NODE) -e "console.log(require('./package.json').version)" 2>/dev/null || echo "?.?.?")
NAME         := $(shell $(NODE) -e "console.log(require('./package.json').name)" 2>/dev/null || echo "zymail")
TARBALL      := $(RELEASE_DIST_DIR)/$(NAME)-$(VERSION).tgz
INTERNAL_RELEASE_CONFIG := $(CURDIR)/config/internal-release.yaml
SKILL_SRC   := $(CURDIR)/skill
UNAME_S     := $(shell uname -s 2>/dev/null)
AGENTS_DIR  := $(HOME)/.agents/skills/zy-mail
CODEX_DIR   := $(HOME)/.codex/skills/zy-mail
CLAUDE_DIR  := $(HOME)/.claude/skills/zy-mail
HERMES_DIR  := $(HOME)/.hermes/skills/zy-mail
OPENCLAW_DIR := $(HOME)/.openclaw/skills/zy-mail
WORKBUDDY_DIR := $(HOME)/.workbuddy/skills/zy-mail

# Keepalive & WebUI
KEEPALIVE_LNAME := com.zymail.keepalive
STABLE_BIN   := $(HOME)/.local/bin/zy-mail
ZYMAIL_HOME  := $(HOME)/.zymail
MINIMAL_PATH := /usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin:$(HOME)/.local/bin

# -- .PHONY (consolidated) ---------------------------------------------

.PHONY: help \
        check-node install install-skill install-cli install-playwright dev-link setup dev-setup \
        webui webui-install webui-uninstall keepalive-install keepalive-uninstall \
        services-install services-uninstall \
        pack dist dist-offline check check-imports verify test clean uninstall \
        _preflight _guard-node-modules _ensure-release-package _require-internal-release-config

# -- Help (self-documenting, grouped via ### markers) ------------------

help: ## Show this help message
	@printf "\n  $(B)$(C)%s$(R) $(D)v%s$(R)\n" "$(NAME)" "$(VERSION)"
	@printf "  $(D)%s$(R)\n\n" "make <target>"
	@grep -E '^### |^[a-zA-Z_][a-zA-Z0-9_-]*:.*?## ' $(MAKEFILE_LIST) | \
	grep -v '^help:' | \
	awk '/^### / { \
	    g = substr($$0, 5); \
	    if (n++) printf "\n"; \
	    printf "  $(B)%s$(R) $(D)──────────────────────────────────$(R)\n", g; \
	    next \
	} \
	{ \
	    idx = index($$0, ":"); \
	    name = substr($$0, 1, idx - 1); \
	    idx = index($$0, "## "); \
	    desc = substr($$0, idx + 3); \
	    printf "  $(G)%-22s$(R) %s\n", name, desc \
	}'
	@printf "\n"

# -- Preflight (internal) ----------------------------------------------

_preflight:
	@ERR=0; \
	if ! command -v "$(NODE)" >/dev/null 2>&1; then \
		printf "  $(RED)✗$(R) node          $(RED)%s$(R)\n" "required — https://nodejs.org"; ERR=1; \
	else printf "  $(G)●$(R) node          $(D)%s$(R)\n" "$$($(NODE) -v)"; fi; \
	if ! command -v "$(NPM)" >/dev/null 2>&1; then \
		printf "  $(RED)✗$(R) npm          $(RED)%s$(R)\n" "required — bundled with Node.js"; ERR=1; \
	else printf "  $(G)●$(R) npm          $(D)%s$(R)\n" "$$($(NPM) -v)"; fi; \
	if [ ! -f "$(PACKAGE_JSON)" ]; then \
		printf "  $(RED)✗$(R) package.json $(RED)%s$(R)\n" "missing — run from project root"; ERR=1; fi; \
	if [ "$$ERR" = "1" ]; then echo ""; exit 1; fi

_guard-node-modules:
	@test -d "$(CURDIR)/node_modules" || { printf "  $(RED)✗$(R) %s\n" "node_modules/ missing — run 'make install' first"; exit 1; }

_require-internal-release-config:
	@test -f "$(INTERNAL_RELEASE_CONFIG)" || { printf "  $(RED)✗$(R) internal release config missing: %s\n" "$(INTERNAL_RELEASE_CONFIG)"; exit 1; }

### Setup & Installation

check-node: ## Verify Node version meets node:sqlite floor (≥22.16.0); recommend Node 24 LTS
	@$(NODE) scripts/check-node.js --check

install: _preflight check-node ## Install npm dependencies from package-lock.json
	@printf "  $(B)$(C)▸$(R) $(B)%s$(R)\n" "Installing dependencies..."
	@OUT=$$($(NPM) ci 2>&1); RC=$$?; \
	if [ $$RC -eq 0 ]; then \
		PKGS=$$(echo "$$OUT" | grep -oE 'added [0-9]+ packages' | head -1); \
		printf "    $(G)●$(R) $(D)%s$(R)\n" "$${PKGS:-done}"; \
	else printf "    $(RED)✗$(R) npm ci failed\n%s\n" "$$OUT"; exit 1; fi

install-skill: ## Register the zy-mail skill for supported agent clients
	@printf "  $(B)$(C)%s$(R) $(B)%s$(R)\n" "Registering skills..."
	@$(NODE) scripts/install-skill.js

_ensure-release-package:
	@if [ -f "$(TARBALL)" ]; then \
		printf "    $(G)●$(R) release package  $(D)%s$(R)\n" "$(TARBALL)"; \
	else \
		printf "    $(Y)↳$(R) release package missing; building it now\n"; \
		$(MAKE) dist; \
	fi

install-cli: _preflight _ensure-release-package ## Install the global npm CLI package (setup uses the shared installer)
	@printf "  $(B)$(C)%s$(R) $(B)%s$(R)\n" "Installing CLI from tarball..."
	@printf "    $(D)%s$(R)\n" "$(TARBALL) → npm install -g --force"
	@OUT=$$($(NPM) install -g --force "$(TARBALL)" 2>&1); RC=$$?; \
	if [ $$RC -ne 0 ]; then printf "    $(RED)✗$(R) npm install failed\n%s\n" "$$OUT"; exit $$RC; fi; \
	BIN=$$(command -v zy-mail 2>/dev/null); \
	if [ -z "$$BIN" ] || ! "$$BIN" --version | grep -q "$(VERSION)"; then \
		printf "    $(RED)✗$(R) zy-mail verification failed\n"; exit 1; fi; \
	printf "    $(G)%s$(R) zy-mail  $(D)%s$(R)\n" "●" "$$BIN"

dev-link: ## Dev: symlink zy-mail (edits live-reload)
	@$(NPM) link --silent
	@printf "    $(G)%s$(R) zy-mail  $(D)%s$(R)\n" "$$(command -v zy-mail 2>/dev/null)"

install-playwright: ## Install Playwright + Chromium (for zy-mail login)
	@printf "  $(B)$(C)▸$(R) $(B)%s$(R)\n" "Installing Playwright + Chromium..."
	@$(NODE) -e "require('playwright')" 2>/dev/null || { printf "    $(RED)✗$(R) Playwright dependency missing — run 'make install' first\n"; exit 1; }
	@if $(NODE) -e "const { chromium } = require('playwright'); chromium.launch({ headless: true }).then(async (browser) => { await browser.close(); }).catch((error) => { console.error(error.message); process.exit(1); });" 2>/dev/null; then \
		printf "    $(G)●$(R) %s\n" "Chromium ready (already installed)"; \
	else \
		printf "    $(D)%s$(R)\n" "Downloading Chromium binary..."; \
		OUT=$$(PLAYWRIGHT_DOWNLOAD_HOST=$${PLAYWRIGHT_DOWNLOAD_HOST:-https://npmmirror.com/mirrors/playwright} $(NPM) exec -- playwright install chromium 2>&1); RC=$$?; \
		if [ $$RC -ne 0 ]; then printf "    $(RED)✗$(R) Chromium installation failed\n%s\n" "$$OUT"; exit $$RC; fi; \
		if ! $(NODE) -e "const { chromium } = require('playwright'); chromium.launch({ headless: true }).then(async (browser) => { await browser.close(); }).catch((error) => { console.error(error.message); process.exit(1); });"; then \
			printf "    $(RED)✗$(R) %s\n" "Chromium downloaded but could not launch"; \
			printf "    $(Y)↳$(R) Linux dependencies: npx playwright install-deps chromium\n"; exit 1; fi; \
		printf "    $(G)●$(R) %s\n" "Chromium launch verified"; \
	fi

setup: dist ## Build the release and refresh the versioned CLI, Skill, and WebUI service
	@./install.sh --package "$(TARBALL)" --force --no-open

dev-setup: check-node install install-skill dev-link install-playwright ## Developer setup without production service registration

### Services (WebUI & Keepalive)

webui: ## Start local WebUI on default port (12345)
	@zy-mail webui

webui-install: keepalive-uninstall ## Install resident WebUI sync service and require a healthy endpoint
	@printf "  $(B)$(C)▸$(R) $(B)%s$(R)\n" "Installing WebUI service..."
	@test -x "$(STABLE_BIN)" || { printf "    $(RED)✗$(R) stable zy-mail wrapper missing: %s\n" "$(STABLE_BIN)"; exit 1; }
	@$(NODE) scripts/install-service.js

webui-uninstall: ## Remove OS WebUI background service
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Removing WebUI service..."
	@$(NODE) scripts/install-service.js --remove

keepalive-install: ## Install legacy standalone keepalive fallback (normally unnecessary)
	@printf "  $(B)$(C)▸$(R) $(B)%s$(R)\n" "Installing keepalive..."
	@test -x "$(STABLE_BIN)" || { printf "    $(RED)✗$(R) stable zy-mail wrapper missing: %s\n" "$(STABLE_BIN)"; exit 1; }
ifeq ($(UNAME_S),Darwin)
	@printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>$(KEEPALIVE_LNAME)</string><key>ProgramArguments</key><array><string>$(STABLE_BIN)</string><string>keepalive</string></array><key>WorkingDirectory</key><string>$(HOME)</string><key>EnvironmentVariables</key><dict><key>PATH</key><string>$(MINIMAL_PATH)</string><key>HOME</key><string>$(HOME)</string><key>TZ</key><string>Asia/Shanghai</string></dict><key>StartInterval</key><integer>60</integer><key>StandardOutPath</key><string>$(ZYMAIL_HOME)/data/keepalive.log</string><key>StandardErrorPath</key><string>$(ZYMAIL_HOME)/data/keepalive.log</string></dict></plist>\n' \
		> $(HOME)/Library/LaunchAgents/$(KEEPALIVE_LNAME).plist
		@launchctl bootout gui/$$(id -u)/$(KEEPALIVE_LNAME) 2>/dev/null || true
		@for attempt in 1 2 3 4 5 6 7 8 9 10; do \
			if ! launchctl print gui/$$(id -u)/$(KEEPALIVE_LNAME) >/dev/null 2>&1; then break; fi; \
			sleep 0.2; \
		done; \
		if launchctl print gui/$$(id -u)/$(KEEPALIVE_LNAME) >/dev/null 2>&1; then \
			printf "    $(RED)✗$(R) launchd service did not finish unloading: %s\n" "$(KEEPALIVE_LNAME)"; \
			exit 1; \
		fi
		@launchctl bootstrap gui/$$(id -u) $(HOME)/Library/LaunchAgents/$(KEEPALIVE_LNAME).plist
	@printf "    $(G)●$(R) launchd  $(D)%s$(R)\n" "$(KEEPALIVE_LNAME) — every 60s"
else ifeq ($(UNAME_S),Linux)
	@(crontab -l 2>/dev/null | grep -v 'session-keepalive' | grep -v 'zy-mail keepalive'; \
	echo "* * * * * $(STABLE_BIN) keepalive >> ~/.zymail/data/keepalive.log 2>&1") \
			 | crontab -
	@printf "    $(G)●$(R) crontab  $(D)%s$(R)\n" "every minute"
endif

keepalive-uninstall: ## Remove OS session keepalive
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Removing keepalive..."
ifeq ($(UNAME_S),Darwin)
	@launchctl bootout gui/$$(id -u)/$(KEEPALIVE_LNAME) 2>/dev/null || true
	@rm -f $(HOME)/Library/LaunchAgents/$(KEEPALIVE_LNAME).plist
	@printf "    $(G)●$(R) %s\n" "launchd agent removed"
else ifeq ($(UNAME_S),Linux)
	@(crontab -l 2>/dev/null | grep -v 'session-keepalive' | grep -v 'zy-mail keepalive') | crontab -
	@printf "    $(G)●$(R) %s\n" "crontab entry removed"
endif

services-install: webui-install ## Install unified WebUI sync and session maintenance service

services-uninstall: webui-uninstall keepalive-uninstall ## Remove both independent WebUI and session keepalive services

### Build & Verification

pack: dist ## Alias for the verified release build

dist: _require-internal-release-config check ## Verify and build the complete internal release from the ignored YAML config
	@$(NODE) scripts/build-release.js --skip-verify

dist-offline: _preflight check-node ## Build a self-contained offline runtime bundle and embed it in the local plugin tarball (no publishing, no registry at install time)
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Building offline runtime bundle..."
	@$(NODE) scripts/build-offline-bundle.mjs --bundle
	@printf "    $(G)●$(R) offline artifacts  $(D)%s/offline$(R)\n" "$(DIST_DIR)"

dist-chromium: _preflight check-node ## Build the OPTIONAL Chromium offline bundle for this platform (kept out of the main release archive)
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Building optional Chromium offline bundle..."
	@$(NODE) scripts/build-chromium-offline.mjs
	@printf "    $(G)●$(R) optional bundle  $(D)chromium-bundles/$(R)\n"

verify: check ## Alias for the complete verification gate

check: _preflight check-node _guard-node-modules ## Run full verification gate (imports, tests, WebUI build)
	@$(NPM) run verify

check-imports: _preflight check-node _guard-node-modules
	@$(NPM) run check:imports

test: _preflight check-node _guard-node-modules ## Run test suite
	@$(NPM) test

### Housekeeping

clean: ## Remove node_modules and dist/
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Cleaning..."
	@rm -rf node_modules 2>/dev/null && printf "    $(G)●$(R) %s\n" "node_modules/ removed" || true
	@rm -rf dist 2>/dev/null && printf "    $(G)●$(R) %s\n" "dist/ removed" || true

uninstall: services-uninstall ## Remove global CLI + skills + services + local files
	@printf "  $(B)$(Y)▸$(R) $(B)%s$(R)\n" "Uninstalling..."
	@$(NPM) uninstall -g $(NAME) 2>/dev/null || true
	@printf "    $(G)●$(R) %s\n" "global npm package removed"
	@rm -rf $(AGENTS_DIR)
	@for d in $(CODEX_DIR) $(CLAUDE_DIR) $(HERMES_DIR) $(OPENCLAW_DIR) $(WORKBUDDY_DIR); do rm -rf "$$d"; done
	@printf "    $(G)●$(R) %s\n" "skill removed (agents dir + symlinks)"
	@rm -rf node_modules 2>/dev/null && printf "    $(G)●$(R) %s\n" "node_modules/ removed" || true
	@rm -rf dist 2>/dev/null && printf "    $(G)●$(R) %s\n" "dist/ removed" || true
