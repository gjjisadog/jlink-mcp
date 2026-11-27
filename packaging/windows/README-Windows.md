# Windows x64 离线安装

本包包含 Node.js Windows x64 运行时和已打包的 J-Link MCP 0.8.0（48 个工具）。
安装时无需联网、npm、预装 Node.js 或管理员权限。

## 安装

1. 解压整个 ZIP 文件。
2. 双击 `install.cmd`，安装到当前用户的 `%LOCALAPPDATA%\Programs\jlink-mcp`。
3. 如果电脑已安装 Codex CLI，脚本会注册 `jlink-mcp`。重新打开一个 Codex 对话使用。
4. 如果没有 Codex CLI，将安装目录中 `codex-mcp.toml` 的内容添加到 Codex 的 MCP 配置。
   已有同名配置时应替换原条目，避免重复。

其他 MCP 客户端可以直接启动安装目录的 `run.cmd`；也可以使用生成的 TOML
中列出的 `node.exe` 和 `standalone.js` 绝对路径。

自定义安装目录或跳过自动注册：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -InstallDirectory "D:\Tools\JLink MCP" -SkipCodexRegistration
```

## 调试工具

- 实板调试需要预先安装 Windows 版 SEGGER J-Link 软件及驱动，并连接已供电的目标板。
  本包不含 SEGGER 软件。
- 源码级 GDB 调试需要 `arm-none-eabi-gdb.exe`：将其放入 PATH，或在 MCP 配置中
  通过 `GDB_PATH` 指定绝对路径。
- J-Link 安装目录未自动识别时，通过 `JLINK_INSTALL_DIR` 指定。
- 使用 `set_device` 选择完整芯片名，使用 `check_setup` 检查连接。

## 验证与限制

Windows CI 会验证 PowerShell 5.1 安装、含空格及中文的安装路径、内置运行时启动、
MCP 握手和 48 个工具发现。此验证不连接真实探针。
Windows 实板烧写和 GDB 运行中暂停/复位流程仍需硬件验证；离线打包不改变这些调试逻辑。

升级前请停止正在使用本服务的 MCP 会话，避免覆盖被占用的运行时。
卸载时先从 Codex 移除 `jlink-mcp` 配置，再删除安装目录。

## 许可证

J-Link MCP 基于 https://github.com/Klievan/jlink-mcp ，保留原 MIT 许可证，见 `LICENSE`。
Node.js 及其组件许可证见 `runtime/LICENSE`。
