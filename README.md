# AgyPull

轻量级 **Google Antigravity 侧边栏插件**，直接通过 **GitHub 仓库地址** 安装、管理和更新本地 Antigravity 插件。

- 零额外运行时依赖（基于 Antigravity 原生 Sidecar Web UI 与 `sidecar_sdk`）
- 无中心化服务端，无市场/账号体系
- 不暴露任何 MCP 工具给 LLM，所有安装/更新/卸载仅由用户在侧边栏手动触发

## 目录结构

```text
agypull/
├── plugin.json                     # Antigravity 插件清单
├── assets/logo.svg                 # 插件图标
├── sidecars/panel/
│   ├── sidecar.json                # 侧边栏视图注册 (AUX_PANE)
│   ├── main.mjs                    # Sidecar / 本地调试 HTTP 入口
│   ├── lib/
│   │   ├── paths.mjs               # 插件目录、状态/备份/暂存路径与路径穿越防护
│   │   ├── github.mjs              # GitHub URL 校验、Git 调用（参数数组/代理继承）、远程提交查询
│   │   ├── scanner.mjs             # 本地插件扫描与清单校验
│   │   └── manager.mjs             # 安装、检查更新、备份回滚、本地配置保留、卸载
│   └── web/
│       ├── index.html
│       ├── styles.css              # 自动跟随浅色/深色主题
│       └── app.js
└── tests/                          # Node.js 内置单元测试与集成测试
```

## 安装与调试

### 1. 安装到 Antigravity（全局）

```powershell
git clone https://github.com/JinSheng-oam/agypull.git "$env:USERPROFILE\.gemini\config\plugins\agypull"
```

在 Antigravity 侧边栏 `+` 菜单中打开 **AgyPull**（如界面未立即显示，刷新或重启客户端）。

### 2. 运行测试

```powershell
npm test
```

### 3. 本地独立浏览器调试

```powershell
npm run dev
# 访问 http://127.0.0.1:18421
```

## 异常场景处理

- **未检测到 Git**：顶部提示并显示状态徽章，阻止依赖 Git 的操作。
- **网络超时 / 代理失败**：继承 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 环境变量，并禁用交互式凭据弹窗（`GIT_TERMINAL_PROMPT=0`），超时后返回明确错误。
- **目标仓库非合法插件**：克隆到临时目录后校验 `plugin.json`（兼容 `.antigravity-plugin/plugin.json` 与 `.gemini-plugin/plugin.json`），校验失败则直接清理临时目录，不写入插件目录。
- **更新失败与回滚**：更新前备份原插件目录并保留 `.env`、`config.local.*`、`settings.local.*`、`*.local.json` 等本地配置文件；若清单校验或依赖安装失败则放弃更新，若替换阶段失败则自动回滚。
- **文件被占用**：替换时捕获 `EBUSY` / `EPERM` / `EACCES` 等锁错误，将新版本暂存至数据目录并提示重启 Antigravity。
- **安全校验**：严格限制为 `https://github.com/` 或 `owner/repo`；`git` 与 `npm` 均使用参数数组且 `shell: false`；卸载严格校验目标路径位于插件根目录下，且对「本地/未托管」目录要求额外勾选确认。
