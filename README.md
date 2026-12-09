# 流星观测夜班复核台

志愿站把相机记录带回观测站。台席需要知道哪些记录到齐、哪些时刻可按当地时段核对、哪些痕迹可能是不同站看到的同一次现象，以及现在的结论是否还能用原始字节复算。这里的地点、年月、设备、观测值和判据均为离线合成样本。跨站匹配是整理线索，不能用于天文定轨。

## 运行

使用 Node.js 22。首次开发安装锁定的编译依赖后，运行以下命令。

\`\`\`sh
npm ci
npm test
npm run build
npm run acceptance
\`\`\`

生成三处观测站的输入流，分块读取后核对夜班观测。

\`\`\`sh
work=$(mktemp -d)
npm start -- encode --entries samples/pine.json --out "$work/pine.wire"
npm start -- encode --entries samples/bluff.json --out "$work/bluff.wire"
npm start -- encode --entries samples/west.json --out "$work/west.wire"
npm start -- review --plan samples/night.json --capture "Pine=$work/pine.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" --chunk 1
\`\`\`

- \`compare\` 同样接收计划和各站原件，用 \`--widths 1,11,4096\` 对照完整结果。
- \`explain\` 加 \`--id Pine:3\` 查看一条观测的资格判定、候选归属、原帧区间和原字节。
- \`issue\` 加 \`--out\` 指定新文件，为收齐的夜班签发可重算清单。
- \`verify\` 加 \`--edition\` 复算清单。内容或证据有偏差时显示原因并以退出状态 3 结束。
- 原始资料不齐仍可用 \`review\` 读取定位信息。缺件、缺封口或序号异常都会阻止签发。

## 通讯与台账

每帧用 0x7e 定界。帧体中的 0x7e、0x7d 以 0x7d 加上字节异或 0x20 表示。解转义后，帧体依次为一字节版本、一字节类型、两字节大端长度、最多 4096 字节 UTF-8 JSON，以及覆盖前述内容的大端 CRC-32。相邻帧可共享一个分界字节。区间按原始文件的字节从零算起，含起点、不含终点。CRC 检查偶然损伤，SHA-256 支持复算和原字节对照。

同一站在同一夜班交一份设备记录。类型 1 至 5 依次为 \`open\`、\`sync\`、\`sky\`、\`streak\` 和 \`close\`。数据从序号 1 连续递增，设备毫秒刻度不回拨。原字节完全一致的序号重发只记一次；同号异文时对应记录不进入候选。时间校准只在有效锚点之间使用，端点有各自误差，窗口外不外推。整个误差范围必须落入计划观测时窗。合格的观测还需设备无遮挡、天气可用、像面长度足够。设备状态区间左闭右开，重叠观测状态存在分歧时进入复核。

同一区域内的不同场站按时钟范围和方向筛出候选。要标成同次观测，成员必须来自不同站、每对均能核对，且计入误差后仍满足时间门限。连带相邻、同站竞争和时间条件不确定的组进入值班清单。覆盖时间以每站测得的有效时段为基础，去除不可证实边缘和状态冲突，把两个或更多站的共同观测时段按时线合并。
