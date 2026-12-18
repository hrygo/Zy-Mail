import Darwin
import Foundation

func fail(_ phase: String, _ code: String) -> Never {
    let receipt = ["status": "failed", "phase": phase, "code": code]
    if let json = try? JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys]) {
        FileHandle.standardOutput.write(json)
        FileHandle.standardOutput.write(Data([10]))
    }
    exit(EXIT_FAILURE)
}

func run() -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    guard let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
        fail("lock", "MEGACUBE_LOCK_UNAVAILABLE")
    }
    let lockDirectory = cache.appendingPathComponent("org.zymail.megacube-release", isDirectory: true)
    do {
        try FileManager.default.createDirectory(at: lockDirectory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
    } catch {
        fail("lock", "MEGACUBE_LOCK_UNAVAILABLE")
    }
    let lock = open(lockDirectory.appendingPathComponent("dev.lock").path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard lock >= 0 else { fail("lock", "MEGACUBE_LOCK_UNAVAILABLE") }
    defer { close(lock) }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { fail("lock", "MEGACUBE_RELEASE_BUSY") }

    let host = ProcessInfo.processInfo.environment
    var environment = ["PATH": host["PATH"] ?? "/usr/local/bin:/usr/bin:/bin"]
    if let temp = host["TMPDIR"] { environment["TMPDIR"] = temp }
    let readOnly = args.contains("--verify-only") || args.contains("--read-dev")
    let authenticatedRead = readOnly && args.contains("--authenticated-read")
    if !readOnly || authenticatedRead {
        let variable = authenticatedRead ? "ZYMAIL_MEGACUBE_READER_PASSWORD" : "ZYMAIL_MEGACUBE_PUBLISHER_PASSWORD"
        environment[variable] = host[variable]
    }

    let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("publish.mjs")
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    child.arguments = ["node", script.path] + args
    child.environment = environment
    child.standardInput = FileHandle.nullDevice
    do { try child.run() }
    catch { fail("startup", "MEGACUBE_NODE_START_FAILED") }
    child.waitUntilExit()
    return child.terminationStatus
}

exit(run())
