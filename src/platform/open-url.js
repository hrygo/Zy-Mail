import { spawn } from "node:child_process";

function commandFor(platform) {
  if (platform === "darwin") return { command: "open", args: (url) => [url] };
  if (platform === "win32") return { command: "cmd.exe", args: (url) => ["/c", "start", "", url] };
  return { command: "xdg-open", args: (url) => [url] };
}

export function openUrl(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const parsed = new URL(String(url));
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error("OPEN_URL_REJECTED: only localhost HTTP URLs may be opened automatically");
  }
  const spec = commandFor(platform);
  const args = spec.args(parsed.toString());
  const child = spawnImpl(spec.command, args, { detached: true, stdio: "ignore" });
  child?.on?.("error", () => {});
  child?.unref?.();
  return { command: spec.command, args };
}
