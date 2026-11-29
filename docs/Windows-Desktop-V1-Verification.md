# Windows Desktop V1 Verification

status: passed
date: 2026-08-31

## 结论

Windows 桌面端 V1 已完成架构收敛、实现、安装打包与真实隔离冒烟。Claude 订阅 message-relay 的发布复审最终判定 `READY`，独立零上下文验收发现的自启动、卸载清理与资源摘要问题均已修正。

## 自动验证

- Web：14/14 tests passed。
- Gateway：31/31 tests passed；1 个需要显式真实会话 ID 的只读 smoke 默认跳过。
- Desktop Rust：30/30 tests passed。
- Windows PowerShell 5.1 与 PowerShell 7 均通过同一资源清单校验。
- 捆绑 Node 暂存 Gateway 启动 smoke 通过。

## 安装版验证

`pnpm desktop:smoke` 使用带空格的隔离安装目录和隔离 LOCALAPPDATA/APPDATA，真实执行并通过：

- 每用户静默安装；
- 从安装目录启动桌面 Host 与捆绑 Gateway；
- HKCU Run 的 exe 路径带双引号；
- 旧 Startup 快捷方式可逆改名，迁移完成标记持久化；
- 卸载删除应用自启动项但保留数据；
- 同一路径重装后再次 ready；
- 最终卸载仍保留数据。

最新收据：`.install-smoke/runs/20260830-185327-d988d54e/result.json`。

最终 NSIS：`apps/desktop/src-tauri/target/release/bundle/nsis/Fangcun_0.1.0_x64-setup.exe`，32,359,199 bytes，SHA-256 `9948FEC880BD26F6DF296DB449B1C9755F22EB035B4900B9E2A6B786788A7681`。

## 已知非阻断限制

- 安装包未签名，Windows 可能显示 SmartScreen 提示。
- V1 卸载器始终保留用户数据，不提供删除数据选项。
- 本次旧计划任务在测试前已是 disabled；真实“enabled → disabled”转换未在隔离冒烟中制造，但 COM 实现对存在任务执行精确禁用，对不存在任务只接受固定 HRESULT，其余错误保持可重试。
- 系统通知不提供点击后自动跳转到具体任务。
