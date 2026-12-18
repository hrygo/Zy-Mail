import { execFileSync } from "node:child_process";

/**
 * Windows Credential Manager backend via PowerShell P/Invoke (Advapi32 CredReadW / CredWriteW).
 *
 * Security guarantees:
 * - Passwords are NEVER embedded in PowerShell script text or CLI parameters.
 * - Passwords are piped into PowerShell via standard input.
 * - Allocated unmanaged Unicode memory is zeroed out before freeing.
 */

const P_INVOKE_TYPE_DEF = `
using System;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
}

public class WinCred {
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredWriteW(ref CREDENTIAL userCredential, uint flags);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredReadW(string target, uint type, uint reserved, out IntPtr cred);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr cred);
}
`.trim();

function windowsCredentialError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

export function readWindowsCredential(service, account, exec = execFileSync) {
  const target = `${service}:${account}`;
  const escapedTarget = target.replace(/'/g, "''");

  const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
${P_INVOKE_TYPE_DEF}
'@
$ptr = [IntPtr]::Zero
if (-not [WinCred]::CredReadW('${escapedTarget}', 1, 0, [ref]$ptr)) { exit 2 }
try {
  $ps = [IntPtr]::Size
  $blobSizeOff = 16 + 2 * $ps
  $blobSize = [Runtime.InteropServices.Marshal]::ReadInt32($ptr, $blobSizeOff)
  $blobOff = $blobSizeOff + 4
  if ($blobOff % $ps -ne 0) { $blobOff += $ps - ($blobOff % $ps) }
  $blobPtr = [Runtime.InteropServices.Marshal]::ReadIntPtr($ptr, $blobOff)
  [Runtime.InteropServices.Marshal]::PtrToStringUni($blobPtr, $blobSize / 2)
} finally {
  if ($ptr -ne [IntPtr]::Zero) { [WinCred]::CredFree($ptr) }
}
`.trim();

  try {
    return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf-8",
      timeout: 10000,
    }).trim();
  } catch (e) {
    if (e.code === "ENOENT") {
      throw windowsCredentialError("WINDOWS_POWERSHELL_MISSING", "PowerShell is not available in PATH; ensure Windows PowerShell is installed.");
    }
    if (e.code === "ETIMEDOUT" || e.killed) {
      throw windowsCredentialError("WINDOWS_CREDENTIAL_TIMEOUT", "Windows Credential Manager did not respond before the timeout.");
    }
    if (e.status === 2) {
      throw windowsCredentialError("WINDOWS_CREDENTIALS_MISSING", "No credential is stored in Windows Credential Manager.");
    }
    throw windowsCredentialError("WINDOWS_CREDENTIAL_BACKEND_FAILED", "Windows Credential Manager read failed.");
  }
}

export function writeWindowsCredential(service, account, password, exec = execFileSync) {
  if (typeof password !== "string" || !password) {
    throw new Error("Password must be a non-empty string");
  }

  const target = `${service}:${account}`;
  const escapedTarget = target.replace(/'/g, "''");
  const escapedAccount = account.replace(/'/g, "''");

  const ps = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$password = [Console]::In.ReadLine()
if ($password -eq $null) { exit 1 }

Add-Type -TypeDefinition @'
${P_INVOKE_TYPE_DEF}
'@

$blob = [System.Runtime.InteropServices.Marshal]::StringToCoTaskMemUni($password)
try {
    $bytes = [System.Text.Encoding]::Unicode.GetBytes($password)
    $cred = New-Object CREDENTIAL
    $cred.Flags = 0
    $cred.Type = 1 # CRED_TYPE_GENERIC
    $cred.TargetName = '${escapedTarget}'
    $cred.CredentialBlobSize = [uint32]$bytes.Length
    $cred.CredentialBlob = $blob
    $cred.Persist = 2 # CRED_PERSIST_LOCAL_MACHINE
    $cred.UserName = '${escapedAccount}'

    $ok = [WinCred]::CredWriteW([ref]$cred, 0)
    if (-not $ok) { exit 1 }
} finally {
    if ($blob -ne [IntPtr]::Zero) {
        $zeros = New-Object byte[] ($password.Length * 2)
        [System.Runtime.InteropServices.Marshal]::Copy($zeros, 0, $blob, $zeros.Length)
        [System.Runtime.InteropServices.Marshal]::FreeCoTaskMem($blob)
    }
}
`.trim();

  try {
    exec(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", ps],
      {
        input: password + "\n",
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 15000,
      },
    );
  } catch (e) {
    if (e.code === "ENOENT") {
      throw windowsCredentialError("WINDOWS_POWERSHELL_MISSING", "PowerShell is not available in PATH.");
    }
    if (e.code === "ETIMEDOUT" || e.killed) {
      throw windowsCredentialError("WINDOWS_CREDENTIAL_TIMEOUT", "Windows Credential Manager did not respond before the timeout.");
    }
    throw windowsCredentialError("WINDOWS_CREDENTIAL_WRITE_FAILED", "Failed to save credential to Windows Credential Manager.");
  }
}
