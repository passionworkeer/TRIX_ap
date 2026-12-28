# 归档版本的本地验证

TRIX 的核心体验是让配对后的伴侣通道在网络中断、切换设备或用户连续发送消息时保持正确的对话归属。这里说明如何只用本地测试样本检查这些行为。

## 准备环境

从仓库根目录运行以下命令。建议使用 Node.js 22.12 以上的 22.x、npm 10 和 Python 3.11。Canvas 的媒体测试通过 PATH 查找 `ffmpeg` 与 `ffprobe`，需要支持 libx264 的 FFmpeg。测试只用回环地址和临时目录，请预留本地插件测试端口。首次安装依赖需要联网。无需填入 Supabase、OpenClaw、AI 服务或对象存储的真实凭据。

```bash
npm ci --ignore-scripts
npm rebuild better-sqlite3
npm ci --prefix desktop --ignore-scripts
node --version
npm --version
python3 --version
ffmpeg -version
ffprobe -version
```

非 Windows 系统默认使用 `python3`，Windows 默认使用 `python`。如果解释器放在虚拟环境中，可将环境变量 `PYTHON` 设置为其可执行文件路径。安装时跳过 Electron 二进制下载，仅为 Canvas 重建 SQLite 驱动。若没有适用的预编译驱动，需要本地 C++ 构建工具和 Node.js 的头文件。实际打开桌面客户端前需在单独的开发环境完成安装。

## 分层执行

```bash
npm run type-check
npm run lint

# Web 的 Vitest 单测和集成测试
npm run test:run -- --pool=forks --maxWorkers=1 --no-file-parallelism

# Canvas 脚本、环回服务与静态检查
npm run test:smoke

# 单独验证工具目录附带的运行时和依赖，以下使用 Bash 语法
runtime=skills/trix-canvas-skill/assets/canvas-service
npm ci --prefix "$runtime" --ignore-scripts
npm rebuild --prefix "$runtime" better-sqlite3
TRIX_TEST_PACKAGED=1 node --test tests/smoke/trix-canvas-smoke.test.mjs

# OpenClaw 原生插件的本地测试与 TypeScript 构建
npm --prefix packages/trix-openclaw-native run test -- --pool=forks --maxWorkers=1 --no-file-parallelism
npm --prefix packages/trix-openclaw-native run build

# 桌面端类型检查和自动化测试
node_modules/.bin/tsc --noEmit -p desktop/tsconfig.desktop.json
(cd desktop && ../node_modules/.bin/vitest run --pool=forks --maxWorkers=1 --no-file-parallelism)

# Web 与 Electron 构建
npm run build
npm run build:desktop
```

Canvas 使用本地模拟上游、像素样本和临时生成的纯色无声片段。它可以检查导出流程，不能据此判断实际模型的生成质量。Web 和桌面构建不验证浏览器、麦克风、iOS 真机、安装包签名与云端部署。Playwright 的真实账号场景需要自行准备隔离的测试环境。

### 本地浏览器与旧版数据

安装 Chromium 后，可用以下命令分别测试工作区和随附服务的画布。测试使用独立端口和临时数据，覆盖拖动、连线、打开预览、保存失败和跨项目切换。

```bash
npx playwright install chromium
npm run test:e2e:canvas -- --workers=1 --retries=0
TRIX_TEST_PACKAGED=1 npm run test:e2e:canvas -- --workers=1 --retries=0
node --test --test-concurrency=1 tests/smoke/trix-canvas-{database,migration}.test.mjs
```

最后一条为 Bash 语法。数据库测试使用合成的旧 JSON 和媒体，验证导入失败不会生成半成品、重复导入不会覆盖已有库、迁移后的 HTTP 读取和编辑能保留顺序与空值。真实数据请先看[旧版数据升级](../packages/trix-canvas-service/README.md)。

## 核对聊天行为

| 情况 | 预期结果 | 对应测试 |
|------|------|------|
| 同时发起连接，或握手在中途断开 | 同一会话只建立一个连接。握手最多等待 15 秒，手动断开会取消重试 | `src/services/TrixNativeChannelClient.session-switch.test.ts` |
| 历史请求超时、切换账号或服务状态更新 | 历史超时后仍可使用实时连接。旧会话的迟到数据不能覆盖当前会话 | 同上 |
| 本地回显、实时回执和历史快照交错 | 以用户端消息 ID 合并回执，按时间排序，仅保留最近 500 条展示记录，回复关联不会重复触发语音 | `src/contexts/ClawbotChannelContext.replyLifecycle.test.tsx` |
| 清空列表或切换用户 | 已发起的旧历史请求不会重新填充屏幕 | `src/hooks/useClawbotMessages.test.ts` |
| 好友和伴侣各有离线消息，账号或设备随后发生变化 | 只向原账号和对应通道重试，恢复联网与定时重试同时触发也只处理一轮 | `src/services/messageQueueService.test.ts` |
| 首拍、切镜头、重拍和导入图片 | 旧视频轨道停止，迟到的权限或编码结果被忽略，双击只生成一份 JPEG | `src/screens/Snapshot.camera.test.tsx` |
| 快照上传或发送时断线 | 上传可取消，已提交消息等待确认。切换账号后不重放旧提示词 | `src/screens/Snapshot.test.tsx` |

## 本地服务

- 桌面客户端只停止自己启动的网关实例。独立启动的 OpenClaw 继续由其原有进程管理工具控制。并发启动时客户端会等待同一个启动结果。
- Canvas 继续支持同步图片回复和默认视频轮询。自定义上游需要分别配置 `AI_IMAGE_PATH` 和 `AI_VIDEO_PATH`。如果创建接口仅返回任务 ID，请同时填写对应的 `AI_IMAGE_TASK_PATH_TEMPLATE` 或 `AI_VIDEO_TASK_PATH_TEMPLATE`，例如 `/tasks/{taskId}`。
- 过去随工具分发的 Canvas 副本使用 JSON 文件。当前随附版本与主服务一致，使用 SQLite。首次验证请设置新的 `CANVAS_DATA_DIR` 和 `CANVAS_EXPORT_DIR`。原有 JSON 数据不会自动导入，回退时使用原版本和备份目录。

## 聊天与队列的区别

聊天页直接等待好友数据库或原生通道的发送结果。未确认的失败会保留当前草稿，用户已开始输入下一条时会保留新内容。若实时通道已回送相同本地编号的服务端消息，即使 HTTP 响应丢失也不再提示重发。快照从拍摄页单独发送，返回聊天页后仍可编辑先前的附件草稿。好友消息每次支持一个附件，原生通道支持多附件。

离线队列是独立服务，聊天页没有自动入队。队列的状态查询和清理按当前登录账号过滤。连续五分钟没有确认的发送记录显示在 `unconfirmed` 中，用户需先核对会话，服务不会自动再次投递。支持 Web Locks 的浏览器会在跨标签写入前锁定队列，其他环境只保证当前页面内同步读写，建议单标签使用。

## 数据兼容

- 会话沿用现有存储格式。清空当前聊天列表只影响当前界面，再次连接时服务端历史记录仍可能返回。
- 使用离线队列服务时，新消息会保存投递通道和账号范围，配对凭据不写入队列。正文和媒体引用仍可能保存在浏览器本地，请使用测试配置文件。
- 旧队列中没有明确投递目标的记录继续保留，自动重试会跳过它们。需要恢复时请核对原对话并手动重发。回退到旧版本前先备份并处理待发记录，旧版本无法按新增的投递目标区分通道。
- 队列服务和实时聊天界面分别测试，界面并未为所有发送操作启用离线自动转发。

## iOS 配对会话与学习房间

加入房间可用旧版六位字母数字码或插件返回的完整 `ROOM_` 加十二位十六进制字符。房间列表与操作要求当前用户已登录并完成配对。使用同一插件的两个临时账号创建和加入房间，检查所选时长、房主暂停和结束、成员退出、房主退出后的列表。其他房间的推送不会自动加入或退出当前房间。房间操作与个人学习历史分别保存，远端历史写入失败时应核实房间状态后再操作。

消息发送的 HTTP 回执、实时回显和机器人回复可能乱序。用户回显只更新本人消息，机器人新回复才会请求朗读。断线重连后按消息 ID 合并历史。没有回复时，两分钟后清理本地等待状态，不自动重发用户消息。

可在 Xcode 运行 `ClawbotChannelStateTests` 和 `StudyRoomWireTests`。这两组测试只依赖 Foundation 与 XCTest，覆盖消息顺序、旧存档、当前插件字段、房间版本与时钟。Linux Swift 可独立编译这些模型和测试，不能据此判断 SwiftUI、系统朗读、通知权限或真机配对体验。
