# 歌词校时器

给纯歌词 MV 做准备的本地校时工具：边听歌边按空格，给每句歌词打上开唱时间；拖长音的句子可以再记下尾字开唱和唱完的时间。结果导出为 LRC，供后续制作 MV 使用。

全部在浏览器里离线运行，音频只在本机解码，不上传。

## 使用

用 Chrome 或 Edge 直接打开仓库根目录的 `index.html`。不需要安装、服务器或网络。

1. **载入**：把音频和歌词拖进窗口，或点「打开音频」「打开歌词」。
   - 音频支持 MP3、WAV、FLAC、M4A 等。
   - 歌词可以是 LRC，也可以是没有时间的纯文本，会自动识别 UTF-8、GBK、Shift-JIS 编码。
2. **打点**：选中一句，按 **T** 进入打点（只记开唱），按 **Y** 进入拖音打点（依次记开唱、尾字开唱、唱完）。
   - 默认循环播放当前句，听到起音就按空格，可以反复重敲；按 ↑ / ↓ 换句。
   - 按 **L** 切换为连续打点：一路播下去，一句接一句敲。
3. **精修**：双击歌词或时间轴上的标记，循环播放标记附近，用 ← / → 每次微调 10 毫秒（按住 Shift 为 50 毫秒）。
   - 也可以在时间轴上直接拖竖线或歌词块边缘；按住 Alt 拖歌词块可以整句移动。
4. **检查**：顶栏显示「已校 x / y」。有待打点或顺序冲突时会显示计数，点击跳到对应行；歌词列表也可以按「待打点」「冲突」筛选。
5. **导出**：点「导出 LRC」。
   - 有冲突时先去修改。
   - 有待打点行时，可以返回补打，或按前后句估算后导出（估算只写进导出文件）。
   - 默认导出增强 LRC，拖音行写成 `[00:40.00]我是一<00:48.00>个<00:50.00>`，也可以选普通 LRC。

每次修改都会自动存草稿到浏览器本地。下次打开同一首音频时，会询问是否恢复。

页面右上角的「快捷键」按钮列出全部快捷键。打点补偿可以用「校准」按节拍器测出。

## 文档

| 文档 | 内容 |
| --- | --- |
| [页面说明](docs/页面说明.md) | 界面、各模式的操作和快捷键、导出与草稿的规则 |
| [设计方案](docs/设计方案.md) | 产品目标、设计决定和第一版验收标准 |
| [前端交接](docs/前端交接.md) | 页面代码结构、状态与修改入口、测试、改代码时的注意事项 |
| [需求：打点时循环播放本句](docs/需求-打点循环本句.md) | 循环打点的需求记录（已实现） |

## 目录

```text
index.html          页面入口
app/                页面：util.js、audio.js、waveform.js、main.js、style.css
src/                编辑核心：lrc.js（LRC 解析与导出）、editor.js（编辑会话）、transport.js（主轨播放）
test/               核心测试（node --test）
e2e/                页面端到端测试（Playwright）
docs/               文档
```

## 测试

需要 Node.js 22 或更新版本。只用页面的话不需要 Node.js。

核心测试，覆盖 LRC 往返、三点打点、局部补打、批量移动与撤销、顺序冲突、导出舍入，以及模拟音频时钟下的按键定位、暂停和变速：

```sh
npm test
```

页面端到端测试，用无界面浏览器操作真实页面：

```sh
npm install
npm run test:e2e
```

`npm install` 只装 Playwright 一个开发依赖。测试依次尝试 Playwright 自带的 Chromium、本机的 Edge、Chrome。Windows 一般装有 Edge，不用另外下载浏览器。详见 [前端交接 · 测试](docs/前端交接.md#测试)。

## 已知问题与待办

- **MP3 解码延迟**：MP3 开头的编码器延迟可能让时间整体偏移几十毫秒，检测和与 ffmpeg 的对照还没做。当前直接使用浏览器的解码结果。
- **实测**：没有在真实设备和耳机（尤其是蓝牙耳机）上测过打点延迟。设计方案中的 5 毫秒对齐、真人打点精度和 MV 帧级验收，都需要用实际素材验证。
- **打包**：计划打包成 exe，还没试。打包后草稿存储（localStorage）的行为要重新确认。
- **核心问题**：
  - `session.shift` 在文档里已有冲突时拒绝一切移动，即使要移动的行和冲突无关。页面的整句移动已绕开。
  - `LyricLrc.parse` 把一行多个时间戳展开后不按时间排序。例如 `[00:10.00][00:50.00]副歌` 后面接 `[00:20.00]主歌`，导入后会报顺序冲突。

## 开发：编辑核心

`src/` 下的三个脚本提供编辑核心和主音轨播放接口。它们可以直接用普通 `script` 标签加载，页面脚本放在它们后面：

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

### 编辑接口

| 调用 | 约定 |
| --- | --- |
| `LyricLrc.parse(text)` | 接受 Unicode 歌词文本，返回文档和导入警告。支持多行时间戳、全局偏移、元数据及增强 LRC。多余的逐字时间会产生带源文件行号的警告。 |
| `session.begin(index, mode)` | 行索引从 0 开始。普通打点用 `normal`，拖音打点用 `sustain`。自动跳过无需打点行。 |
| `session.tap(heardMs, compensationMs, rate)` | 使用事件发生时耳朵听到的原曲位置。核心按播放速度扣除打点补偿，自动推进到下一标记或下一行。游标到达结尾时返回 false。 |
| `session.skip()` / `session.skip(true)` | 前者清空本行时间、留待补打并换到下一行。后者在已记开唱的拖音行放弃尾部打点，保留开唱。 |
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

页面层在核心之上做的事（文件与编码、波形、快捷键、循环调度、预览、草稿、人声辅轨、校准）见 [前端交接](docs/前端交接.md)。
