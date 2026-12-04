# 设备资料

旅行通知使用 RFC 3339 绝对时刻并附 IANA 区域。同一通知的 notice 与 revision 绑定生效时段。领提醒的期限以 boarding 及指定 leadMinutes 计算。已实际收到的提示另有用户确认消息。旅客了解到的下一指引还与通知实际到达有关。
legacy UART 每帧为两字节大端长度（不含头）加 UTF-8 JSON，桥转送任意长度的片段。旧机动作 SET/READ，回报 {slot,op,tick,boot,local}。slot 为从 0 起的槽号，tick 是启动内 16 位分钟计数，local 只给日期时分。必须同时使用台账中的设备时区、时间接触区间和计数确认证据，分钟重复时两次均有物理可能。新机动作也可按 slot 使用，回执可附 reminder、revision 和 at（RFC 3339），还有是否实际震动的 fired 标志。offer 是可尝试写入，armed 是设备真正保存，fired 是模拟设备已经执行。contact 声明通信可用，不说明是否完成写入。
