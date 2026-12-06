# 设备资料

旅行通知使用 RFC 3339 绝对时刻并附 IANA 区域。同一通知的 notice 与 revision 绑定生效时段。领提醒的期限以 boarding 及指定 leadMinutes 计算。已实际收到的提示另有用户确认消息。旅客了解到的下一指引还与通知实际到达有关。
legacy UART 每帧为两字节大端长度（不含头）加 UTF-8 JSON，桥转送任意长度的片段。旧机动作 SET/READ，回报 {slot,op,tick,boot,local}。slot 为从 0 起的槽号，tick 是启动内 16 位分钟计数，local 只给日期时分。必须同时使用台账中的设备时区、时间接触区间和计数确认证据，分钟重复时两次均有物理可能。新机动作也可按 slot 使用，回执可附 reminder、revision 和 at（RFC 3339），还有是否实际震动的 fired 标志。offer 是可尝试写入，armed 是设备真正保存，fired 是模拟设备已经执行。contact 声明通信可用，不说明是否完成写入。

## 本项目实现的协议面（src/transport）

- 旧 UART 帧编解码与流式重组见 `src/transport/uart.mjs`：长度字段为载荷字节数（不含 2 字节头），`createUartFramer()` 支持半帧等待、任意分片与多帧粘包；`data/inputs.json` 的 `uart` 两段 hex 即按此重组为 `replies[1]`（长度 0x0054=84）。
- 旧机在 SET/READ 之外支持 `{op:"SYNC", at}` 时钟同步，回执 `{watch,boot,op:"sync",tick,local}`；SYNC 只用于对齐合成时钟并为台账提供 boot 起始证据，不改变“旧机只存本地标签”的约束。
- 新机走同一长度分帧承载 v2 信封：`{v:2,mid,type:"command"|"ack"|"receipt"|"report",ref?,from,to,payload}`。命令自动回传输层 `ack{ref:mid}`；`SET` 的业务结果在 `receipt.payload`（即台架 `replies[2]` 形态：`{watch,boot,slot,op:"armed",revision,reminder,at}`）；震动为 `report.payload` 且带 `fired:true`。传输 ack 与业务 armed/fired 在台账中分别记录。
- 链路有两种：`MemoryLink`（同步确定性投递，用于测试与 `npm run demo:memory`）与基于 `node:net` 的 `SocketLink`/`listenTcp`/`connectTcp`（127.0.0.1 真实 loopback，`npm run demo` 默认；手机作为拨号端、腕表为监听端，接触窗口结束即关闭连接，重连新建连接）。
- 台架资料的消费入口：`scripts/analyze.mjs`（只读分析）与 `src/sim/scenario.mjs`（按 `contact/delivery/replies/uart` 编排可运行场景）。

