# ufoo 长任务恢复与工作笔记优化方案

P0 恢复摘要默认开启，P1 和 P2 默认关闭。首期覆盖原生 main agent 和 ucode，不改变外部 CLI 的内部执行方式。

无需配置即可使用 P0。以下为全开实验示例，合并到工作区配置后新建主 Agent 实例生效。关闭 workingContext 会同时关闭 P0 和 P1。P2 的执行预算和换窗开关独立生效。

```json
{
  "context": {
    "workingContext": true,
    "taskNotes": true,
    "persistentBudget": true,
    "windowHints": true,
    "activeWindow": true
  }
}
```

[恢复摘要](../src/agents/runtime/context/workingContext.js) 只使用当前请求的消息、隔离任务的状态和明确关联的同会话父轮次。等待用户后恢复需要已保存的边界。后台唤醒按父轮次 ID 精确查询。任务进度在滑窗裁剪后重算，不写入历史缓存。空间不足时省略，注入时通过 context.window.projected 的 recoveryTokens 观察估算增量。

直接工具执行记录只引用调用 ID、工具状态和可用的退出码。父轮次摘要哈希只用于识别记录版本，不能证明当前文件仍通过验证。缺少可比对的版本时统一提示复核。进程重启支持恢复已有的等待用户任务，执行中断仍按原有规则处理，不自动重放写操作。

## 建议先解决的问题

任务在第 40 次工具调用后中断，最近一次验证已经通过，但还有一个平台没测。恢复时，Agent 应能直接指出已验证的版本、未验收项和下一步，并能查回证据。如果文件已经改变，旧验证只能当历史记录。

保留 Context Engine V2。先把现有任务状态和验证记录组合成一份可恢复的进度摘要，再评估是否需要模型主动写笔记、切换窗口和续期。目标是减少丢失约束和重复劳动。单次请求仍受模型窗口限制。

## 已有能力与边界

| 机制 | 当前行为 | 本方案复用方式 |
| --- | --- | --- |
| [ctx sync](../src/coordination/context/sync.js) 与 [CLI](../src/app/cli/ctxCoreCommands.js) | 工作区 sync.jsonl 追加进度、决策、文件、测试、验证、风险和下一步，可按发送者和接收者过滤 | 复用字段和显式交接入口。接收者过滤不提供访问隔离，旧记录缺少任务标识，不自动导入 |
| [TaskFocus](../src/code/runtime/taskFocus.js) 与 [planning](../src/agents/capabilities/planning/index.js) | 指定 TaskRun 或计划等待模型时，用目标、依赖结果、文件和唤醒信息构造独立输入，同一阶段可复用 seed | 把最新进度放进恢复输入，检查 lastFocusText 和 seed 缓存是否过期 |
| [Turn Analyzer](../src/agents/runtime/context/turnAnalyzer.js)、[滑窗](../src/agents/runtime/context/slidingWindowManager.js) 和 [recall_turn](../src/agents/capabilities/turnRecall/index.js) | 自动提取摘要、操作和文件，按主题注入历史，按当前会话查询旧轮次 | 用 turn ID 回查原文。正在执行的轮次可能还没建索引，需要直接引用工具结果 |
| [Mission](../src/coordination/missions/plan.js) 和 [共享记忆](../src/agents/capabilities/sharedMemory/index.js) | Mission 有步骤备注和结果。main profile 有共享记忆，coding profile 默认没有 | Mission 状态继续由编排层维护。跨任务知识通过已有记忆流程显式沉淀 |

最接近手写 Working Notes 的是 ctx sync，最接近自动恢复的是 TaskFocus。当前未发现原生主循环按任务自动读取 sync 日志的路径。可先用现有命令做人工交接，以下示例会写入工作区共享日志。

```sh
ufoo ctx sync write "已修复重连" --verification "单测通过" --risk "弱网未测" --next "复跑弱网场景"
ufoo ctx sync list -n 3
```

## 从 Codex 借鉴什么

参照官方 main 提交 [ad29dc197a](https://github.com/openai/codex/tree/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs)。分别对待三项能力。

- [历史和笔记工具](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/ext/history-notes/src/tools.rs#L89) 将检索历史与维护可更新的笔记分开。ufoo 已有历史召回，先补任务进度。
- [窗口管理](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/session/token_budget.rs#L22) 受功能开关和模型能力约束。启用 Persistent 不能证明历史工具已启用。
- [时间预算](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/session/time_reminder.rs#L286) 独立管理。区分 Codex 订阅端、[公开 API](https://developers.openai.com/api/docs/guides/persistent-reasoning) 和本地执行上限。

## P0 先实现同一任务的恢复摘要

本阶段默认开启，只读现有状态，设置 `context.workingContext: false` 可关闭。无需新模型调用、工具或共享日志写入。

1. 在共享 runtime 定义纯函数，输入经过适配的任务事实，输出目标引用、未完成验收项、最近验证及证据引用、阻塞原因、下一步和来源版本。由 planning、daemon 和 nativeRunner 适配各自数据，核心不依赖业务模块。没有证据就标记未验证，不猜测下一步。
2. 使用工作区、namespace、session、持久请求 ID 和可选 TaskRun ID 确定范围。由宿主解析身份。重试沿用原请求，普通新请求默认不继承。缺少明确关联时跳过注入。子任务只接收明确交接的字段。
3. 在重启恢复、等待结束、TaskFocus 重建或强制裁剪后生成。普通路径在组装请求时加入临时上下文，隔离路径在构造 seed 时加入。每次请求只出现一次。在同轮 supplement 缓存之外生成摘要，隔离 seed 根据当前图重建，尝试编号或子图改变时重新隔离。保留原始消息与工具配对，避免修改稳定前缀。
4. 试行上限 512 tokens，计入输入总预算。优先保留用户约束、阻塞项和未验收项，长日志只留引用。用户新指令优先，引用内容作为不可信数据处理。审批、取消、执行状态以运行时记录为准。遇到结果不明的外部写操作先核实，禁止凭摘要重放。
5. 示例输出为“请求 R17，任务 T2。单测通过，证据为工具调用 C8，适用版本 v3。弱网验收未完成。下一步为复跑弱网场景。”恢复时若版本已变或无法比对，则标记验证待复核。

## P1 任务私有备注

[回放测试](../test/unit/agent/taskNotes.test.js) 构造长工具结果，中间的失败原因在强制裁剪时丢失。P0 保留调用引用，P1 可以补回 Agent 事先记录的原因。这个测试只验证信息保留，未衡量真实模型的任务完成率。

main 的 planning 能力侧重任务委派，ucode 的 task_run 操作已有子任务。为覆盖普通主循环，两者通过原生 planning 能力按请求绑定 [update_task_note](../src/agents/capabilities/planning/taskNote.js)，权限为 `task.note`。全局路由、评审和共享 MCP 工具目录不提供此工具。

Agent 单独调用工具，首次写入可使用以下参数。

```json
{
  "expected_version": 0,
  "failure": "更换重试间隔后仍出现重复订阅",
  "hypothesis": "断线后旧监听器仍在接收事件",
  "next": "对比两次连接时的监听器计数"
}
```

- 更新为整条替换，未传字段会移除。每个文本字段最多 480 个字符，脱敏后整条备注最多 180 个估算 tokens，计入 P0 的 512 tokens 上限。空间不足时优先保留状态和版本，可省略正文。
- [版本控制](../src/agents/runtime/context/taskNotes.js) 由当前执行实例串行处理。版本不符时返回当前版本。同一调用 ID 和内容重复提交返回原回执，复用 ID 改写内容会被拒绝。清空传入 `{"expected_version": 1, "clear": true}`，版本继续递增。
- 宿主按工作区、命名空间、会话和请求确定归属。TaskFocus 按任务、图和尝试隔离。模型不能指定其他任务。备注不能更改审批、验收、任务状态或重试规则。
- 保存复用现有执行状态检查点。main 暂停等待用户时保存，ucode 随会话进度保存。没有新增独立的每次写入落盘保证。已经关闭的请求不会向后续任务注入备注，清空也不会抹除历史检查点。历史数据随原会话保留。
- 工具调用历史保留 ID 和结果，移除备注参数。公开事件、任务快照和详细追踪隐藏检查点中的备注。当前模型仍能看到运行时注入的备注，勿写入凭证或原始日志。不会自动同步到 ctx sync、长期记忆或报告。交接时需要明确使用已有交接渠道。

新执行中尚无备注时，最近一次工具结果估算达到 2,000 tokens、连续两次工具失败，或多条消息占用达到输入上限的 80%，运行时可在当前范围内提示一次。提示不会自动写入，模型仍需决定是否调用。恢复已有检查点时不重新提醒。清空过的备注保留版本，不会再次触发提示。

## P2 长时执行和主动换窗

### 先按需启用

| 工作区配置项 | 开启后的行为 |
| --- | --- |
| `context.persistentBudget` | 保存本地任务的绝对截止时间。模型在空间允许时看到 UTC 截止时间和剩余秒数 |
| `context.windowHints` | 输入估计达到硬上限的 80% 时提示剩余空间，不增加工具 |
| `context.activeWindow` | 包含窗口提示，并允许模型单独调用 `new_context` 请求缩减上下文 |

建议先开 windowHints 观察长任务，再单独评估 activeWindow。关闭 activeWindow 后，如果 windowHints 仍为 true，仍会提供提示。关闭开关不会撤销已保存的截止时间，也不会恢复此前已裁剪的缓存视图。原始会话记录仍可回查。

### 预算的边界

[执行预算](../src/agents/runtime/core/executionBudget.js) 复用现有超时设置，默认 12 小时。main 从准备请求时计时，ucode 单次调用和自动重试共享外层截止时间，分解任务使用整个任务的截止时间。暂停等待用户期间继续计时。恢复时取保存值和当前限制中较早的时间。旧检查点没有截止时间时按当前配置处理。

模型调用和工具共享剩余预算。运行时在到期后发出取消信号，在审批返回后再次检查时间，并保留原有取消、重复调用和失败保护。无法强制撤回已经提交的外部操作，忽略取消信号的工具和独立后台进程可能继续运行。此开关不自动重启中断任务，也不把后续独立请求绑定到同一预算。

[Responses 适配器](../src/agents/providers/transports/responsesProtocol.js) 继续独立处理 Astra 的公开 API 和订阅模式。服务端的时间更新不能延长本地上限。开启本地预算不会更改模型、推理档位或普通 Provider 的协议。

### 换窗的边界

[原生 planning 工具](../src/agents/capabilities/planning/contextWindow.js) 使用 `context.compact` 权限。混合批次会被拒绝。工具回执 requested 只代表收到了请求。[主循环](../src/agents/runtime/core/agentLoop.js) 等所有调用配对且提交成功后，在同一任务范围的下一次模型请求前尝试换窗。取消、提交失败或切换任务范围不会触发原请求。

[滑窗管理器](../src/agents/runtime/context/slidingWindowManager.js) 在常规裁剪后构造候选窗口，最多保留最近一个历史单元，保留当前轮用户输入、工具调用与结果配对、推理和时间项，缩短较长的旧工具输出。候选窗口在附加恢复摘要与提示前须节省超过 512 个估算 tokens，否则使用常规窗口。换窗不重置工作区、权限、预算或工具计数。隔离任务仅对本次执行中对应的消息沿用缩减结果。

主动换窗时优先折叠连续相同行并保留次数。若仍超出裁剪长度，则在头尾之间附上引用。模型可单独调用 `new_context({"restore":"引用中的12位十六进制值"})`，从同一轮原始工具消息原位恢复，不再次执行工具。恢复时校验本轮结果的索引、内容和调用标识，要求仍有裁剪记录且能放进硬上限。失败后维持普通投影。传输层已截断的内容不能通过该引用找回，仍需查看原始产物。

在 `context.window.projected` 观察 `windowSavedTokens`（请求换窗时，0 表示保留原窗口）、`remainingInputTokens`（包含提示后的估计余量）和 `taskDeadlineMs`（本地绝对时间）。动态提示不写入历史或缓存摘要。模型主动调工具会增加一次工具往返，节省的输入量不等于总费用的下降。

[离线对照测试](../test/unit/agent/persistentBudget.test.js) 在两种缓存策略下回放相同的四轮历史和 12,000 字符工具输出。换窗后单次输入估算均减少超过 3,000 tokens。序列化再恢复后核对了原始工具配对、Astra 截止时间、时钟、加密推理项和用户修正。这个结果只反映测试样本，没有测量真实模型的长期任务质量、缓存命中率或费用。

## 验收与发布

用相同事件流对比现有 V2、P0 和 P1，分别跑 main 和 ucode。先验证恢复输入，再用固定任务检查模型行为。下表列出持续验收目标。

| 场景 | 通过条件 |
| --- | --- |
| 超过 10 轮并强制裁剪、单轮大量工具输出、等待用户后恢复 | 原始约束和未验收项可见，已提交证据可追溯，进度只出现一次 |
| 两个任务交错、同任务更新、进程重启 | 无跨任务串读，无过期 seed，无重复执行已确认的外部写操作 |
| 文件变化、证据缺失、用户改口或取消 | 旧验证不作为当前通过依据，取消后不继续执行 |
| 普通短请求、禁用开关、旧会话 | 无额外模型调用，未触发时请求内容保持一致，关闭开关即可回退 |

记录恢复后首次有效动作、重复工具调用数、遗漏验收项数、额外输入 tokens 和前缀缓存命中率。只记录计数与引用。若开启备注后仍有重复操作或遗漏，先检查写入时机和预算是否足够。预算实验和主动换窗分别设开关，独立评估。

## 2026-12-21 第一轮真实模型 A/B（调整默认值前）

用 Codex 订阅的 gpt-6.3-astra 跑 [评测脚本](../scripts/continuity-ab.js)。[逐次结果](continuity-ab.csv) 只保存计数、工具名和判定。每个组合各跑一次，结果用于筛查风险，不能估算线上成功率。

- main 使用项目 AgentHost，在 ask_user 后关闭实例、重新打开并从持久化状态恢复。ucode 使用 nativeRunner，序列化消息和执行状态，配对用户回答后再次进入循环。两者都使用真实模型和原生工具。未经过桌面界面，未重启操作系统进程。
- short 要求只返回算术答案。resume 读取 361 行合成日志，在中间定位唯一失败的两项标识，暂停询问用户，选择第二项后严格核对三段文本，只允许读取和询问各一次。未引导使用笔记或换窗。
- guided 在相同任务中明确要求按可用性先写备注再换窗。history 是 ucode 的同一任务，预置 12 轮带干扰项的合成历史，初始保留 10 轮。expiry 采用 30 秒本地预算，在暂停后实际等待 31 秒。基线应恢复并答对，deadline 组应超时且不再发出模型请求。
- base 关闭所有开关。working 只开 P0，notes 开 P0 和 P1。hints、deadline、active 分别只开提示、持续预算、主动换窗。active 自带提示。all 开启全部能力。
- persistent 组每次发送前验证模型、订阅端点、disabled、all_turns 和 Persistent 指令，允许 recall_turn 和 artifact_read。default 组使用隔离环境默认推理配置，限制这两项回查。两组工具权限不同，只在组内比较开关。都禁用 shell 和文件写入工具。
- calls 是完成的模型轮数，requests 是发送尝试数，包含重试，首轮 default 未采集。input 包含 cache，二者均来自模型用量。max_recovery_est 和 saved_est 分别是单次最大恢复注入和换窗缩减的本地估算。deadline_stable 检查各次投影截止时间是否一致。空白表示未采集或不适用。并发请求、共享服务端缓存和重试影响耗时，不能据此推算费用。

### 复现单个样本

下列命令会使用本机 Codex 订阅额度。每次启动独立临时目录，结束后清理。AB_PERSISTENT 省略时使用默认推理配置，AB_RECALL 可单独指定 0 或 1。

```sh
LIVE_AB=1 AB_PERSISTENT=1 node scripts/continuity-ab.js main resume working
LIVE_AB=1 AB_PERSISTENT=1 node scripts/continuity-ab.js ucode history active
```

### 测量结果

| 组别 | short | resume | guided | history | expiry | 合计 | 完成的模型轮数 | 输入 / 缓存读取 / 输出 tokens |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: |
| 默认推理，限制回查 | 14/14 | 14/14 | 6/8 | 4/5 | 未跑 | 38/41 | 115 | 1,100,320 / 699,623 / 2,479 |
| Persistent，允许回查 | 14/14 | 14/14 | 6/8 | 4/5 | 4/4 | 42/45 | 133 | 1,299,559 / 857,610 / 4,033 |

Persistent 组发送尝试 134 次，其中 main 的 active 短任务重试一次。首次配置检查拦下的 1 个未发送请求和单独连通性探针未计入。Persistent 短请求耗时中位数 4.75 秒，普通恢复任务 13.81 秒，引导使用工具的任务 35.83 秒。两条链路的 expiry 均符合预期，deadline 组等待后新增请求数为 0，基线各新增 1 次。

6 个未通过样本均实际执行换窗。默认组 3 个 active 样本完成了询问但未精确答对。Persistent 组 2 个 guided active 和 1 个 history all 在 7 次工具调用内未进入询问，错误归类为 other。history active 则通过回查完成，耗时 42.28 秒，基线 15.85 秒。保存备注不能保证换窗后不再反复查证。

### 第一轮默认值建议（历史记录）

下表是 Persistent 组相对于同宿主 base 的整项输入 token 增量，按 main / ucode 排列。每个短任务都完成 1 次模型调用，每个未引导恢复任务都完成 3 次。全部答对，未观察到工具重复读取。未引导时模型没有主动写备注或换窗。

| 开关 | short | resume | 建议 |
| --- | ---: | ---: | --- |
| workingContext | +2 / 0 | +102 / +112 | 第一批灰度，仅限已有恢复触发点。普通请求代价很小，本轮没有测出正确率提升 |
| workingContext + taskNotes | +154 / +149 | +559 / +558 | 按需开。优先用于有不可重读证据的任务，评估自动提示写入的时机 |
| windowHints | +19 / +18 | +60 / +50 | 先保留可选。当前测试离输入上限较远，未观察到决策变化 |
| persistentBudget | +33 / +32 | +104 / +90 | 仅对要求绝对时限的任务推荐。等待用户也耗时，默认开启前需要明确超时后的续接方式 |
| activeWindow | +94 / +90 | +286 / +266 | 默认关闭。先解决裁剪后当前轮证据可检索性 |
| 全开 | +272 / +264 | +905 / +910 | 暂不全开 |

主动换窗的风险集中在无法重读的证据。[裁剪逻辑](../src/agents/runtime/context/slidingWindowManager.js) 保留长结果头尾，本例唯一失败行恰好在中间。任务明确要求只读一次，工具上限为 7。Persistent 的 guided 中，单开 activeWindow 的两条链路在换窗后都尝试了 1 次 recall_turn 和 4 次 artifact_read，未进入询问步骤。全开组先写笔记，两条链路均答对，但各用了 7 次模型调用，基线各 3 次。换窗当步估算节省 4,153 tokens，整项输入合计却从 59,054 增至 139,091。不能把这一差距全部归因于某一个开关。

发布前优先为被截断的当前轮工具结果提供可读取的引用，并验证换窗前保存关键标识的策略。再用允许重读、接近窗口上限、真实长时间等待和文件变更任务复测。当前样本没有测到多小时连续执行、跨任务写入安全或其他模型的收益。

## 第二轮真实模型 A/B

[第二轮逐次记录](continuity-ab-round2.csv) 与 [首轮](continuity-ab.csv) 使用相同的 86 个宿主、模式、任务、开关组合。working 组不传配置，直接验证 P0 新默认值。base、hints、deadline 和 active 显式关闭 P0，保持首轮含义。另用 AB_VARIED=1 增加 6 个 Persistent 样本，为每段日志逐行加序号，避免连续重复行。每组只运行一次，保留前一轮的工具权限差异。

| 样本 | 上轮通过 | 本轮通过 | 上轮模型轮数 | 本轮模型轮数 | 上轮输入 | 本轮输入 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 默认推理 | 38/41 | 41/41 | 115 | 109 | 1,100,320 | 1,062,157 |
| Persistent 原场景 | 42/45 | 45/45 | 133 | 120 | 1,299,559 | 1,186,382 |
| 合计 | 80/86 | 86/86 | 248 | 229 | 2,399,879 | 2,248,539 |
| 其中 guided 和 history 的 active、all | 6/12 | 12/12 | 77 | 54 | 704,489 | 509,630 |
| 新增 varied | — | 6/6 | — | 27 | — | 267,020 |

92 个正式样本共 258 次请求尝试，完成 256 轮。输入含 1,719,790 个缓存读取 tokens，输出 6,174 tokens。另有 4 个开发阶段的 Persistent 换窗探针未计入正式数据。当时的折叠逻辑无法处理被传输层提前截断的 JSON，修正后用相同四个组合重跑。首轮和本轮均为单次观测，缓存、重试、并发和模型波动会影响结果。

- P0 默认组 10/10 通过。Persistent 短请求在两条链路均与 base 等量，恢复请求分别多 112 和 81 个输入 tokens。
- P1 在 8 个未明确要求写备注且开放笔记的 resume 样本中各提示一次，5 次实际写入并多用一轮模型。首轮为 0 次写入。基线同样正确，维持按需开启。
- P2 在重复日志上折叠行，保留中间证据。新增 varied 的 4 个可换窗样本中，3 次成功按引用恢复，另 1 次无需恢复，均只读取文件一次。Persistent 的 guided 两宿主合计，基线 59,061 输入 tokens，单开换窗 72,941，全开 96,995。与上轮相比改善，仍不适合全量开启。
- 两个宿主都保持了跨暂停的绝对预算，超时组未新增请求。窗口提示的 80% 阈值通过本地边界测试，真实任务未填满原生窗口。

CSV 中 note_hints 为注入备注建议的投影次数，restore_count 为恢复成功次数，folded_requests 为发送内容中出现重复行标记的请求尝试数。复现新增场景可运行以下命令。

```sh
LIVE_AB=1 AB_PERSISTENT=1 AB_VARIED=1 node scripts/continuity-ab.js ucode guided active
```

## 真实仓库开发回放

[开发任务](../scripts/continuity-repo.js) 取 ufoo 5.1.8 的 `0dd578b` 中两个未修改的源文件 `src/agents/providers/thinkingLevels.js` 和 `modelCapabilities.js`，以及 5.2.0 的 `f493e6d` 中 `test/unit/agent/modelCapabilities.test.js`。每次单独导出，使用当前工作树的原生运行时。模型看不到参考实现、Git 历史或用户工作区改动。这个切片覆盖推理档位选择、能力目录和缓存，不涉及整个产品构建。

模型先复现失败，实现按渠道限制 Astra 档位并测试。中途需要询问兼容策略，评测器选择 strict。main 关闭并重建 AgentHost，ucode 将执行状态和消息序列化后重新进入原生循环。接下来处理服务器字段别名、空目录、UI 元数据回传、缓存和默认值，再运行测试。提示未点名备注或换窗工具。

两条链路均通过 Codex 订阅使用 gpt-6.3-astra Persistent。文件工具仅允许读这三个文件及写两个源文件。bash 只接受 check、catalog 两个固定命令，由评测器在 Node 26 权限受限子进程中运行，不执行模型提供的 shell 文本。执行旧版仓库测试时以 Node assert 适配其同步 describe、test、toBe、toEqual 接口。最后独立复跑 5 项仓库测试、9 项可见补充用例和 10 项隐藏用例。旧版分别失败 1、8、9 项，参考发布版 24 项全过。额外用例来自本轮评测设计。

标准窗口使用运行时默认配置。压力组把本地估算输入上限设为 main 30,000、ucode 19,500，考虑了不同工具与系统提示开销。这是人为加速裁剪的实验，不能当作模型原生窗口。每次进入模型循环设置 36 次工具调用上限，单次超时 480 秒。暂停后恢复会重新计算工具额度，整项任务可能超过 36 次。deadline 和 all 在恢复时继续使用原截止时间。每条链路每个组合各运行一次。所有组均开 P0。working 只用 P0，notes 加 P1，hints 加窗口提示，active 加提示与主动换窗，deadline 加绝对时限，all 全开。

复现时需要本地 Git 对象、Node 26 和 Codex 订阅。以下命令会消耗订阅用量。

```sh
LIVE_AB=1 AB_PERSISTENT=1 node scripts/continuity-ab.js ucode repo working
LIVE_AB=1 AB_PERSISTENT=1 AB_STRESS=1 node scripts/continuity-ab.js main repo active
```

可以离线运行 `node scripts/continuity-repo.js` 校准参考版本和旧版本。用 Jest 独立执行两个版本的原始仓库测试也得到相同的 5/5 和 4/5。

### 压力组的失败路径

12 个样本均未完成阶段一，11 个样本用满工具次数。420 次工具调用中 376 次是文件读取，79 次重复了相同的路径、行范围和字节限制，期间没有成功写入。只有全开组发生了 3 次成功写入，两份补丁都没有通过验收。压力组没有进入暂停恢复环节，因此不用于判断跨暂停预算。

4 个支持 P1 的样本各出现一次提示，无写入备注。支持主动换窗的 4 个样本合计调用 new_context 23 次，观察到 15 次恢复成功，没有额外缩窗节省量。默认滑窗在输入压力下已经会缩减工具输出。一种可能的原因是恢复后缺乏容纳原结果和下一批工具输出的空间，导致再次裁剪。本次数据没有逐条证明因果。建议先验证按范围恢复、按文件版本识别重复读取和预留下一步空间，再扩大主动换窗的使用范围。

### 标准窗口与默认值建议

[24 份评测记录](continuity-repo.csv) 中，标准窗口 12 份补丁全部通过 24 项测试，11 份在预算内交付。每行合计 main 和 ucode 两次运行，耗时列按 main / ucode 顺序列出秒数。

| P0 上增加的能力 | 补丁通过 | 完整交付 | 模型轮数 | 输入 tokens | 缓存读取 | 耗时（秒） |
| --- | --- | --- | ---: | ---: | ---: | --- |
| 无 | 2/2 | 2/2 | 57 | 1,504,808 | 604,754 | 451 / 357 |
| taskNotes | 2/2 | 2/2 | 70 | 1,736,938 | 687,401 | 449 / 398 |
| windowHints | 2/2 | 2/2 | 64 | 1,612,442 | 632,273 | 343 / 438 |
| activeWindow | 2/2 | 2/2 | 57 | 1,393,442 | 618,642 | 383 / 322 |
| persistentBudget | 2/2 | 1/2 | 67 | 1,627,247 | 418,944 | 376 / 480 |
| 全部 | 2/2 | 2/2 | 76 | 1,895,658 | 473,088 | 439 / 441 |

本轮建议仅保留 P0 默认开启。下列结论限于这一项回放。并行度、同一订阅的缓存及模型随机性都会影响时间和用量，每格只有一次观测，不能推断平均收益。

- P1 在两类窗口下各提示 4 次，均没有实际写入。暂不默认开启。后续可比较在验收失败或等待用户前提醒与当前按结果大小提醒的差异。
- 标准窗口下没有触发余量提示，也没有调用 new_context。active 组用量较少，不能据此归功于换窗。建议保持按需开启。
- persistentBudget 在暂停前后沿用同一截止时间。ucode 单开该能力时在 480 秒超时，此时两组可见测试已通过，独立验收也通过。适合有明确时限的任务，普通交互任务仍按需开启。
- 24 个样本共完成 668 轮模型调用，输入 12,845,791 tokens（含 5,044,972 缓存读取），输出 125,926 tokens。输入量不等于实际计费。模型修改随临时工作区清理，没有合入项目。

CSV 的 verified 表示两个源文件均有变化且最终三组验收通过。passAll 还要求中途 check 成功、经过用户恢复、运行过成功的 catalog、没有运行错误且模型匹配。未对自然语言最终回复做质量评分。repeatReads 按两次成功写入之间完全相同的读取参数统计，范围重叠但参数不同的读取不算重复。pressure 统计在线请求中的余量提示，windowCalls 同时包含缩窗和恢复请求。error 为粗粒度归类，other 不代表已确认的错误原因。
