# TRIX 3D Companion

TRIX 把聊天伴侣、专注自习和创作画布放在同一个工程里。Web、iOS 和桌面客户端可以在各自的会话中连接 OpenClaw。理解这个项目最好的起点，是观察一条消息在断网、重连和切换账号之后，怎样回到正确的人和设备。

> 2026-09-21 归档。这里保存工程原型和后续复现修订，仓库只读。请在自己的 fork 中维护，参阅[贡献指南](CONTRIBUTING.md)和[安全说明](SECURITY.md)。

## 选一条体验路径

| 想观察什么 | 从哪里开始 | 需要准备 |
| --- | --- | --- |
| 断线重连时，旧账号的历史会不会盖住新聊天 | 下方会话测试 | Node.js 与 npm，无需账号 |
| 两个客户端能否进入同一个自习室 | [配对流程](docs/guides/PAIRING.md)和[房间验证](docs/ARCHIVE_VERIFICATION.md) | 自有隔离服务与两个测试账号 |
| 拖动节点、连线、预览、保存及切换画布 | [本地浏览器验证](docs/ARCHIVE_VERIFICATION.md) | Chromium、SQLite 驱动及媒体工具 |
| 查看 Windows 桌面浮窗、托盘和网关管理的实现 | [Electron 主进程](desktop/src/main/)与[桌面架构](docs/desktop/DESKTOP_ARCHITECTURE.md) | 本地运行还需要 Electron |
| 研究 iOS 消息合并和房间计时 | [客户端工程](ios/TRIX3DCompanion/)与[测试](ios/TRIX3DCompanion/Tests/) | 完整客户端需要 macOS 与 Xcode |

## 先跑一次无账号的聊天测试

在干净目录中使用 Node.js 22.12+ 的 22.x 和 npm 10。首次安装需要联网。以下示例适用于 Bash。

```bash
git clone https://github.com/passionworkeer/TRIX_ap.git
cd TRIX_ap
npm ci --ignore-scripts
npm run test:run -- src/services/TrixNativeChannelClient.session-switch.test.ts src/contexts/ClawbotChannelContext.replyLifecycle.test.tsx src/services/messageQueueService.test.ts --pool=forks --maxWorkers=1 --no-file-parallelism
```

这些测试分别模拟会话切换、回执交错和离线重试。读结果时可以从三个问题入手。

1. **连接属于谁？** 同一会话的并发连接共用一次握手。切换账号后，旧请求即使成功返回，也不能覆盖当前会话。历史请求超时后，实时连接仍可继续工作。
2. **屏幕上该有几条消息？** 本地回显、服务端确认和历史记录可能乱序到达。Web 按用户端消息 ID 合并，最近 500 条用于展示。用户消息的回显不能触发机器人回复的朗读。
3. **谁负责重试？** 聊天页直接等待发送结果，失败时保护草稿。单独的队列服务只向原账号和对应通道重试。旧队列中缺少发送目标的消息不会自动补发，请先人工确认收件人和内容。

## 从界面走到服务

```text
Web (React)          iOS (SwiftUI)          Desktop (Electron)
     │                     │                        │
     └──────────── 配对、HTTP 与 WebSocket ──────────┘
                           │
           OpenClaw Gateway 内的 trix-native 通道

账号与业务数据     Supabase Auth / Database / Storage / Realtime
本地画布           Canvas Service → SQLite、媒体文件、导出任务
```

[原生通道](packages/trix-openclaw-native/)随 Gateway 进程运行。配对时客户端从链接或二维码取得连接所需的字段。历史协议见[通道设计](docs/TRIX_NATIVE_CHANNEL.md)，修改协议时还要检查当前插件和各客户端的解析代码。画布有独立的数据目录与生成服务配置。

### Web 与桌面

先查看[配置样例](.env.example)，只在本地文件中填写自己控制的测试地址。核对 Supabase 项目及公开匿名键、原生通道的服务地址和客户端可达地址。浏览器能读到 `VITE_` 配置，服务端密钥不得放在这里。以下命令均从仓库根目录单独运行。

```bash
cp -n .env.example .env.local
npm run dev -- --host 127.0.0.1
```

打开终端显示的本地地址。页面加载仅说明开发服务器已启动。登录、配对、对象存储、地图和语音仍取决于各自的服务。组件可从 [Web 架构](docs/architecture/WEB_ARCHITECTURE.md)、[Lumina](docs/ui/LUMINA_DESIGN.md) 与 [Monolith Noir](docs/ui/DESIGN.md) 两套界面设计开始阅读。

要打开桌面客户端，在干净的开发副本正常安装依赖，允许 Electron 下载二进制。仅做静态检查与构建时使用[验证指南](docs/ARCHIVE_VERIFICATION.md)里的免下载方式。

```bash
npm ci
npm ci --prefix desktop
npm run dev:desktop
```

### iOS 与自习室

在 Xcode 中打开 [TRIX3DCompanion.xcodeproj](ios/TRIX3DCompanion/TRIX3DCompanion.xcodeproj/)，先看 [iOS 架构](docs/ios/IOS_ARCHITECTURE.md)。两个临时账号登录并配对至同一插件后，由 A 创建房间、B 加入，核对专注时长，再由 A 暂停和结束，最后依次退出。房间状态和个人学习历史分开保存，历史写入失败时先确认房间当前状态。

旧房间码为六位字母数字，新码为 `ROOM_` 后接十二位十六进制字符。请保留完整前缀。若列表没有预期房间，先核实两个账号连接的是同一插件，且当前登录身份与配对会话一致。

### Canvas 与旧数据

[主服务](packages/trix-canvas-service/)和[技能随附运行时](skills/trix-canvas-skill/assets/canvas-service/)都使用 SQLite。第一次运行请设置全新的 `CANVAS_DATA_DIR` 与 `CANVAS_EXPORT_DIR`。只想验证画布交互时，优先用合成媒体和模拟上游的浏览器测试。

**有旧项目时先停服并备份整个运行目录。** 数据库和媒体可能曾在不同位置。旧 JSON 不会自动导入，请按[离线升级步骤](packages/trix-canvas-service/README.md)在另一份工作副本上迁移，已有 SQLite 的目录无需执行 JSON 导入。启动可能恢复历史导出并请求上游，离线核对时保持服务关闭。

## 如何判断验证范围

[分层验证手册](docs/ARCHIVE_VERIFICATION.md)列出 Web、插件、Electron、Canvas 两份运行时与 iOS 的独立命令。[文档索引](docs/INDEX.md)中的设计稿和[历史部署说明](docs/guides/DEPLOYMENT.md)保留了当时的环境假设。

本归档的复现覆盖本地测试、合成账号间的房间操作、Chromium 画布交互和 Swift 模型测试。尚未验证完整 Xcode 构建、真机权限与通知、桌面安装包签名或线上模型效果。

历史 README 标注 MIT，根目录未包含相应 LICENSE 正文。这里保留原声明，未补写授权条款。
