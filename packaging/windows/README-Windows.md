# Windows x64 离线安装

本包包含 Node.js Windows x64 运行时和已打包的 J-Link MCP（55 个工具）。
安装时无需联网、npm、预装 Node.js 或管理员权限。

## 安装

1. 安装 SEGGER J-Link 软件并解压整个 MCP ZIP 文件。
2. 双击 `install.cmd`，安装到当前用户的 `%LOCALAPPDATA%\Programs\jlink-mcp`。
   安装器在常用 SEGGER 目录和 PATH 中查找 `JLink.exe` 与 `JLinkGDBServerCL.exe`。
   找到多个版本时会在终端列出目录，请用 `-JLinkInstallDir` 指定一个版本。
3. 如果电脑已安装 Codex CLI，脚本会注册 `jlink-mcp`。重新打开一个 Codex 对话使用。
4. 如果没有 Codex CLI，将安装目录中 `codex-mcp.toml` 的内容添加到 Codex 的 MCP 配置。
   已有同名配置时应替换原条目，避免重复。

其他 MCP 客户端可以运行安装目录中的 `run.cmd`，也可以按生成的 TOML 用
`node.exe` 启动 `start.cjs`。两种方式都使用安装时选定的 J-Link 目录。
更换版本后，重新运行安装器更新目录。

显式指定 J-Link 目录：

```powershell
.\install.cmd -JLinkInstallDir "C:\Program Files\SEGGER\JLink_V960"
```

自定义 MCP 安装目录并跳过自动注册：

```powershell
.\install.cmd -InstallDirectory "D:\Tools\JLink MCP" -JLinkInstallDir "C:\Program Files\SEGGER\JLink_V960" -SkipCodexRegistration
```

## 调试工具

- 实板调试需要预先安装 Windows 版 SEGGER J-Link 软件及驱动，并连接已供电的目标板。
  本包不含 SEGGER 软件。
- 源码级 GDB 调试需要 `arm-none-eabi-gdb.exe`：将其放入 PATH，或在 MCP 配置中
  通过 `GDB_PATH` 指定绝对路径。
- 使用 `check_setup` 查看 MCP 使用的 J-Link 安装目录。
- 使用 `search_devices` 查找与芯片丝印匹配的完整型号，再用 `set_device` 设置。
  型号校验失败会直接返回到 MCP，并列出当前版本中找到的同系列候选。

## 验证与限制

Windows CI 覆盖 PowerShell 5.1 安装、多版本选择、含空格及中文的路径、
Codex 注册和 MCP 启动。Windows 实板烧写和 GDB 调试仍需硬件验证。

升级前请停止正在使用本服务的 MCP 会话，避免覆盖被占用的运行时。
卸载时先从 Codex 移除 `jlink-mcp` 配置，再删除安装目录。

## 许可证

J-Link MCP 基于 https://github.com/Klievan/jlink-mcp ，保留原 MIT 许可证，见 `LICENSE`。
Node.js 及其组件许可证见 `runtime/LICENSE`。
