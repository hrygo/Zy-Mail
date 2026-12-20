# Windows AllSigned 安装与服务脚本（已退役）

本目录中的 PowerShell 服务模板随旧安装脚本（`install.sh` / `setup.ps1`）与常驻 WebUI 服务一并退役。当前 Windows 安装由 GitHub Release 的原生 NSIS 安装包完成，不再部署 PowerShell 服务脚本，也不再支持 AllSigned 脚本签名选项。

首期 Windows 安装包未签名：用户核对 `SHA256SUMS` 后，按 SmartScreen「更多信息 → 仍要运行」放行。见 [INSTALL.md](../../docs/INSTALL.md)。
