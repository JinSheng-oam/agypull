# AgyPull

轻量级 **Google Antigravity 侧边栏与顶栏快捷插件**，直接通过 **GitHub 仓库地址** 安装、转换、管理和更新本地 Antigravity 插件。

- 零额外运行时依赖（基于 Antigravity 原生 Sidecar Web UI 与 `sidecar_sdk`）
- 无中心化服务端，无市场/账号体系
- 不暴露任何 MCP 工具给 LLM，所有安装/更新/转换/卸载仅由用户在界面手动点击触发

## 核心功能

- **GitHub URL 一键安装**：支持 `owner/repo`、`https://github.com/owner/repo` 及 `/tree/<ref>`，可选「全局」或「当前项目」作用域，拉取后自动校验 `plugin.json` 并按需安装依赖。
- **已安装插件扫描与来源识别**：自动区分「AgyPull 托管」「Git 手动克隆」和「本地/未托管」目录；采用零子进程 Git 元数据快路径读取当前分支与短 SHA。
- **本地插件转 GitHub 仓库版**：可将原本手动拷贝/未托管的本地插件一键转为 GitHub 托管版本，自动备份原目录并保留本地配置文件。
- **更新检查、热覆盖与自动更新**：支持单个/全部并发检查更新、可配置的后台定时自动检测与自动更新；更新前自动备份（每插件轮转保留最近 3 份）并保留 `.env`、`config.local.*`、`settings.local.*`、`*.local.json` 等本地配置。
- **历史更新记录**：自动记录每次安装、手动/自动更新、转换、重启生效与卸载（含版本/Commit 演变、状态与失败原因，最多保留 100 条），支持侧边栏与顶栏弹窗按类型或按单个插件筛选与一键清空。
- **顶栏快捷面板**：可选在 Antigravity 顶栏显示紧凑入口（紧贴顶栏、实时跟随侧边面板与监控条、支持拖拽与靠左/靠右/复位定位），点击展开下拉管理弹窗，自动跟随浅色/深色主题。

## 目录结构

```text
agypull/
├── plugin.json                     # Antigravity 插件清单
├── assets/logo.svg                 # 插件图标
├── sidecars/panel/
│   ├── sidecar.json                # 侧边栏视图注册 (AUX_PANE)
│   ├── main.mjs                    # Sidecar / 本地调试 HTTP 入口与自动更新调度
│   ├── lib/
│   │   ├── paths.mjs               # 插件目录、原子状态读写、同盘临时目录与路径穿越防护
│   │   ├── github.mjs              # GitHub URL 校验、零子进程本地 Git 读取、代理继承与远程 HEAD 查询
│   │   ├── scanner.mjs             # 本地插件并发扫描与 JSONC 清单校验
│   │   ├── manager.mjs             # 并发锁、统一替换引擎、备份轮转、热覆盖/暂存与卸载
│   │   └── topbar.mjs              # 顶栏 CDP 增量挂载与本地令牌保护的 Bridge HTTP 服务
│   └── web/
│       ├── index.html              # 侧边栏页面骨架
│       ├── styles.css              # 侧边栏主题样式（浅色/深色）
│       ├── app.js                  # 侧边栏交互逻辑
│       ├── topbar-widget.css       # 顶栏胶囊与下拉弹窗样式（CSS 变量动态主题）
│       └── topbar-widget.js        # 顶栏注入脚本与自适应定位逻辑
└── tests/                          # Node.js 内置单元测试与安全/集成测试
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

## 异常场景与安全处理

- **未检测到 Git**：顶部提示并显示状态徽章，阻止依赖 Git 的操作。
- **网络超时 / 代理失败**：继承 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 环境变量，禁用交互式凭据弹窗（`GIT_TERMINAL_PROMPT=0`），超时后返回明确错误。
- **目标仓库非合法插件**：先克隆至同盘临时目录校验 `plugin.json`（兼容 `.antigravity-plugin/plugin.json` 与 `.gemini-plugin/plugin.json`），校验失败直接清理，不写入插件目录。
- **更新回滚与文件占用**：同盘优先原子重命名替换；遇到文件锁（如运行中的 MCP 进程）时严格执行热覆盖并清理陈旧文件，若核心文件被占则回滚原目录并将新版本暂存至 `staging/`，待重启 Antigravity 后启动时自动应用。
- **安全校验**：严格限制为 `https://github.com/` 或 `owner/repo`；`git` 与 `npm` 均使用参数数组且 `shell: false`；状态写入采用原子替换与进程内互斥锁；顶栏 Bridge 服务限定 Loopback Host、校验可信 Origin 与 256-bit 随机令牌（常量时间比对），并限制请求体大小；卸载严格校验目标路径且对「本地/未托管」目录要求二次勾选确认。
