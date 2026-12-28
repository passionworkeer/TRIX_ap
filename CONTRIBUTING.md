# 在自己的 fork 中维护 TRIX

原仓库已归档，无法受理新 Issue 或 PR。请选择由你维护的副本作为协作目标。开发前检查 [.github/workflows](.github/workflows/) 和部署脚本，避免把本地验证变成部署。不要复用历史服务地址、凭据或真实用户库。

## 先定义一条能复现的行为

用一段事件顺序交代变更。以跨账号串消息为例，先让 A 请求历史，在响应抵达前切到 B，再让 A 的旧结果返回。预期 B 的会话、草稿和朗读状态均不变。记录修复前的异常、修复后的结果和重复执行次数。对实时问题请同时覆盖正常顺序和乱序。

| 修改位置 | 需要守住的行为 | 建议回归入口 |
| --- | --- | --- |
| [连接管理](src/services/) | 并发握手复用、主动断开取消重试、过期回调失效 | [会话切换测试](src/services/TrixNativeChannelClient.session-switch.test.ts) |
| [聊天状态](src/contexts/) | 回显合并，迟到的快照不复活已清空的记录 | [回复生命周期](src/contexts/ClawbotChannelContext.replyLifecycle.test.tsx)、[历史记录](src/hooks/useClawbotMessages.test.ts) |
| [拍照界面](src/screens/Snapshot.camera.test.tsx) | 停止旧轨道、拒绝迟到授权、连续提交仅发送一次 | [相机测试](src/screens/Snapshot.camera.test.tsx)与[上传测试](src/screens/Snapshot.test.tsx) |
| [桌面主进程](desktop/src/main/) | 仅退出本客户端启动的网关，验证打包后的文件路径 | 桌面类型检查、Vitest、构建，另录实际启动结果 |
| [原生通道](packages/trix-openclaw-native/) | 通道在账号启用期间保持运行，新旧房间码均可读 | 插件测试、客户端契约、双账号建房与退出 |
| [画布](packages/trix-canvas-service/) | 保存失败后能重试，切换项目不串数据，迁移失败无半成品 | 主服务和随附运行时各跑一次相同样本 |

## 准备可重复的复验环境

参考[环境清单与完整命令](docs/ARCHIVE_VERIFICATION.md)。在干净副本使用 Node.js 22.12+ 的 22.x、npm 10、Python 3.11、FFmpeg 和 FFprobe。SQLite 原生驱动需要与当前 Node ABI 匹配。以下从根目录执行。

```bash
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm ci --prefix desktop --ignore-scripts
npm run type-check
npm run lint
npm run test:run -- --pool=forks --maxWorkers=1 --no-file-parallelism
npm run test:smoke
npm run test:server
npm run build
npm run build:desktop
```

桌面测试另跑，以上构建不包含桌面测试或签名验证。

```bash
node_modules/.bin/tsc --noEmit -p desktop/tsconfig.desktop.json
(cd desktop && ../node_modules/.bin/vitest run --pool=forks --maxWorkers=1 --no-file-parallelism)
```

### 画布改动

先对比 [主服务](packages/trix-canvas-service/) 和 [工具副本](skills/trix-canvas-skill/assets/canvas-service/)，防止只修一端。使用独立数据目录和合成媒体。以下为 Bash 命令。

```bash
runtime=skills/trix-canvas-skill/assets/canvas-service
npm ci --prefix "$runtime" --ignore-scripts
npm rebuild --prefix "$runtime" better-sqlite3
TRIX_TEST_PACKAGED=1 node --test tests/smoke/trix-canvas-smoke.test.mjs
node --test --test-concurrency=1 tests/smoke/trix-canvas-{database,migration}.test.mjs
npx playwright install chromium
npm run test:e2e:canvas -- --workers=1 --retries=0
TRIX_TEST_PACKAGED=1 npm run test:e2e:canvas -- --workers=1 --retries=0
```

修改数据库时另存旧格式样本。核对节点顺序、媒体引用、空值、重复导入和回退。比较性能时写明项目、节点、会话数量，先比较响应内容再记录耗时。

### 客户端和通道变更

Web 使用严格的 TypeScript 类型，在服务入口验证外部字段。Electron 打包页面使用 `loadFile()`，运行数据使用 `app.getPath('userData')`。处理 IPC 时校验发送来源、参数和目标资源。Swift 避免强制解包，明确时间单位及旧字段的解码分支。

在 Xcode 中运行 `ClawbotChannelStateTests` 与 `StudyRoomWireTests`。跨端更改需记录发送、回显、回复、断线恢复的顺序及客户端版本。Linux 的 Foundation 测试无法覆盖麦克风、SwiftUI 和推送，未运行的平台请明确标出。

## 在 fork 中提交

- 单个提交聚焦一个可核查的行为，例如 `fix: 切换账号后忽略旧会话历史`。界面变化附脱敏前后图。
- 写明触发条件、影响端、旧数据兼容方式、验证命令、失败与跳过项。协议或目录变化同步更新对应说明。
- 请另一位维护者检查权限、输入校验、数据隔离及失败恢复。公开日志前按[安全说明](SECURITY.md)逐项脱敏。
