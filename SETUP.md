# pi-service 部署说明

包内包含服务源码 `src/`、带 Pi 品牌改造的 Web UI `web/` 和 `package.json`。
需要本机已安装 bun 和 pi（`~/.pi/agent/bin/pi`）。

## 解压

```bash
mkdir -p ~/application
tar -xzf pi-service.tar.gz -C ~/application
mv ~/application/service ~/application/pi-service
```

## 链接 Pi SDK

服务通过 `@earendil-works/pi-coding-agent` 调用 Pi SDK。把已安装 Pi 的 `node_modules`
链到服务目录（若 Pi 安装位置不同，改成实际的 Pi 版本目录）：

```bash
PI_VERSION="$(cat ~/.pi/agent/install/current-version)"
ln -sfn "$HOME/.pi/agent/install/releases/$PI_VERSION/node_modules" ~/application/pi-service/node_modules
```

## 注册 Pi 扩展（可选，随 pi 自动启停）

```bash
mkdir -p ~/.pi/agent/extensions
ln -sfn ~/application/pi-service/src/extension ~/.pi/agent/extensions/pi-service
```

安装后在 pi 中使用 `/service start|stop|status|url`；pi 会话启动时会自动拉起服务，退出时停止。

## 安装命令

```bash
cat > ~/.local/bin/pi-service <<'EOF'
#!/usr/bin/env bash
exec "$HOME/.bun/bin/bun" "$HOME/application/pi-service/src/index.ts" "$@"
EOF
chmod +x ~/.local/bin/pi-service
```

确保 `~/.bun/bin` 和 `~/.local/bin` 在 `PATH` 中。

## 使用

```bash
pi-service start --hostname 0.0.0.0 --port 4711   # 后台启动，局域网可访问
pi-service status                                # 查看地址、端口、日志路径
pi-service url                                   # 打印 WebUI 地址
pi-service restart                               # 重启并沿用上次 cwd/端口
pi-service stop                                  # 停止
```

默认无需鉴权；需要 Basic 鉴权时在启动参数中加 `--auth`（用户名 `opencode`，密码保存在
`~/.config/pi/service.json`，`pi-service url` 会输出带 token 的链接）。配置、PID 状态和日志
都在 `~/.config/pi/`。也可前台调试：`pi-service serve --port 4711`。
