import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { readKeychain, writeKeychain } from "../src/auth/credential-backends/macos.js";
import { readSecretService, writeSecretService } from "../src/auth/credential-backends/linux.js";
import { readWindowsCredential, writeWindowsCredential } from "../src/auth/credential-backends/windows.js";
import { askSecret } from "../src/auth/secret-prompt.js";
import { getPassword } from "../src/auth/credentials.js";
import { config } from "../src/config.js";

describe("Credential Backends & Security (Subproject B)", () => {
  describe("macOS Keychain backend", () => {
    it("reads password using security CLI with exact service and account", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "my_secret_pw\n";
      };

      const pw = readKeychain("zymail_service", "zymail_account", fakeExec);
      assert.equal(pw, "my_secret_pw");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "security");
      assert.deepEqual(calls[0].args, [
        "find-generic-password",
        "-s",
        "zymail_service",
        "-a",
        "zymail_account",
        "-w",
      ]);
    });

    it("writes password via stdin and -U in-place update, never exposing password in argv", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "";
      };

      const secret = "TopSecretP@ssword123!";
      writeKeychain("zymail_service", "zymail_account", secret, fakeExec);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "security");
      assert.deepEqual(calls[0].args, [
        "add-generic-password",
        "-U",
        "-s",
        "zymail_service",
        "-a",
        "zymail_account",
        "-w",
      ]);
      // Verify password is NOT in argv
      assert.ok(!calls[0].args.includes(secret), "Password must not appear in argv");
      // Verify password is fed into stdin with double newline for confirmation
      assert.equal(calls[0].opts.input, `${secret}\n${secret}\n`);
      // macOS security prompts via the controlling TTY when -w has no argv value.
      // The child must be detached so the piped secret is consumed instead.
      assert.equal(calls[0].opts.detached, true);
    });

    it("fails with clear message on ENOENT", () => {
      const fakeExec = () => {
        const err = new Error("not found");
        err.code = "ENOENT";
        throw err;
      };

      assert.throws(() => readKeychain("s", "a", fakeExec), /not found in PATH/);
      assert.throws(() => writeKeychain("s", "a", "pw", fakeExec), /not found in PATH/);
    });
  });

  describe("Linux Secret Service backend", () => {
    it("reads password using secret-tool lookup", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "linux_pw\n";
      };

      const pw = readSecretService("zymail", "user@example.invalid", fakeExec);
      assert.equal(pw, "linux_pw");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "secret-tool");
      assert.deepEqual(calls[0].args, ["lookup", "service", "zymail", "account", "user@example.invalid"]);
    });

    it("writes password via stdin without password in argv", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "";
      };

      const secret = "LinuxSecret456!";
      writeSecretService("zymail", "user@example.invalid", secret, fakeExec);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "secret-tool");
      assert.deepEqual(calls[0].args, [
        "store",
        "--label",
        "zymail",
        "service",
        "zymail",
        "account",
        "user@example.invalid",
      ]);
      assert.ok(!calls[0].args.includes(secret), "Password must not appear in argv");
      assert.equal(calls[0].opts.input, `${secret}\n`);
    });
  });

  describe("Windows Credential Manager backend", () => {
    it("reads password via PowerShell CredReadW P/Invoke", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "win_pw\r\n";
      };

      const pw = readWindowsCredential("zymail", "user@example.invalid", fakeExec);
      assert.equal(pw, "win_pw");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "powershell.exe");
      assert.ok(calls[0].args.includes("-Command"));
      const script = calls[0].args[calls[0].args.indexOf("-Command") + 1];
      assert.match(script, /CredReadW/);
      assert.match(script, /zymail:user@example\.invalid/);
    });

    it("distinguishes missing PowerShell, missing credentials, and backend failures", () => {
      const missingPowerShell = () => {
        const error = new Error("spawn powershell.exe ENOENT");
        error.code = "ENOENT";
        throw error;
      };
      assert.throws(
        () => readWindowsCredential("zymail", "user@example.invalid", missingPowerShell),
        /WINDOWS_POWERSHELL_MISSING/,
      );

      const missingCredential = () => {
        const error = new Error("CredReadW returned false");
        error.status = 2;
        throw error;
      };
      assert.throws(
        () => readWindowsCredential("zymail", "user@example.invalid", missingCredential),
        /WINDOWS_CREDENTIALS_MISSING/,
      );

      const backendFailure = () => {
        const error = new Error("Add-Type failed");
        error.status = 1;
        throw error;
      };
      assert.throws(
        () => readWindowsCredential("zymail", "user@example.invalid", backendFailure),
        /WINDOWS_CREDENTIAL_BACKEND_FAILED/,
      );
    });

    it("writes password via stdin and CredWriteW P/Invoke, clearing memory in finally", () => {
      const calls = [];
      const fakeExec = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return "";
      };

      const secret = "WindowsSecret789!";
      writeWindowsCredential("zymail", "user@example.invalid", secret, fakeExec);

      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, "powershell.exe");
      const script = calls[0].args[calls[0].args.indexOf("-Command") + 1];
      // Password must NEVER be in script text or argv
      assert.ok(!script.includes(secret), "Password must not appear in PowerShell script");
      assert.match(script, /CredWriteW/);
      assert.match(script, /\[Console\]::In\.ReadLine\(\)/);
      assert.match(script, /FreeCoTaskMem/);
      // Password passed via stdin
      assert.equal(calls[0].opts.input, `${secret}\n`);
    });
  });

  describe("Secret Prompt (askSecret)", () => {
    it("rejects interactive entry in non-TTY environments", async () => {
      const fakeInput = new EventEmitter();
      fakeInput.isTTY = false;
      const fakeOutput = { write: () => {} };
      fakeOutput.isTTY = false;

      await assert.rejects(
        () => askSecret("Password: ", { input: fakeInput, output: fakeOutput }),
        /non-TTY environments/
      );
    });

    it("masks input with '*' and returns entered secret in TTY", async () => {
      const fakeInput = new EventEmitter();
      fakeInput.isTTY = true;
      fakeInput.setRawMode = () => {};
      fakeInput.resume = () => {};
      fakeInput.pause = () => {};

      let written = "";
      const fakeOutput = {
        isTTY: true,
        write: (str) => {
          written += str;
        },
      };

      const promise = askSecret("Password: ", { input: fakeInput, output: fakeOutput });

      // Type "a", "b", "c", backspace, "d", Enter
      fakeInput.emit("data", Buffer.from("a"));
      fakeInput.emit("data", Buffer.from("b"));
      fakeInput.emit("data", Buffer.from("c"));
      fakeInput.emit("data", Buffer.from("\u007f")); // backspace
      fakeInput.emit("data", Buffer.from("d"));
      fakeInput.emit("data", Buffer.from("\n")); // Enter

      const result = await promise;
      assert.equal(result, "abd");
      assert.match(written, /Password: /);
      assert.match(written, /\*\*\*/); // masked echo
    });

    it("handles Ctrl+C cancellation cleanly in TTY", async () => {
      const fakeInput = new EventEmitter();
      fakeInput.isTTY = true;
      fakeInput.setRawMode = () => {};
      fakeInput.resume = () => {};
      fakeInput.pause = () => {};

      const fakeOutput = { isTTY: true, write: () => {} };

      const promise = askSecret("Password: ", { input: fakeInput, output: fakeOutput });
      fakeInput.emit("data", Buffer.from("\u0003")); // Ctrl+C

      await assert.rejects(promise, { code: "USER_CANCEL" });
    });
  });

  describe("Credentials Facade Fallbacks", () => {
    it("reads password from env var when method=env", () => {
      const origCred = config._raw.credentials;
      const origEnv = process.env.EMAIL_PASSWORD;
      try {
        config._raw.credentials = { method: "env" };
        process.env.EMAIL_PASSWORD = "env_password_test";
        assert.equal(getPassword(), "env_password_test");
      } finally {
        config._raw.credentials = origCred;
        process.env.EMAIL_PASSWORD = origEnv;
      }
    });

    it("reads password from file when method=file", () => {
      const origCred = config._raw.credentials;
      const tmpDir = mkdtempSync(join(tmpdir(), "zymail-pw-test-"));
      const pwFile = join(tmpDir, "password.txt");
      try {
        writeFileSync(pwFile, "file_password_test\n", "utf8");
        config._raw.credentials = { method: "file", path: pwFile };
        assert.equal(getPassword(), "file_password_test");
      } finally {
        config._raw.credentials = origCred;
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
