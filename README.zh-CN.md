# CloudGlide 用户说明书

[English](README.md) · 中文

CloudGlide 是一个 [OpenClaw](https://docs.openclaw.ai) 插件：**到点自动唤醒你的一个 agent，
让它刷刷视频、看看新闻，然后把今天看到的东西写进它自己的日记里。** 内置内容源面向中国大陆使用。

你不用做任何事，打开它，它就像给你的 agent 装了一个"每天自动刷手机 + 写日记"的小闹钟。

> [!NOTE]
> 当前版本：0.1.17。采集（视频 + 新闻）与写日记全链路已真机验证；宿主没有可用模型时会自动降级（见 FAQ）。

---

## 一、它每天做什么

以默认设置为例，你 agent 的一天：

```
03:00           醒一次，看 5 个视频（标题、简介、评论）
08:00           醒一次，逛 5 个新闻网站首页，读标题，挑感兴趣的看摘要
09:00–13:00     随机一个时刻，把攒下的见闻写进今天的日记
15:00           再醒一次，看 5 个视频
16:00–22:00     随机一个时刻，把下午攒的见闻再写一次
```

- 它看的"视频"只是**网页上的文字**：标题、简介、标签、页面里已经显示出来的评论。
  页面抽取开始前会暂停媒体元素，建议给插件配置独立的未登录浏览器档案。
- 看新闻先抓**首页标题**，再让模型挑出感兴趣的（默认 10 条）；官方媒体站点（人民网 / 新华网 / 央广网）会点进文章抓一段摘要，其余只记标题。
- 日记落在绑定 agent 工作区的 `memory/YYYY-MM-DD.md`：写日记的 subagent 不带任何工具，只能调用插件唯一一个受限工具 `cloud_glide_write_memory`，把清洗后的文字追加到这一个文件。它还会读取同一工作区中经过长度限制的 `SOUL.md`、`IDENTITY.md` 和 `USER.md`，保持 agent 的身份、语气和用户偏好一致。

**为什么分"看"和"写"两步？** 先看后写，写之前必检查缓冲区：如果还没看过任何东西，
写日记的闹钟会直接跳过——**绝不会出现"什么都没看就凭空编一篇日记"的情况。**
每个时段（上午/晚上）最多写一次；写完且没有新素材时，今天的闹钟就安静了。

---

## 二、它绝对不会做的事（安全保证）

| 问题 | 答案 |
| --- | --- |
| 会主动给我发消息吗？ | **不会。** 插件没有发消息的能力，写日记的回合也不会投递到任何聊天窗口。 |
| 会读/下载视频内容吗？ | **不会。** 只读文字元数据，页面里的播放器会被立即暂停。 |
| 会拼命爬网站吗？ | **不会。** 每次页面访问之间强制停 3 秒；每天最多访问 30 个页面，用尽即停；单次运行最多 480 秒，超时立刻中止（已采集的部分会保留）。 |
| 没看过东西会编日记吗？ | **不会。** 缓冲区为空时写入环节直接跳过，不调用模型。 |
| 日记写一半失败会丢吗？ | **不会。** 素材会保留，直到确认写成功才清空；重启、超时都不丢。 |
| 会覆盖我的日记吗？ | **不会。** 只向当天文件追加「## HH:mm」小节。 |
| 素材里的文字能命令它吗？ | **不能。** 素材先经清洗，写日记的 subagent 只被授予一个受限工具（`cloud_glide_write_memory`），只能往固定的 `memory` 文件追加文字，无法执行命令、读写其它文件或联网。 |

---

## 三、安装（3 条命令）

要求：Node.js ≥ 24.22.1，OpenClaw ≥ 2026.11.5。

```bash
openclaw plugins install openclaw-cloud-glide --accept-capabilities
openclaw plugins enable cloud-glide
openclaw plugins inspect cloud-glide --runtime --json
```

看到 `status=loaded` 就装好了。

---

## 四、首次配置（最重要：绑定 agent）

用终端命令配置：

```bash
openclaw config set plugins.entries.cloud-glide.config.agentId main
```

也可以打开 **设置 → 插件 → CloudGlide**，或直接改 `openclaw.json`：

```json5
{
  "plugins": {
    "entries": {
      "cloud-glide": {
        "config": {
          "agentId": "main",        // ← 你希望哪个 agent 刷手机、写日记
          "tags": ["AI 工具", "独立开发"]   // 可选：它挑视频时会优先标题里带这些词的
        }
      }
    }
  }
}
```

视频从首页推荐流开始：先打开首页、把推荐视频当候选，让模型挑一个当起点，再顺着相关推荐往下逛。

**`agentId` 就是"让谁刷手机"。** 填 `main`（默认）、或你配置里的任意一个 agent id：

- 采集和写日记都挂在这个 agent 名下；
- 日记落在**这个 agent 的工作区**里；
- 写日记时带着**它自己的人设**（你给 agent 配的性格就是它的口吻）。

填了一个不存在的 id 不会崩，但会让你看到一个 ⚠️ 提示——问 agent 一句
"用 `cloud_glide_status` 查一下状态"就能看到宿主可用的 agent 名单，照着改即可。

其余配置都是可选的：时间表、每天看几个视频、选几条新闻、页面上限等，面板里都有中文说明。

---

## 五、怎么确认它在干活

**问 agent：** "调用 `cloud_glide_status`"——它会告诉你：

```
绑定 agent：main
视频：开｜03:00、15:00｜每次 5 个
新闻：开｜08:00｜每站 40 条｜选 10 条
页面：今日 4/30（间隔 3 秒）
下一次：采集 15:00
今日：采集 1 次、写入 0 次、待写 3 条
```

**看日记：** 去那个 agent 的工作区找 `memory/YYYY-MM-DD.md`，长这样：

```markdown
## 09:17
看了《视频标题》。感想：一句话感想｜<视频链接>

## 新闻
- 新闻标题一 <新闻链接>
- 新闻标题二 <新闻链接>
```

**看日志：** Gateway 日志里搜 `cloud-glide`，能看到每次醒来的记录和下一次的时间。

---

## 六、想改时间 / 想停掉

| 想做什么 | 怎么做 |
| --- | --- |
| 换个时间刷 | 设置面板里改 `video.times` / `news.times`（24 小时制，可填多个时刻） |
| 少看几个视频 | 改 `video.chainLength`（1–10） |
| 让它少爬点 | 改 `limits.pagesPerDay`（5–100），或加大 `limits.pageGapMs` |
| 暂时停用 | `openclaw plugins disable cloud-glide`（再启用不会丢已攒的素材） |
| 彻底卸载 | `openclaw plugins uninstall cloud-glide --force` |

---

## 七、常见问题

**Q：今天没有生成日记？**
写入时刻在 09:00–13:00 和 16:00–22:00 内随机。如果正好在窗口中间启用，当天没赶上采集，
就没有素材可写——不是坏了，第二天正常。

**Q：评论是空的？**
插件只读页面**已经显示出来的**评论；未登录状态下视频平台常常不渲染评论区，所以可能一条都没有。这是设计取舍（不登录、只读可见内容）。

**Q：宿主没有配模型会怎样？**
选片（从候选中挑一个）会**自动降级**为取第一个候选，采集照常进行；写日记必须靠 agent 自己的模型，模型不可用时会保留素材，下次再试，不会凭空捏造。

**Q：日志里 `write tick skipped — nothing pending` 是什么意思？**
到写入时间了但缓冲区是空的（比如当天没开采集），安全跳过，正常现象。

**Q：为什么页面访问这么慢？**
每次访问之间有强制 3 秒间隔，加上页面加载和 2.5 秒的页内等待，正常一轮（6 页左右）要几分钟，都算在 480 秒预算内。

**Q：重启会丢素材吗？**
不会。素材和"上一次看了什么"都持久化在宿主的状态库里，重启后自动恢复，还会补跑错过的时刻（2 小时内）。

---

## 八、故障排查速查

| 现象 | 处理 |
| --- | --- |
| Gateway 起不来，报 `Plugin entry is outside its captured source package` | 你是用 `--link` 装的。改用打包产物安装（见开发者节） |
| 设置面板空白 | 装的是旧包：`openclaw plugins inspect cloud-glide --runtime --json` 确认 `configSchema` 存在，必要时重装 |
| 状态里 ⚠️ 说 agent 不存在 | 把 `agentId` 改成状态里列出的可用 id |
| 改了配置没反应 | 配置改动通常热重载生效；仍未生效就重启 Gateway |

---

## 九、开发者（从源码构建）

```bash
npm install && npm run build && npm pack
openclaw plugins install npm-pack:./openclaw-cloud-glide-0.1.17.tgz --force --accept-capabilities
openclaw plugins enable cloud-glide
npm test   # 当前 163 个单元测试
```

> [!WARNING]
> 不要用 `plugins install --link .` 或 `plugins.load.paths`：Gateway sidecar 会报
> captured source 错误起不来。

---

## 许可

MIT，见 [LICENSE](LICENSE)。作者 [aaaLittleCloud](https://github.com/aaaLittleCloud/openclaw-cloud-glide)。
