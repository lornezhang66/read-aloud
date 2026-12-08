# Read Aloud for Orca

**朗读 Orca 侧边栏插件** — 在侧边栏里逐句朗读 AI 回复：自动清洗 Markdown 噪音、智能分句、逐句高亮跟读，为阅读障碍（dyslexia）与 ADHD 用户降低长回复的阅读负担。

**Read Aloud** is an Orca sidebar plugin that reads AI replies out loud, sentence by sentence, with live highlighting — built for readers with dyslexia or ADHD who lose their place in long answers.

## 功能亮点 / Highlights

- **Markdown 清洗**：标题、加粗/斜体、列表、表格、行内代码、链接（`[文字](url)` → 文字，裸 URL → "链接"）、脚注、HTML 标签、emoji 全部自动清理；**代码块默认跳过**，列表中只显示一条淡色占位提示，绝不逐字符朗读代码
- **智能分句**：按中文句读（。！？；）与英文句末标点切分为易跟读的短句；过长的句子在逗号/顿号处二次拆分；缩写与小数（`e.g.`、`3.14`）不会被误切断
- **逐句高亮跟读**：当前句在列表中明显高亮，切句即推送；点击任意一句立刻打断并从该句开始
- **秒停/暂停/跳句/变速**：停止即刻杀掉播报进程（无叠音）；语速 `1.0x / 1.25x / 1.5x` 立即生效（当前句按新语速重读）
- **双引擎，自动降级**：
  - **Edge 神经语音**（`zh-CN-XiaoxiaoNeural` 等，在线）：纯 Node 直连微软服务（自实现 WebSocket 与 Sec-MS-GEC v2 DRM token，零第三方依赖），音频边播边预取，句间几乎无停顿
  - **系统离线语音**：Windows 用 SAPI（`System.Speech`，中文音色如 Huihui + 语速 `Rate`），macOS 用 `say`，Linux 用 `espeak-ng` / `spd-say`
  - 引擎设为 **自动** 时优先 Edge，网络/协议失败自动回退系统语音并在面板提示当前引擎
- **复制即读**：默认开启剪贴板监听（约 800ms 轻量轮询），复制新文本自动开读；复制代码前可在面板一键关闭
- **状态栏集成**：底部状态栏显示 `待机 / 朗读中 2/8 / 已暂停 2/8`，点击即播/停
- **偏好持久化**：引擎、语速、音色、复制自动开读、跳过代码块均存入 Orca Settings（`settings:own`），与面板实时同步

## 安装 / Install

**从文件夹加载（开发）**

```sh
orca plugin dev load ./read-aloud
```

首次加载会请求授权（trusted-worker + storage/settings 能力），确认后生效。

**从 Git 仓库安装（发布后）**

```sh
orca plugin install https://github.com/<owner>/orca-read-aloud
```

**要求 / Requirements**

- Orca `>= 1.4.248`（桌面版）
- 无任何 npm 依赖、无需构建（Orca 直接加载 `.ts`/`.tsx` 源码）
- Edge 神经语音需要网络；离线环境自动回退系统语音
- Linux 上 Edge 引擎需系统有 `mpv` / `ffplay` / `mpg123` 之一播放 mp3

## 使用 / Usage

1. 复制任意 AI 回复（点聊天气泡的复制图标，或选中文本复制）
2. 剪贴板出现新文本 → 自动开始朗读；或按 `Alt+R` / 面板"读剪贴板"按钮手动触发
3. 面板列表中当前句高亮，走神了就点回当前句或任意一句
4. `Alt+R` 随时暂停/继续；面板或状态栏可立即停止

**命令 / Commands**

| 命令 | 快捷键 | 说明 |
| --- | --- | --- |
| `Read Aloud: 播放/暂停` | `Alt+R` | 播放、暂停、继续；待机且已有内容时重播 |
| `Read Aloud: 朗读剪贴板` | — | 读当前剪贴板并开始朗读 |
| `Read Aloud: 停止朗读` | — | 立即停止并复位 |

## 权限说明 / Permissions

| 能力 | 用途 |
| --- | --- |
| `storage:own` | 记住上一次朗读的文本（重启面板后可重播） |
| `settings:own` | 保存引擎/语速/音色/开关偏好 |

插件**没有**网络能力声明、不读取工作区/终端/Agent 内容；朗读引擎与剪贴板访问发生在插件自己的本地 Node worker 进程内（`trusted-worker`），剪贴板内容不会被发送到除所选 TTS 引擎之外的任何服务（Edge 神经语音会将待读句子文本发送到微软语音服务，如需完全离线请把引擎设为"系统离线语音"）。

The plugin asks only for its own storage and settings. Clipboard access and TTS run inside the plugin's local worker process. With the Edge engine, sentence text is sent to Microsoft's speech service; choose the system engine for a fully offline experience.

## 设置 / Settings

在 Orca Settings → Read Aloud 下可调：

- **语音引擎**：自动（Edge 优先，失败回退）/ 仅 Edge / 仅系统离线
- **语速**：1.0x / 1.25x / 1.5x
- **音色**：留空用引擎默认（Edge 默认 `zh-CN-XiaoxiaoNeural`）；也可在面板下拉切换
- **复制自动开读**、**跳过代码块**

## 开发 / Development

```sh
orca plugin types .          # 生成 .orca/types（tsconfig 已引用）
npx tsc -p .                 # 类型检查
orca plugin test . --json    # 单测：清洗/分句、播放状态机、worker、panel 交互
orca plugin check . --json   # 渲染面板（含 worker，按 panel.check.ts 场景）
orca plugin validate . --json
orca plugin inspect . --json # 汇总贡献点与权限
orca plugin dev watch .      # 加载进 Orca，热重载 + 截图
```

架构：`src/protocol.ts`（panel↔worker 契约）· `src/text.ts`（清洗+分句纯函数）· `src/playback.ts`（播放状态机，speaker 可注入）· `src/speech/`（Edge-TTS、SAPI、say、espeak、MCI 播放器）· `src/clipboard.ts` · `src/worker.ts`（路由/轮询/命令/状态栏）· `src/panel.tsx`（components 面板）。

## 发布到 Orca Catalog / Publishing

```sh
# 1. 推送仓库（替换为你的 GitHub 仓库地址）
git remote add origin https://github.com/<owner>/orca-read-aloud.git
git push -u origin main
git tag v0.1.0 && git push origin v0.1.0

# 2. 仓库主题加上 orca-plugin（Catalog 抓取标记）
gh repo edit --add-topic orca-plugin

# 3. 生成 Catalog 条目（把输出贴到 Orca 官方插件库的提交 PR 中）
orca plugin release-entry . --json
```

## License

MIT — see [LICENSE](./LICENSE).
