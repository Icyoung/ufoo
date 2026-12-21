# ufoo agent 表现观测

观测用于定位行为、建立基线和比较优化前后的表现。执行完成、worker 报告完成和主 agent 验收通过是三个不同的事实，不合并成一个“成功率”。指标不自动判断代码质量，也不触发重试、投递、消费消息或验收。

## 原生工具目录

使用[原生工具目录](tool-catalog.md)的前台 `model.started` 事件的 `toolCatalog` 包含模式、动作数、定义字节数和短摘要。摘要只用于比较目录变化。工具事件和账本沿用原执行器名，并为已解析动作附加 `actionId`、`logicalName`、`wireName`。按具体动作统计时使用 actionId，跨版本核对执行器时使用 toolName。私有备注正文不进入工具事件。

## 使用

```sh
# 当前项目汇总；完全本地查询，无模型请求，也不启动 daemon
ufoo metrics

# 查一个任务及其子任务，或一个 agent
ufoo metrics <task-id> --json
ufoo metrics --agent reviewer --json

# 时间窗口按运行开始时间选择，保留选中运行的完整可见生命周期
ufoo metrics --since 2026-10-11T00:00:00Z --until 2026-10-12T00:00:00Z --json

# 保存基线、之后比较
ufoo metrics --json > baseline.json
ufoo metrics --baseline baseline.json --json > comparison.json

# 从汇总定位到过程和经过脱敏的工具参数/结果
ufoo trace <task-id> --details --json
ufoo trace --agent reviewer --follow --json
```

MCP 提供只读 `read_agent_metrics`；`read_agent_trace` 的结果及 JSONL follow 状态也包含表现汇总。指标与 trace 来自同一批 journal、worker surface、报告和队列。分页只限制返回的运行记录：默认最近 20 条，`--limit` 最大 100，汇总使用全部已读取且匹配的运行。Trace 附带汇总不返回完整运行列表。

## ufoo 和 ucode 任务监控

桌面端进入项目，展开右侧「上下文 → 任务 → 任务监控」。切换 ufoo 主会话与原生 ucode，先看执行和验收，再展开最近任务查模型请求数、历史页来源及页码。面板在打开且页面可见时每 10 秒从后台线程读取一次。它从最近 100 个任务中各展示最多 8 个，汇总按全部可读样本计算。

```sh
ufoo metrics --harness
ufoo metrics --harness --follow
ufoo metrics --harness --session <session-id> --json
ufoo metrics --harness <task-id> --json
ufoo metrics --harness --since 2026-12-13T00:00:00+08:00 --limit 100 --json
```

`--follow` 每 5 秒检查一次，只输出变化。配合 `--json` 每次输出一行快照，按 Ctrl+C 退出。`--harness` 可按项目、任务、会话、Agent、模型和起止时间筛选。常规 `metrics --json` 和只读 MCP `read_agent_metrics` 返回同一份 `harness` 数据。监控不增加推理请求，不修改任务、投递、验收或历史内容。

### 一个任务最后到了哪一步

- `ufoo`、`ucode` 分别统计。按引擎和任务 ID 合并执行片段，缺少任务 ID 时使用运行 ID。系统唤醒和报告回调单独计入 `wakeRuns`，其中的历史查询计入 `wakeReads`。外部 SDK 和无法归类的运行归入 `excludedRuns`。用户追加的独立请求可能成为新任务，不能把任务数当成用户目标数。
- `execution` 给出完成、失败、取消、中断、运行、等用户、排队和未知。`completedOfFinished` 只用四类已结束任务作分母。没有已结束样本时为 `null`。片段全部完成但缺少父级结论的旧任务标未知。运行中五分钟没有新活动会记录 `stale`，这个信号不会自动判失败。
- `delivery` 单独核对主会话的 Mission 和 Worker 验收。`mission_active` 表示整件事还没交付，`reported` 还在等验收，`accepted` 才代表委派已通过。`untracked` 表示没有可关联的独立验收记录。多项工作共用一个会话时，可看 `recent[].missions` 中每个任务的完成步骤数和真正跑过检查的步骤数。旧版本或旧轮次的检查不计入当前通过数。
- 用 `ufoo metrics --harness <主任务 ID>` 复查交接。监控同时核对 Mission 的步骤记录与委派所属的 Mission，即使任务由后续唤醒派发，也能归到原主任务。沿用委派 ID 的接手只算一份。改需求后重新派发的委派单独计数，原来的退回记录保留。
- 时间范围按运行开始时间筛选。Mission 与委派反映查询当下可见的最新状态。每个任务的 `lastActivityAt` 来自可读运行事件。没有终态、来源超限或记录不全时，先看 `incomplete` 和 `warnings`，再用 `ufoo trace <task-id>` 复核。

### 旧历史有没有读回来

这里的「无压缩」指保留已持久化的原始记录供回查。当前模型输入受上下文预算限制，按完整轮次移动窗口，可以注入索引摘要，也可能截断过大的工具结果。开启辅助模型后，索引还能在后台增强。读取监控本身不启用辅助模型。

| 问题 | `harness.ufoo.history` 或 `harness.ucode.history` 中的证据 |
|---|---|
| 是否有历史离开窗口 | `withOutside` 统计存在窗口外记录的任务。`maxRawTurns` 和 `maxOutside` 是原文窗口与窗口外已索引轮次的峰值。`budgetShrinks`、`overflowRetries`、`maxEvictionLevel` 和 `limitedInputs` 区分预算收缩、溢出重试、最高退让级别和当前工具结果受限的响应。 |
| 自动召回了多少 | `candidates` 统计索引选中轮次。`included` 只统计经过裁剪并附在本轮输入、且收到模型响应的摘要。每个任务内相同轮次去重。`mapInputs` 表示附有话题地图的响应。已随原文保留的历史补充块不会当作新的召回。 |
| 模型有没有主动查 | `searches`、`searchHits`、`emptySearches` 分别记录返回候选列表、非空和空结果的次数。`details` 记录返回详情的调用。`artifact_read` 单列在 `artifacts`，它也可能读本轮产物。 |
| 能否直接定位原文 | `literalLookups` 统计成功返回定位结果的请求。`literalDelivered` 只计命中页完整进入后续成功请求的原文读取。`literalMisses`、`ambiguous`、`scanLimits` 分别代表找不到原文、多个候选和扫描超限。多候选或超限也会返回搜索列表，两种统计有交集。 |
| 查到的是否是原文 | `rawPages` 统计日志原文页。`fallbacks` 是索引回退，`metadataPages` 是只有轮次信息的页，`partial` 是仅能重建部分对话，`unknownSources` 表示旧数据没有来源。每次调用最多返回一页。一页不代表整轮。 |
| 原文是否进入后续请求 | `rawDelivered` 需在后续成功的前台请求中匹配完整工具结果。`outsideDelivered` 还要求目标在调用时位于窗口之外。`clipped`、`unconfirmed`、`errors`、`pending` 分列截断、无成功响应确认、失败和未完成。多轮反复携带同一工具结果只记一次。 |
| 和任务完成有什么关系 | `withOutsideRead` 是完整带入窗口外原文的任务数。`completedAfterOutsideRead` 是其中执行完成数。没有样本时比例为 `null`。数据只能确认模型收到输入，无法推断模型采用了它、需要回读的所有历史都已命中，或回读导致任务成功。 |
| 哪些信息不可知 | `observedInputs / responses` 表示有窗口证据的前台响应覆盖率。旧版日志、隔离调用或索引不可用时不推测带入情况。每项任务的 `history.reads` 展示最近 20 次查询。单次输入最多记录最近 64 个历史工具结果的匹配信息。 |

监控视图仅返回状态、计数、时间、关联 ID 和回读来源。记录沿用项目内运行日志，不另存一份会话正文。已有日志和 `trace --details` 可能包含项目内容，分享前请审查。Mission 快照最多读取 200 份，每份上限 2 MiB，并使用下文的总读取预算。

### 直接定位早期证据

两个原生入口都能调用 `recall_turn`。普通 `search` 只查索引。模型知道轮次时，可用 `{"mode":"detail","turn_id":"turn_12","query":"退款截止日"}` 直接跳到正文首次命中的页。显式提供 `page` 时按指定页返回，`matchPage` 标出命中页。跨页命中时另附一小段上下文，各页仍可按原顺序拼接。带 ID 但没有匹配时，`matched` 为 `false`。

只知道一段原文时，可用 `{"mode":"detail","query":"退款截止日"}`。搜索限当前入口和会话，可选 `topic` 缩小范围。无 ID 时只查已索引轮次，原文片段长度为 2 到 256 个字符。候选超过 256 轮或需要读取的日志超过 8 MiB 时返回 `scan_limit` 和索引候选。多个轮次命中时返回 `multiple_matches` 和候选 ID。选定 ID 后可以继续分页读取。索引回退、局部重建和单独的元数据页都不计入原文送达。

### 可重复验证

```sh
node test/fixtures/harness/history.cjs
node test/fixtures/harness/latency.cjs
npm test -- --runInBand --runTestsByPath test/unit/history/harnessMetrics.test.js test/unit/agent/contextEngineRegressions.test.js test/unit/agent/contextEngineV2.test.js test/unit/agent/promptCachingRequests.test.js test/unit/agent/harnessHistory.test.js
```

长会话测试在 ufoo、ucode 上分别覆盖普通滑动窗口与稳定前缀两种策略。每次执行 9 轮，检查早期原文里的特定句子在普通上下文与搜索结果中均不可见，读取详情后才出现在实际序列化请求体中。模拟前台模型返回，实际运行索引、工具、窗口、序列化和统计。另测预算裁剪、来源缺失、传输失败与任务验收。此前[36 次模型对照](coordination-evaluation.md)的旧日志没有窗口外样本，不能用于推算回读成功率。

## 指标口径

| 维度 | 观测内容 | 解释 |
|---|---|---|
| 执行 | completed、failed、cancelled、interrupted、running、waiting_user、queued | 每个 taskRunId 只计一次；恢复后续执行仍属于原运行。completedOfFinished 的分母只包括四种结束状态。 |
| 响应 | 排队、首段文字、首段思考摘要、总耗时、活动时间、等待用户时间 | 时间单位为毫秒；首段文字是已观察到的文本输出，不保证是给用户的最终回复。缺失起点/终点返回 null。 |
| 模型 | 前台调用、辅助调用、SDK turns、失败和重试 | 辅助请求按检索、摘要增强归回所属任务，前台首段文字计时沿用原口径。SDK 内部 HTTP 次数不可见。 |
| 工具 | 执行、错误、执行异常、校验拒绝、未配对调用、相同工具参数重复、loop guard 警告/停止 | 执行异常单独计数并保留副作用未知的状态。同参数重复是调查线索，合法轮询或重读也可能重复。进行中的工具及等待用户的工具可以暂时未配对；这不等于失败。 |
| 用量 | input、output、cacheRead、cacheCreation、cacheWriteByTtl | 模型请求按各 provider 的语义解析。未提供的字段保留未知。写入分档和总量可以单独核对。 |
| 缓存 | cache.hitRate、cachedTokens、promptTokens、样本和完整覆盖率 | 按 tokens 加权：命中 tokens 总量 / 同批样本的输入总量。OpenAI 的输入总量已含缓存；Anthropic 的分母为 input + cacheRead + cacheCreation。缺少缓存字段或无法确定输入口径的样本不参加缓存率计算；明确回传 cached_tokens=0 才能作为零命中样本。 |
| 上下文 | contextSelections、windowProjections、maxEvictionLevel、contextSelectMs | 记录话题召回次数与耗时、滑动窗口投影次数及触发的最高水位退让等级（0~3）。 |
| 协作 | 委派数、报告数、待验收、accepted、rejected、投递不确定、报告到验收延迟 | acceptedOfReviewed = accepted / (accepted + rejected)；没有验收样本时为 null。不会用 done 报告代替 accepted。 |
| 输出 | 流式文字量、最终回复长度、报告长度 | 按 Unicode 字符计数；报告超过协议默认 600 字符会出现 long_report 线索。最终回复与过程流分开计数。 |
| 活动 | 最后事件距今时间、队列年龄 | running 五分钟无可见事件会标出线索；模型/SDK 可能仍在工作，不自动判定卡死。排队耗时只来自 request.accepted 或精确匹配的 bus sequence。 |

每个运行记录包含 provider、model、thinking、ufoo 版本、执行循环/SDK runner 指纹、实际提示词和工具 schema 指纹、输入指纹，以及请求类型。主 agent 区分用户请求、worker 报告唤醒、独立编码任务和任务结果唤醒；无法辨认的来源保留 unknown。面板 worker 区分已指派任务和其他 bus 消息。配置记录只保留这些元数据和指纹，不新增凭据、header、URL 或提示词正文。

Provider/model、thinking、版本、执行引擎指纹、请求类型形成 cohort，API 与 SDK 分开聚合。提示词指纹包含运行时上下文，适合查明某次运行实际用了哪份输入，不应当作稳定实验分组。引擎指纹覆盖共享循环或 SDK runner 函数，不能代表整个仓库或 SDK 内部实现；依赖或其他 host/capability 改动仍需保存源码版本。

## 桌面改动审查

「设置 → Git 与安全 → 改动审查」统一控制所有项目，默认选择「必要时询问」。工作组沿用现有的任务委派、工具和回报记录。最近一次工作流的结果保存在项目的 `.ufoo/reviews/review-commit.json`。可在更改面板底部查看进度、确认范围和检查提交结果。

### 旧版文本审查试点

以下指标和项目字段仅适用于旧版文本审查服务。固定工作组的运行情况由任务记录反映。旧配置保存在项目的 `.ufoo/config.json` 中。

| 字段 | 行为 |
|---|---|
| `"changeReviewMetrics": true` | 仅在此项目记录本地试点事件。改为 `false` 后停止新增记录。 |
| `"changeReviewEnabled": false` | 禁止新预览、新审查和后续轮次。保留最近报告、停止、历史和核对能力。已发往模型的请求不能收回。 |

在项目根目录运行以下命令。查询不启动模型或 Daemon。输出窗口按事件时间计算，包含起点，排除终点。

```sh
ufoo metrics --reviews
ufoo metrics --reviews --json
ufoo metrics --reviews --since 2026-12-14T00:00:00+08:00 --until 2026-12-21T00:00:00+08:00 --json
```

| 输出 | 如何使用 |
|---|---|
| `events.project_opened`、`entry_shown` | 分别记录已启用项目的打开和右侧「更改」面板中审查入口的显示。旧版还会统计空会话入口，比较时应按版本分组。打开项目后没有启动审查的参与者也应计入试点。事件次数不能直接换算成人数。 |
| `scope_ready`、`previewToStartMs` | 可发送的预览就绪至发起审查的样本数和中位毫秒数。同一次选择中多次调整范围，取首次就绪。此值未包含安装、认证和找入口的时间。 |
| `startedTasks`、`acceptedTasks` | 分别按任务去重。同一补丁版本上从报告发起的重试和复核沿用任务 ID。只计用户明确验收，未运行测试的静态报告可以验收。窗口内验收可能来自之前启动的任务。 |
| `events` | 还包括首次启动、再次审查、请求和完成轮次、报告完成或中断、打开报告、展开证据和验收。完成一轮表示取得可解析的报告，覆盖不全仍会导致任务失败。 |
| `usage` | 对照 `observedPasses` 和 `requestedPasses` 查看有完整用量的审查轮数。仅对已知用量求和，完全缺失时返回 `null`。跨窗口返回的用量需跨窗口核对。 |
| `incomplete` | 无法读取、日志超过 16 MiB 或含损坏行时为真。未开启记录或无数据也可能全为零，不能据此推断无人使用。 |

事件写入 `.ufoo/reviews/pilot.jsonl`，仅保留事件名、时间、随机任务和轮次标识以及已知用量。程序不自动上传。自愿分享时只导出 `--reviews --json` 汇总，其中没有项目路径、标识、代码、对话或凭据。重复使用、正确判断和真实人数另由试点观察者核对。退出后可在关闭项目并确认没有在途审查时自行移除该日志。

同目录的 `current.json` 与 `review-*.json` 保存本地明文补丁和报告，与是否开启指标无关。它们用于恢复和跳转证据，请勿随指标分享。

每轮审查只发起一次模型请求，不自动重试或跟随 HTTP 重定向。停止、超时或断线后，已发送的请求仍可能计费。手动重试或独立复核前请检查范围、服务地址及预计轮次。用量记录不等同于服务商账单。

## 后续优化方法

1. 选一组固定的开发任务，保存任务说明、仓库起点、预期产物和验证命令；同时覆盖直接编码、委派、group、错误纠正和长会话。
2. 固定模型、thinking、凭据来源和任务环境；运行后保存 metrics JSON、精确任务的 trace，以及代码 diff 和验证结果。
3. 一次改一个变量，例如系统提示词、路由策略、报告约束或上下文窗口策略；复跑同一任务集。
4. 对比验收、错误和重复行为，再看耗时、用量及输出长度；同时人工检查真实产物。快、少 tokens 或短报告本身不代表质量提高。

`--baseline` 输出指标差值和变化比例；不同任务、样本量、模型或不完整来源可能影响结果，因此它是观测差异，不是因果结论。没有真实质量评分或独立验收的数据，不生成质量评分。

缓存统计同时出现在 CLI、JSON、MCP 和各个 cohort。缓存率只使用同时具备命中量和可确定输入总量的样本，旁边显示样本覆盖情况。基线缓存率比较要求双方所有运行具有完整缓存观测，否则差值保留 null。Responses API 读取 `usage.input_tokens_details.cached_tokens`，Chat Completions 读取 `usage.prompt_tokens_details.cached_tokens`；写缓存 tokens 计入 cacheCreation，不当作缓存命中。指标口径参考 [OpenAI 官方缓存文档](https://developers.openai.com/api/docs/guides/prompt-caching)。旧解析器遗漏后写成零的日志无法还原真实命中量；修复作用于新请求。

`ufoo metrics --json` 在每个运行中展示最近 100 条模型请求，包含用途、通道、模型、请求 ID、缓存策略版本、相邻请求间隔、最早变化位置和压缩原因。前缀比较保存摘要和估算 token 数，进程重启后的首个请求没有前次比较样本。完成任务的 `completedTaskInputCost` 按每次请求的 Standard 输入费率估算，覆盖前台、检索和延后完成的摘要增强。无法定价的请求保留可见用量，并使该任务的 `inputCostUsd` 保持未知。`knownInputCostUsd` 只加总有价格的请求。报价覆盖已登记模型的官方 Responses API 与 Anthropic Messages API，订阅和代理通道提供可见用量。 [OpenAI 定价](https://developers.openai.com/api/docs/pricing) · [Claude 缓存定价](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#pricing)

## 数据与边界

源数据使用已有 `.ufoo/agent/*/runtimes/*/events.jsonl`、bus surface、`reports.jsonl` 和活动队列，不引入第二份可变执行状态。旧日志仍可查询，缺少配置、身份关联或生命周期时使用 unknown/null 和 coverage；不补造旧事件。queues 是查询当下的待处理/已领取消息快照，不是时间窗口内的历史队列重建，provider/model 过滤也不改变这份快照。

查询沿用 trace 的读取限制：最多 200 个 runtime journal、14 个 bus 日文件、每文件 2 MiB、总计 32 MiB。截断、损坏记录和读取失败会出现在 warnings/incomplete；指标仅代表已读取的样本。最多返回 100 个 cohort，超出时同样告知。没有事件的项目也不被初始化或修复。

源代码入口：`src/agents/runtime/protocol/runObservation.js` 生成配置指纹；共享循环和 internal runner 写既有观测事件；`src/coordination/history/agentTrace.js` 读取并归一化；`agentPerformance.js` 计算指标；`src/app/cli/metricsCommands.js` 与共享 MCP 工具提供查询。
