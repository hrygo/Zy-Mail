/**
 * The legacy npm-release-channel installers (`install.sh` / `setup.ps1`) were
 * retired together with the npm release pipeline. The managed online-update
 * entry still calls this function, so it fails with an explicit retired code
 * rather than spawning an installer entry that no longer ships.
 */
export async function runVerifiedInstaller() {
  throw Object.assign(new Error("The legacy release-channel installer was retired; managed updates are unavailable."), {
    code: "UPDATE_LEGACY_INSTALLER_RETIRED",
  });
}
