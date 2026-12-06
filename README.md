# 离线腕表换乘提醒（watch-transfer-reminders）

长途转机场景的 **Node.js 离线旅程提醒项目**：手机、旧版腕表（本地时间槽）、新版腕表（绝对时点）、客舱信息盒与转机服务都是本地合成进程；两个手持终端之间通过**真实 loopback TCP 上的可分片蓝牙串口帧 / 带确认 v2 协议**发生短时接触，可同步时钟、重启腕表、逐分钟真正推进合成时间，最后由旅客查询“哪个端提醒了什么、实际该去哪个登机口”。

旅行数据为虚构，日期 `2026-10-25` 刻意包含欧洲/巴黎夏令时回拨（`01:00Z` 时钟从 `03:00+02` 回到 `02:00+01`），`data/inputs.json` 是与实现同版本的台架资料。运行环境固定 Node.js `>=22.14.0 <23`，**运行依赖只有 Node 标准库**。

## 快速开始

```bash
npm ci --offline --ignore-scripts --no-audit   # 核对锁文件（零运行依赖）
npm test                                        # 32 个 node:test 用例（含既有资料/TCP 用例）
npm run build                                   # 对 src/ 与 scripts/ 全部模块做 node --check
npm run inspect                                 # 列出台架资料各类型条数
npm run demo                                    # 端到端场景（默认真实 TCP 链路，人类可读报告）
npm run demo -- --json                          # 机器可读完整报告（测试也以子进程方式跑它）
npm run demo:memory                             # 同一脚本换进程内确定性链路（更快）
npm run analyze                                # 对 data/inputs.json 做法证式台账分析
npm run analyze -- /path/to/other.json --json  # 另一份同格式资料
```

Docker（与 `Dockerfile` 一致）：

```bash
docker build -t watch-transfer-reminders .
docker run --rm --network none watch-transfer-reminders   # 容器内执行 npm test
```

`npm run demo` 约 0.5 秒完成；退出码非 0 表示场景断言有失败。

## 最终答案（脚本演示的 Ground Truth）

- 转机柜台把 `G82` 从 **r3：K11，boarding `2026-10-25T02:37+01:00`（= 01:37Z）** 提前到
  **r4：K2，boarding `2026-10-25T02:46+02:00`（= 00:46Z）**。按绝对时刻新班次**早了 51 分钟**；
  但墙钟上 `02:46 > 02:37` 是回拨重复小时造成的错觉 —— 旅客实际应去 **K2**。
- r4 的 T-20 截止提醒落在 **00:26Z**（巴黎第一次 `02:26+02`，迪拜 `04:26+04`），
  三个端各震一次：手机兜底、旧表 W1（boot `w8`、tick `7`、本地标签 `02:26`，经 `inputs.uart`
  的两段分片帧回报）、新表 W2（槽 2、r4、绝对 `at=00:26Z`）。
- 旅客自用 `med-1` 闹钟在 **00:32Z**（巴黎第一次 `02:32`）由手机兜底与 W1 槽 0（tick 13）震动，
  正确归因为个人闹钟而非 G82。
- 00:28 一条迟来的 r3 旧版本重放被修订守卫拒绝；00:23 的旅客 r4 确认始终保留。
- 时钟继续推进到 01:35Z、穿过第二个重复的 `02:26/02:32`：一次性槽位不重复震动，逻辑到达数不变。

## 目录结构

```
data/inputs.json                 # 台架资料：设备、通知修订、预留槽、接触窗口、投递、回报、UART 分片
protocol.md                      # 设备资料与台架约定（输入格式、语义）
src/
  time.mjs                       # 合成时钟；IANA 时区换算；重复/缺失本地墙钟→候选绝对时刻；证据裁决
  domain.mjs                     # 提醒身份键、修订计划、槽位分配策略、回报指纹/归一化
  ledger.mjs                     # 手机权威台账：修订守卫、旅客确认/调整、写入日志、三分类、到达去重、覆盖分诊
  transport/
    uart.mjs                     # 旧 UART：[2B BE 长度][UTF-8 JSON] 流式重组、任意分片/粘包
    channel.mjs                  # FrameChannel、MemoryLink、SocketLink(真实 TCP)、V2Router(ack/重传语义)
  agents/
    watches.mjs                  # LegacyWatch（2 本地槽/boot/tick/重启保槽）、AbsoluteWatch（4 绝对槽）
    phone.mjs                    # PhoneAgent（兜底调度/同步写入/对账）、CabinBox（接触时段呈现）、TransferService
  sim/
    world.mjs                    # SimWorld：逐分钟推进的合成时钟、投递 fabric、分钟泵、事件日志
    query.mjs                    # 旅客查询投影 + 中文文本渲染
    scenario.mjs                 # 14 步脚本化端到端场景（tcp|memory 可插拔）
scripts/
  catalog.mjs                    # 既有资料浏览（npm run inspect）
  demo.mjs / analyze.mjs / check-syntax.mjs
test/                            # 既有 2 个用例 + 新增 6 个测试文件共 32 个用例
```

## 关键语义与实现位置

### 1. 绝对时刻为权威，本地墙钟只是投影

- 所有通知时间按 RFC 3339（带偏移）解析为 epoch ms；`time.mjs` 用 `Intl` 取 IANA 偏移。
- `localWallToCandidates()` 对旧机 `YYYY-MM-DDTHH:mm` 枚举**全部**可能绝对时刻：
  回拨日返回两个候选（如 `02:26 → 00:26Z / 01:26Z`），春令跳时返回空集。
- `resolveLegacyFire()` 必须同时使用**设备时区 + boot 开机点证据 + 16 位 tick**：
  有同步证据时择优裁决（`tick-boot-evidence`），证据不足时 `resolved=null` 并保留两个候选，
  后台绝不把重复小时自行当成确定时点（见 `test/time-dst.test.mjs`）。
- 场景里手机在 C1/重连时的 `SYNC` 回执携带 `boot/tick/local`，台账据此记录
  `bootEpoch ≈ 回执时刻 − tick 分钟`，于是 W1 的 w8/tick7/02:26 被钉到 00:26Z；
  而 `npm run analyze` 只消费原始资料、没有 w8 同步证据，输出中该震动保持“时间歧义未裁决”。

### 2. 通知修订与生效区间，旧版本不可回滚

- `PhoneLedger.applyNotice()` 按 `notice + revision` 单调守卫：更旧修订返回 `stale-revision-rejected`，
  不改动当前修订、登机口、提前量、旅客确认；同修订重复投递幂等；同修订冲突保留首条权威记录。
- 每条修订带 `effectiveStart/effectiveEnd`（被更新修订取代时闭合）。
- 旅客提前量调整（`adjustLead`，带 seq）与确认消息（`passengerConfirm`）独立存储，
  新修订沿用旅客提前量，迟来旧版本无法重置（`test/ledger-invariants.test.mjs`）。

### 3. 一条提醒、多个投影、到达只算一次

- 逻辑身份键 `G82#r4#lead20#adj0` 绑定（通知、修订、有效提前量版本）。
- 手机兜底、W1 本地标签、W2 绝对时点都是同一键的投影；任何端产生 fired 证据或手机兜底到点，
  都经 `_markArrived(key, end)` 汇总：`arrivals` 每个键只建一次，`ends` 保留 phone/W1/W2 三次震动。
- 设备回报用排序键稳定指纹去重：UART 分片重传、同帧二次喂入、队列补送同帧都不会重复计数。

### 4. 设备回报三分类（手机收到回报时）

| 分类 | 证据 | 台账落点 |
| --- | --- | --- |
| 真正震动 | 旧机 `op:"fired"` / 新机 `fired:true`（含槽号、boot、tick、local/at） | `vibrations` + 到达链 |
| 设备报告已经安排 | `op:"armed"`（设备真正保存）/ `op:"read"`（READ 当前槽） | `scheduledEvidence` + 槽状态 |
| 尚未确认写入 | `beginWrite` 后没有 armed/fired 佐证的写入尝试（含半帧断链） | `writeAttempts` / `unconfirmedWrites` |

传输层 ack（v2 信封）只表示帧到达；`contact` 窗口只表示通信可用；都不等同于写入完成。
写入日志是状态机 `offered → sent → armed → fired`，每次状态变化留 `attempts` 审计。

### 5. 半写与重连对账

场景刻意制造一次半成功：W1 重连①时 r4 的 `SET` 帧只发出 11 字节（长度头 + 部分 JSON）链路即断，
腕表重组器得不到完整帧，槽 1 仍是旧 r3 的 `02:17`；手机该次尝试停在 `unconfirmed-half`。
重连②手机 `READ` 对账发现缺失后幂等重发完整帧（命令本身再分两片），收到 `armed tick=5 local=02:26`。
随后 00:26 的 fired 回报（经 `data/inputs.json` 原始 `uart` hex 两段分片承载）证明槽内容生效；
恢复映射把半写尝试关联到后续尝试 `W003` 与震动 `00F1`，但半写记录本身仍保留在“尚未确认”视图中。
单元测试另覆盖“armed 回执丢失、仅靠 fired 为最近一次写入背书”的恢复路径。

### 6. 有限槽位与保护策略（`domain.allocateSlot`）

- 同逻辑键复用槽；同一航段的更新修订复用原槽（W1 槽 1：r3→r4 覆盖）。
- 优先空槽（W2 槽 0/1 被其它提醒占用，r4 落到槽 2，与台架 `replies[2]` 一致）。
- 槽满时只驱逐 `replaceable !== false && protected !== true` 的占用；
  旅客设置的 `med-1`（`replaceable:false`）永不被转机提醒挤掉。
- 两槽都被不可替换内容占据时返回 `no-replaceable-slot`，覆盖分诊明确指出腕表无法承接，
  由手机兜底 + 其它机型承担。

### 7. 断连覆盖分诊（`ledger.coverageAt`）

对每条当前计划在给定时刻裁决：

- 未来时刻：`phone-only`（手机兜底始终在持）或 `phone+watch`（至少一个腕表有已确认且未到点的匹配槽）；
  旧机匹配槽若本地标签落在重复小时，额外标 `ambiguousLocal`。
- 已过时刻：任一端有震动证据 → `delivered`；否则 → `missed`（根本赶不上）。
- 手机兜底由 `PhoneAgent` 按分钟独立调度；**同步程序发命令、收到 armed 都不会删除或撤销兜底**，
  只有权威修订取代旧计划时旧兜底条目标记 `superseded` 并保留历史。

场景在 00:22（r4 到达手机、距提醒 4 分钟、W1 窗口已过且仍是旧槽）记录了关键分诊快照：
r4 = `phone-only`，手机立即处理；随后两次重连把 W1/W2 补齐为 `phone+watch`。

### 8. 两种终端协议

- **旧 UART（可分片蓝牙串口形态）**：每帧 `[UInt16BE 长度 L（不含头）][L 字节 UTF-8 JSON]`；
  `createUartFramer` 处理半帧、粘包、任意切点；`fragmentBuffer` 可按任意大小切片。
  台架 `data/inputs.json` 的 `uart` 两段 hex 拼出的帧长度字段为 84，JSON 正是 `replies[1]`。
- **新式 v2 来件（带确认）**：`{v:2,mid,type:'command'|'ack'|'receipt'|'report',ref?,from,to,payload}`；
  命令带 `mid`，接收方自动回 `ack{ref}`，`V2Router.sendCommand(...,{awaitAck:true})` 按 mid 匹配
  并带超时；业务 `armed/fired` 在 `receipt/report.payload` 中，与传输 ack 分离。
- 链路抽象 `MemoryLink`（同步确定性投递，测试/`demo:memory`）与 `SocketLink`
  （真实 `node:net` loopback TCP，`npm run demo` 默认，子进程 e2e 测试覆盖）。

### 9. 合成时间是“真正推进”的

`SimWorld.advanceTo()` 逐分钟步进并驱动统一分钟泵：信息 fabric 到期投递 → 手机兜底到点震动 →
各腕表按自身语义触发（旧机按时区墙钟分钟相等 + 一次性；新机按绝对 `at <= now`）→ 客舱在窗口内呈现。
场景从 00:19 逐分钟推进到 00:33 产生全部关键震动，再推进到 01:35 穿过回拨重复小时做防重复巡检。
`jumpTo()` 仅用于脚本化接触定位，不触发调度。

## 测试

```bash
npm test
```

`node --test` 自动运行 `test/*.test.mjs`，共 32 个用例：

- `fixtures.test.mjs` / `loopback.test.mjs`：仓库既有验收（资料关键事实、TCP 分片传输），未改动。
- `time-dst.test.mjs`：回拨双候选、春令空集、偏移裁决、boot/tick 证据。
- `protocol.test.mjs`：UART 流式重组/分片/粘包/真实 hex、v2 ack 与 report。
- `domain`/`ledger-invariants.test.mjs`：修订守卫、旅客状态保护、三分类、跨端去重、兜底不撤销、
  槽位策略、半写恢复、覆盖分诊。
- `device-sim.test.mjs`：旧机 SET/READ/armed 字段、tick=7 精确触发、重启保槽、重复小时不重震、
  朴素本地槽在第一次重复触发的局限、新机绝对触发。
- `fixture-loader.test.mjs`：`data/inputs.json` 装载与歧义保留。
- `scenario-e2e.test.mjs`：内存模式 13 项场景断言 + 子进程运行 `demo --json`（TCP）与 `analyze --json`。

## 扩展另一份资料

`npm run analyze -- <path>` 接受与 `data/inputs.json` 同构的 JSON（`devices/notices/reserved/contact/
delivery/replies/uart`）。`runScenario({ inputs, transport })` 也可在测试或其它接线中复用。
所有模块均为 ESM、无第三方依赖，可直接被 Node 22 导入。
