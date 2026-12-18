# Internal single-artifact release plan

> **For the implementer:** Follow this plan task by task. Keep the internal YAML and generated artifacts outside Git.

**Goal:** Make the internal Zy-Mail release self-contained: a Git-excluded YAML supplies the real product profile and recipient policy during packaging, the platform user bundle contains the generated runtime files, and installation no longer requires a separately distributed private sidecar.

**Architecture:** Read only an allowlisted profile/policy schema from `config/internal-release.yaml`; never copy the source YAML or unrelated environment variables. Generate validated `policies/product-profile.json` and `policies/recipient-policy.json` into the local user bundle and an ignored local staging directory used by `make setup`. Keep npm/source packages sanitized and preserve legacy sidecar discovery only for backward compatibility.

**Tasks:**

- [ ] Add strict internal YAML parsing and generated-config validation tests first.
- [ ] Add release-builder materialization of profile and recipient policy from the ignored YAML.
- [ ] Make installer/provisioning consume embedded generated policy/profile automatically, while retaining existing atomic state and legacy sidecar compatibility.
- [ ] Update Makefile, installer documentation, release notes, and package tests for the single-artifact workflow.
- [ ] Run targeted tests, full verification, internal build, sensitive-content checks, and Git cleanliness checks.
- [ ] Commit the patch release changes and verify the local tag/worktree state.
