# pi-service

OpenCode 兼容的 HTTP 服务 + Web UI，为 [Pi coding agent](https://github.com/badlogic/pi-mono) 提供远程/局域网访问能力。

- 在 Pi 进程内以扩展方式运行，`/service start|stop|status|url` 一键控制，会话启动时自动拉起
- 提供 OpenCode 兼容的 HTTP API（`/api/session` 等）和带 Pi 品牌改造的 Web UI
- 支持后台守护模式（`pi-service` 命令）、Basic 鉴权、多网络接口监听

## 环境要求

- [bun](https://bun.sh) ≥ 1.x（服务直接以 TypeScript 运行，无需编译）
- Pi coding agent ≥ 1.4（需要 `@earendil-works/pi-coding-agent` SDK）
- Node ≥ 22.19.0（npm 安装场景）

## Web UI 资源（重要）

编译后的 Web UI（约 88 MB，含 wasm/字体/语法词法）**不入库**，请从 [Releases](../../releases) 下载 `pi-service-web-v<版本>.zip`，解压得到 `web/` 目录，放到本仓库根目录下（与 `src/` 平级）：

```bash
curl -LO https://github.com/style7en/pi-service/releases/download/v0.1.3/pi-service-web-v0.1.3.zip
unzip pi-service-web-v0.1.3.zip   # 得到 web/
```

也可用 `--web-dir <dir>` 或环境变量 `PI_SERVICE_WEB_DIR` 指向其他位置。缺失时服务会提示
`OpenCode web UI assets are missing`（API 仍可用）。

## 安装

### 方式一：作为 Pi 扩展（推荐）

```bash
pi install git:github.com/style7en/pi-service
```

扩展自动注册 `/service` 命令；Pi 会话启动时自动拉起服务（端口被外部实例占用时静默跳过），退出时自动停止。

### 方式二：手动部署

```bash
mkdir -p ~/application
git clone https://github.com/style7en/pi-service ~/application/pi-service
cd ~/application/pi-service && bun install

# 链接 Pi SDK 的 node_modules（Linux/macOS；Windows 用 junction /mklink /J）
PI_VERSION="$(cat ~/.pi/agent/install/current-version)"
ln -sfn "$HOME/.pi/agent/install/releases/$PI_VERSION/node_modules" ~/application/pi-service/node_modules

# 注册 Pi 扩展（可选，随 pi 自动启停）
mkdir -p ~/.pi/agent/extensions
ln -sfn ~/application/pi-service/src/extension ~/.pi/agent/extensions/pi-service
```

### 安装 `pi-service` 命令

```bash
cat > ~/.local/bin/pi-service <<'EOF'
#!/usr/bin/env bash
exec "$HOME/.bun/bin/bun" "$HOME/application/pi-service/src/index.ts" "$@"
EOF
chmod +x ~/.local/bin/pi-service
```

Windows 下创建 `%USERPROFILE%\.local\bin\pi-service.cmd`：

```bat
@echo off
"%USERPROFILE%\.bun\bin\bun.exe" "%USERPROFILE%\application\pi-service\src\index.ts" %*
```

## 使用

```bash
pi-service start --hostname 0.0.0.0 --port 4711   # 后台启动，局域网可访问
pi-service status                                # 查看地址、端口、日志路径
pi-service url                                   # 打印 WebUI 地址
pi-service restart                               # 重启并沿用上次 cwd/端口
pi-service stop                                  # 停止
```

在 Pi 会话内：`/service start [port] | stop | status | url`

前台调试：`pi-service serve --port 4711`

## 鉴权

默认无需鉴权。启动时加 `--auth` 启用 Basic 鉴权（用户名 `opencode`，密码保存在
`~/.config/pi/service.json`），`pi-service url` 会输出带 token 的链接。

配置、PID 状态和日志都在 `~/.config/pi/`（Windows 首次使用需手动创建该目录）。

## 目录结构

```text
pi-service/
├── src/
│   ├── extension/index.ts   # Pi 扩展入口（/service 命令、自动启停）
│   ├── index.ts             # pi-service CLI 入口
│   ├── server.ts / api.ts   # HTTP 服务与 OpenCode 兼容 API
│   ├── service.ts           # Pi SDK 会话编排
│   ├── daemon.ts            # 后台进程管理（start/stop/status）
│   └── config.ts / store.ts # 配置与状态持久化
├── web/                     # Web UI 构建产物（不入库，见 Releases）
└── package.json
```

## 已知问题

- Windows 上 `pi-service stop/restart` 依赖 PowerShell（`Get-CimInstance Win32_Process`）识别进程，
  首次调用约需几秒；若 PowerShell 被禁用，可手动 `taskkill /PID <pid> /F`（pid 见 `pi-service status`）
- Windows 首次使用需手动创建 `~/.config/pi/` 目录

## Third-party notices

`web/` 构建产物包含 OpenCode UI（MIT）、OFL/Apache 字体、Shiki 词法与 Office 预览 wasm 等
第三方组件，详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)（zip 内附同名文件）。

## License

MIT
