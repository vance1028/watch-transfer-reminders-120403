# 离线腕表换乘提醒

手机和腕表在机内、转机大厅分段接触。旅行数据为虚构，日期刻意包含夏令时回拨。

[设备资料](protocol.md) 说明输入格式和台架约定，合成记录见 `data/inputs.json`。

使用 Node.js 22.14.0，运行依赖来自 Node.js 标准库。

- `npm ci --offline --ignore-scripts --no-audit` 核对锁文件。
- `npm run build` 检查资料浏览脚本的语法。
- `npm run inspect` 列出本地来件类型及条数。可用 `npm run inspect -- <本地JSON路径>` 读取另一份同格式资料。
- `npm test` 核对合成资料的关键事实并检查本机 TCP 资料传输。

可用 `docker build -t watch-transfer-reminders .` 构建固定版本环境，再运行 `docker run --rm --network none watch-transfer-reminders`。
