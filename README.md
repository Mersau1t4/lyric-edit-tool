# 歌词校时器 · 开发交接

这个仓库提供纯歌词 MV 校时器的编辑核心和主音轨播放接口。产品目标和第一版验收见 [设计方案](docs/设计方案.md)。页面由 Claude 接入。三个脚本可直接通过本地 HTML 的普通 `script` 标签加载，无需 npm 安装或启动服务器。

## 从页面接入

在仓库根目录创建页面时，按下面的顺序加载。将页面脚本放在它们后面。

```html
<script src="./src/lrc.js"></script>
<script src="./src/editor.js"></script>
<script src="./src/transport.js"></script>
```

以下代码在用户选择文件后执行。示例使用 UTF-8 歌词。解码器返回的音频缓冲区是当前播放时间轴。

```js
const {document: lyrics, warnings} = LyricLrc.parse(await lyricFile.text());
const audio = new AudioContext();
const buffer = await audio.decodeAudioData(await audioFile.arrayBuffer());
const deck = LyricTransport.create(audio, buffer);
const session = LyricEditor.create(lyrics, {durationMs: deck.durationMs});

// 在「开始打点」按钮的点击回调里执行
await audio.resume();
session.begin(0, "sustain");
deck.seek(0);
deck.play();

// 在打点模式的空格 keydown 回调里执行，页面先过滤输入框及 event.repeat
function onTap(event, compensationMs) {
  session.tap(deck.positionAt(event.timeStamp), compensationMs, deck.rate);
  return session.snapshot();
}

// 用户请求导出时，text 为 null 表示需要处理 pending 或 conflicts
const result = session.exportLrc();
```

## 编辑接口

| 调用 | 约定 |
| --- | --- |
| `LyricLrc.parse(text)` | 接受 Unicode 歌词文本，返回文档和导入警告。支持多行时间戳、全局偏移、元数据及增强 LRC。多余的逐字时间会产生带源文件行号的警告。 |
| `session.begin(index, mode)` | 行索引从 0 开始。普通打点用 `normal`，拖音打点用 `sustain`。自动跳过无需打点行。 |
| `session.tap(heardMs, compensationMs, rate)` | 使用事件发生时耳朵听到的原曲位置。核心按播放速度扣除打点补偿，自动推进到下一标记或下一行。游标到达结尾时返回 false。 |
| `session.skip()` / `session.skip(true)` | 前者将整行留待补打。后者在已记开唱的拖音行放弃尾部打点，保留开唱。 |
| `session.snapshot()` | 获取可读写的独立副本，含 `document`、`mode` 和 `cursor`。游标 `index === -1` 表示没有当前打点行。 |
| `session.setText(index, text)` | 修改歌词并保持尾段字符数，按可见字符计算。 |
| `session.shift(indices, deltaMs)` | 页面把选择范围换算为行索引数组。三个点一起移动，重复索引只移动一次。发生冲突时整次移动取消，返回冲突行号。 |
| `session.edit(draft => { ... })` | 同步事务。可调整尾段切分位置、标记无需打点或修改某个时间。修改草稿后自动提交为一步。拖动期间先显示预览，释放鼠标时提交。 |
| `session.undo()` / `session.redo()` | 同时还原文档和打点游标，最多保留 100 步撤销。 |
| `session.inspect()` / `session.exportLrc(options)` | `pending` 是从 1 开始的行号数组，`conflicts` 是含 `line` 和 `code` 的记录。导出成功时 `text` 是 LRC 文本，否则为 null。默认增强 LRC。普通 LRC 传 `{plain: true}`，用户确认估算后传 `{estimate: true}`。估算只写入导出副本。 |
| `deck.play() / pause() / seek(ms) / setRate(rate)` | 播放主音轨。换歌时先暂停旧播放实例。页面负责响应用户手势恢复 AudioContext，退出时关闭 AudioContext。 |
| `deck.positionAt(eventMs)` | 返回原曲毫秒位置。按键传浏览器事件时间，播放头可省略参数。优先使用输出时间戳，缺失时降级为浏览器延迟估计。 |
| `LyricEditor.loopRange(pointMs, durationMs)` | 返回精修循环的起止毫秒，范围截在音频边界内。 |

### 文档与时间精度

文档结构是 `{version: 1, metadata, rows}`，可以用 JSON 序列化保存。每行含 `text`、`startMs`、`exempt` 和 `tail`。普通行的 `tail` 为 null。拖音行的 `tail` 为 `{index, startMs, endMs}`，其中 `index` 是尾段在 JS 字符串中的切分位置，可直接传给 `slice`。未知时间为 null，0 表示音频起点。恢复文档时用 `LyricEditor.create(document, {durationMs})` 新建会话。

内部保存整数毫秒，导出时舍入到百分之一秒。若舍入会让同一句的两个标记重合，导出返回冲突。估算开头缺失行时，从 0 到首个已知点均分。整首无时间时，从 0 开始每 2 秒排一句。超出音频时长的估算会返回冲突。

### 后续接线与验证

- 页面需要实现文件选择、波形绘制、快捷键、三秒预卷、提示音、循环调度和字幕预览。连续微调可以在界面暂存，停手后调用一次 `edit`。拆句、合句涉及行索引变化，应同步更新选中行和打点游标。
- 浏览器本地草稿存取、GBK / Shift-JIS 编码识别、人声辅轨和节拍器校准已在页面层实现，见 [页面说明](docs/页面说明.md)。
- MP3 解码延迟的检测与 ffmpeg 对照仍待实现。当前播放层直接使用浏览器解码结果。设计方案中的 5 毫秒对齐、真人打点精度及 MV 帧级验收均需用实际素材验证。

## 运行核心测试

在仓库根目录用 Node.js 22 或更新版本运行：

```sh
node --test
```

测试覆盖脚本加载、LRC 往返、三点打点、局部补打、批量移动与撤销、顺序冲突、导出舍入，以及模拟音频时钟下的按键定位、暂停和变速。用户打开成品网页时无需 Node.js。

页面的端到端测试在 `e2e/` 下，需要先 `npm install` 再 `npm run test:e2e`，说明见 [前端交接](docs/前端交接.md#测试)。
