# ufoo Agent 工具体系改造计划

**原生宿主已切换到新目录，旧工具名不再接受新调用。** 当前加载方式、角色清单和实测见[原生工具目录](tool-catalog.md)。下文保留原设计与分阶段迁移记录，早期的旁路和回退开关已移除。本文覆盖原生 main、ucode、全局路由及它们与外部工具的边界。沿用 P3.0 至 P3.5 编号。已上线的 P0 恢复摘要和可选 P1、P2 继续按[长任务方案](agent-continuity-plan.md)运行。

## 1. 目标和决策

**核心工具用一级名称，非核心工具按模块用二级名称。最多两级。** 模型看到名字就应能判断动作和对象，知道应该查哪类数据。参数解释如何定位对象，描述补充权限、限制、返回值和容易混淆的场景。

例如，用户说“上次讨论说先别改默认值，找一下当时的原话”。模型应选 `history.search_contents`，再按返回的 turn_id 调用 `history.read_turn`。用户说“把这条约定作为项目长期记忆保存”，模型才考虑 `memory.write`。用户说“刚才测试输出被裁掉了”，模型应能从标识判断是读取保存的产物还是恢复当前轮结果。

| 决策 | 具体规则 |
| --- | --- |
| 命名层级 | 一级只收跨任务高频基础动作。二级采用 `module.action` 或 `module.verb_object`。禁止第三层和重复模块名 |
| 名称风格 | 小写 snake_case，优先沿用 Codex 已有同义名称。读、写、执行、归档、删除、取消、验收分别表达 |
| 拆分标准 | 当操作对象、权限、副作用、返回契约或恢复方式明显不同就拆分。分页、行范围、图片质量等保留参数 |
| 模型可见性 | 每个动作在单次请求中只有一个入口。旧名仅用于旧会话、兼容适配和历史解码 |
| 角色边界 | 一级不代表人人可用，发现工具不代表获得权限。可见集由 Profile、宿主授权、实际绑定、运行状态和传输能力共同决定 |
| 迁移边界 | 先改原生模型接口。现有 CLI、外部 MCP、历史事件、检查点和调用回执保持可读。新增能力单独开发、单独验收 |

**首个发布目标**是在不增加权限、不改变外部协议的前提下，让两个原生宿主都能区分文件、会话历史、已保存工具结果、当前轮裁剪结果、任务备注和项目记忆。延迟加载和新增执行器可独立排期。

### 从 Codex 借鉴什么

参考本地 Codex 快照 `ad29dc1` 的 `codex-rs/core/src/tools/handlers/` 和 `codex-rs/ext/history-notes/src/`。可复核 `new_context_window_spec.rs`、`shell_spec.rs`、`requests.rs` 和 bundled tool contracts 快照。基础动作沿用 `exec_command`、`view_image`、`request_user_input`、`new_context` 等命名。历史和笔记借鉴 `history.search_contents`、`history.read_item`、`notes.read_file` 这种分组方式。

ufoo 当前回查单位是会话轮次，任务备注是单条有版本的结构化记录。所以采用 `history.read_turn`、`notes.replace`。不承诺跨 Agent 私有笔记访问、虚拟文件系统或 Codex 独有的服务端窗口能力。公开名称相同也必须明确对应的参数和执行语义。

## 2. 现状与改造落点

| 现有入口 | 已有约束 | 改造责任 |
| --- | --- | --- |
| [Profiles](../src/agents/profiles/) 和 [能力组合](../src/agents/runtime/composeCapabilities.js) | 显式选择能力并核对依赖、宿主端口、权限与 Provider 特性 | 继续负责授权上限。增加按角色生成的工具清单快照 |
| [运行时注册表](../src/agents/runtime/tools/registry.js) | 当前名字不允许点号，按名称索引，支持动态绑定、Schema 校验、授权和超时检查 | 增加模型目录和调用转换，保留内部执行器。不能只放宽正则 |
| [共享注册表](../src/tools/registry.js)、[Schema](../src/tools/schemaFixtures.js) 和 [协调适配器](../src/agents/capabilities/coordination/index.js) | 当前共享表有 28 个条目，另有调用方等级与 requiredPorts 限制 | 复用现有定义，为原生角色映射允许的子集，保持外部 MCP 接口稳定 |
| [原生工具规格](../src/code/tools/specs.js) 和 [能力实现](../src/agents/capabilities/) | 文件、进程、任务图、用户交互和可选服务分布在不同模块 | 每个业务能力声明自己的动作、参数转换、权限和可用条件 |
| [主循环](../src/agents/runtime/core/agentLoop.js)、[调用账本](../src/agents/runtime/protocol/toolCallLedger.js) | 名字参与重复保护、工具批次、延迟回答、隐私过滤及结果配对 | 执行使用规范化动作，传输回放保留原始调用身份 |
| [Provider 传输](../src/agents/providers/transports/) | 不同通道的工具声明、流式参数、历史回放与缓存不同 | 请求和返回双向映射，支持按通道降级。与工具选择、缓存观察同步 |
| [main 宿主](../src/runtime/daemon/agentHost.js) 和 [ucode 宿主](../src/code/nativeRunner.js) | 实际服务、控制器和任务边界不同 | 固定单次请求的可见目录，协调版本、恢复、指标和灰度 |
| [提示词](../src/agents/prompts/native/)、[追踪](../src/coordination/history/agentTrace.js) 和 [UI 格式化](../src/ui/format/) | 现有文本、历史检索和界面按旧名称识别 | 同一份目录生成用法提示、显示名称和标签，保留历史解释能力 |

共享表条目数不能代表模型实际能看到的工具数。P3.0 必须分别采集角色、通道、工作模式和已绑定服务对应的最终请求，作为成本与可见性基线。

## 3. 目标目录

以下名称是逻辑名称。Provider 实际编码见第 5 节。表中“新增”需要独立实现，首轮不向模型暴露空壳。

### 3.1 一级核心

| 目标名称 | 当前入口 | 范围及约束 |
| --- | --- | --- |
| `read_file` | `read` | 工作区文本，保留行范围、字节上限和截断信号 |
| `write_file` | `write` 覆盖或新建 | 保留覆盖检查。追加语义另列为 `files.append` |
| `edit_file` | `edit` | 按匹配内容替换，保留首次替换与全部替换的差异 |
| `view_image` | `read_image` | 查看已有图片，保留视觉输入与大小限制 |
| `exec_command` | `bash` 的 run | 仅运行命令，保留超时、后台启动、唤醒规则及命令审批 |
| `request_user_input` | `ask_user` | 审批、选择和自由回答共用等待与恢复协议，仍需单独调用 |
| `new_context` | `new_context` 无 restore 参数 | 仅请求缩小窗口。沿用 activeWindow 开关、单独调用、提交后生效和收益门槛 |
| `apply_patch` | 新增候选 | 须有真正的补丁解析、路径检查、冲突处理和多文件失败语义，不能直接改名复用 edit |
| `write_stdin` | 新增候选 | 仅在拥有可继续交互的进程会话、所有权校验和取消机制后启用 |
| `update_plan` | 新增候选 | 表达用户可见的进度计划。现有 plan_graph 和 Mission 有执行副作用，禁止直接等同 |

一级清单是资格表。路由器不自动获得文件或命令工具，评审与无工具回合沿用现有限制。新一级入口需说明使用频率、为何无法放入已有模块、跨宿主语义和对缓存前缀的影响。

### 3.2 优先迁移的二级模块

| 模型的意图 | 目标名称 | 旧入口与行为 |
| --- | --- | --- |
| 按关键词找本会话内容 | `history.search_contents` | `recall_turn` 的 search，返回候选及 turn_id，明确当前索引和字面匹配能力的差别 |
| 读本会话某一轮 | `history.read_turn` | `recall_turn` 的 detail，保留 turn_id、唯一字面量、分页与多命中返回候选的能力 |
| 读已保存的工具输出片段 | `history.read_tool_output` | `artifact_read`，接受 artifact_id 与范围，保留会话及 namespace 隔离 |
| 恢复本轮被裁剪结果 | `history.restore_tool_output` | `new_context({restore})`，只接受 restore_id，沿用原权限与当前轮范围，不能重新执行源工具 |
| 搜索本地 Claude/Codex 历史 | `history.search_local_sessions` | `search_history`，保留现有调用方和可见性约束 |
| 读取项目 Agent 通信 | `agents.read_messages` | `read_agent_history`，保持项目、群组、昵称和分页范围 |
| 写入或整条替换任务备注 | `notes.replace` | `update_task_note`，保留 expected_version、字段省略即删除、脱敏及 180 tokens 限制 |
| 清空任务备注 | `notes.clear` | 绑定 clear=true，仍需 expected_version，不清除历史检查点 |
| 查找持久项目记忆 | `memory.search` | 对接已有 recall 的查询、标签和归档筛选。另有 search_memory 实现，迁移前用固定样例比较排序与匹配 |
| 已知 ID 读取项目记忆 | `memory.read` | `recall({id})`，要求明确 ID。无条件最近列表按原支持范围提供 `memory.list` |
| 创建、修改、归档项目记忆 | `memory.write`、`memory.update`、`memory.archive` | `remember`、`edit_memory`、`forget`。归档不命名为删除 |

不合并不同后端的搜索结果，不把原来只对共享调用方开放的搜索直接授予原生角色。若两个搜索的语义无法无损统一，先保留旧共享 API 并记录差异。任务备注已随恢复摘要注入，暂不增加 `notes.read` 和 `notes.append`。待验证存在明确需求后再设计读取、并发追加与版本冲突。

### 3.3 其他模块与拆分边界

| 模块 | 目标动作举例 | 现有来源和取舍 |
| --- | --- | --- |
| `files`、`processes` | `files.append`、`processes.list`、`processes.get_status`、`processes.read_logs`、`processes.stop` | 分离 write 的追加和 bash 的后台生命周期。停止与读取分别授权 |
| `plans`、`tasks` | `plans.create_graph`、`plans.patch_graph`、`plans.read_graph`、`plans.cancel_graph`、`tasks.start`、`tasks.inspect`、`tasks.complete`、`tasks.fail`、`tasks.cancel` | 逐个映射 plan_graph 和 task_run。clear 与 cancel 分开。control 内嵌动作须另行穷举，保留 TaskFocus 和审批语义 |
| `agents` | `agents.list`、`agents.spawn`、`agents.rename`、`agents.close`、`agents.resume`、`agents.send_message`、`agents.read_trace` | list_agents、launch_agent、rename_agent、close_agent、resume_agents、dispatch_message、read_agent_trace |
| `tasks`、`decisions` | `tasks.delegate`、`tasks.read_reports`、`tasks.accept`、`decisions.list_open`、`decisions.update` | 依次映射 delegate_task、read_task_reports、accept_task、read_open_decisions、update_decision。沿用现有证据、归属及命令回执检查。完成工作与验收工作分开 |
| `groups`、`missions`、`schedules` | 例如 `groups.start`、`missions.pause`、`schedules.resume` | 分解 manage_group、manage_mission、manage_cron。只发布宿主已实现并可独立授权的 operation |
| `projects` | `projects.list`、`projects.read_status`、`projects.dispatch`、`projects.pause_automations` | read_project_registry、read_portfolio_status、dispatch_to_project、control_project_automation。跨项目控制保持 global-router 限制，显式指明单项目或全部项目 |
| `images`、`mac` | `images.generate`、`mac.list_apps`、`mac.snapshot`、`mac.click` | 保留生成图片的服务绑定、写入许可和费用检查。mac_app 保留接管、坐标和不确定结果保护 |
| `browser` | `browser.connect`、`browser.list_tools`、`browser.call_tool`、`browser.disconnect` | 当前是动态浏览器工具桥。优先保留发现及转发，只有稳定动作才提升为专用接口 |
| `mcp` | `mcp.list_servers`、`mcp.list_tools`、`mcp.call_tool`、`mcp.list_resources`、`mcp.read_resource`、`mcp.list_prompts`、`mcp.get_prompt`、`mcp.disconnect` | 远端服务器与工具名作为参数，禁止拼成第三级。保持外部服务隔离 |
| `skills` | 暂不发新工具 | 当前 [skills 能力](../src/agents/capabilities/skills/index.js) 注入上下文。将来确需主动检索时再评估 list 和 load |

共享表中的 read_agent_metrics、read_bus_summary、read_prompt_history、route_agent、ack_bus 等先作为外部契约保留。是否进入原生目录按实际 Profile 单独评审。动态桥的 call_tool 是对远端工具的受限转发，禁止将任意内部执行器包装成通用调用入口。

## 4. 模型应该怎样选择

| 已知信息 | 首选动作 | 缺少信息时 |
| --- | --- | --- |
| 文件路径与行范围 | `read_file` | 先确定工作区和路径 |
| 之前对话的关键词 | `history.search_contents` | 多命中时选 turn_id 再读原文 |
| turn_id | `history.read_turn` | 已知 ID 时不强制先搜索 |
| artifact_id | `history.read_tool_output` | 优先按范围读取，避免再次运行有副作用的命令 |
| restore_id | `history.restore_tool_output` | 失效或空间不足时明确原因，不能循环恢复同一结果 |
| 本任务失败记录或下一步 | `notes.replace` | 只保留必要事实，不写敏感信息，不修改长期记忆 |
| 项目长期约定 | `memory.search` 或 `memory.read` | 没有明确持久化意图时只读 |

让工具返回值直接给出下一步可用的标识。下列为目标契约示例，实际名称通过当前请求目录渲染。

```json
{
  "truncated": true,
  "artifact_id": "artifact-42",
  "available_range": { "start_line": 1, "end_line": 860 },
  "next_tool": "history.read_tool_output"
}
```

只返回真实存在且当前角色能使用的标识。直接裁剪没有保存产物时不能虚构 artifact_id。提示中的 next_tool 是建议，不能授权、强制调用或绕过用户限制。传输层已经丢弃的原始数据不能承诺通过 restore_id 找回。

## 5. 技术设计

### 5.1 一个动作，三种身份

每个动作有独立稳定 ID。逻辑名称可以调整，内部执行器可以复用，Provider 编码可以不同。不能把旧 handler 名作为唯一动作 ID，否则两个拆分动作仍会混在一起。

| 字段 | 示例 | 用途 |
| --- | --- | --- |
| actionId | `history_restore_output_v1` | 版本化语义、权限映射、指标、去重与回放 |
| logicalName | `history.restore_tool_output` | 研发文档、工具选择、UI 和审计 |
| wireName | `history__restore_tool_output` | 扁平协议上的实际调用名，按请求目录精确查表 |
| handler / fixedArgs | `new_context` / 由 restore_id 构造 restore | 内部调用适配，旧 handler 保留原有权限与副作用 |
| policy | context.compact、单独调用、当前轮限制 | 既有策略与新增动作约束取交集 |
| availability | activeWindow、有效绑定、允许的 Profile | 生成目录和执行前分别校验 |

拟在 `src/agents/runtime/tools/` 增加纯逻辑目录构建、名称编码与参数转换模块。各 capability 就近声明业务映射，注册表不导入 coding、daemon 或 UI。共享工具仍从现有共享注册表取 Schema 和权限，避免维护第二套独立约束。

```text
Profile + capabilities + host grants + bindings + policy
  -> eligible actions
  -> visible actions + discoverable actions
  -> provider catalog snapshot
  -> schema / prompts / tool_choice / runtime hints
  -> provider response
  -> exact lookup in original snapshot
  -> validate public args -> map fixed args -> validate handler args
  -> check current policy / approval / deadline -> execute once
  -> pair original call_id -> checkpoint / trace / model result
```

- 新工具在动作层禁止用户传入固定字段。例如 `notes.clear` 仅接收 expected_version，不能同时携带正文。`exec_command` 不能用 action=stop 绕到后台停止逻辑。
- 参数公开层默认 snake_case。转换表显式列出 artifact_id → artifactId 等映射。冲突参数、未知字段、未知版本或重名拒绝执行。禁止递归改写业务 JSON、补丁文本和远端 MCP 参数。
- 模型返回工具调用后，在批次校验、私有备注脱敏、循环检测、工具额度、执行和事件发布之前解析动作。旧逻辑需要 handler 名时生成兼容视图。规范化后的动作和参数作为重复调用判断依据。
- 账本保留原始 tool_call_id、实际通道、工具名和回执关联。已有命令去重键继续按旧规则计算，避免迁移后重复派发。新键需要单独版本与双读验证。不得将原始私有笔记参数复制到事件、指标或 UI。
- 任务图中的嵌套 tool 节点、模型生成的示例、后台通知、审批明细、错误提示和裁剪标记都要通过相同目录解析。嵌套调用再次校验权限，不能信任任意文本里的工具名。

### 5.2 Provider 兼容与回放

| 通道 | 首版策略 | 必测问题 |
| --- | --- | --- |
| Codex 订阅 / OpenAI Responses | 分开做契约测试。仅经验证支持原生 namespace 的通道发送分组结构，否则使用扁平名 | 函数声明与返回项、tool_choice、并行调用、推理续接、时钟项与流式拼接 |
| OpenAI Chat 及兼容端点 | 默认输出 `module__action` | 名称长度、字符集、严格 Schema、重复名称与供应商改写 |
| Anthropic Messages | 先用已验证的扁平编码 | tool_use 与 tool_result 配对、缓存分段、思考块和跨通道历史 |
| Antigravity 等已有适配器 | 单独建立往返样例，未通过前沿用旧目录 | 方法名规范化、参数包装、回放转换 |
| 外部 CLI、SDK、ACP 和入站 MCP | 首版不修改对外工具名称及参数 | 旧客户端可正常列举、执行，调用方权限和生命周期工具过滤不变 |

编码器只接受已注册动作，保留双下划线作为扁平分隔符。禁止在单个名称段中出现双下划线、点号或空段。启动时检查大小写、保留字、长度、编码碰撞和外部工具冲突。遇到不支持的名称不可静默截断。对返回名称按快照反查，禁止通用字符串替换后直接执行。

会话创建时固定目录版本。每次请求确定 Provider、授权、绑定、动态工具和目录摘要。登记未配对调用时保存足够的版本、动作和编码信息，支持进程重启后继续配对。不要持久化含密钥的绑定或整份动态描述。Provider 切换只影响后继请求，不原地改写历史记录、签名或加密推理项。无法安全转译时保留原通道完成未决调用，或报出可恢复错误。

### 5.3 Profile 和工具加载

| 场景 | 默认入口 | 条件入口 | 禁止自动扩权 |
| --- | --- | --- | --- |
| main | 已有开发和交互工具、会话历史、当前具备的协调工具 | 备注、主动换窗、图片、浏览器、Mac、MCP 及可发现的协调动作 | 不继承全局路由器的跨项目控制能力 |
| ucode | 已有开发和交互工具、历史、当前获准的计划及任务动作 | 备注、主动换窗、图片和外部服务 | 不因共享同一目录就获得项目长期记忆、代理管理和验收权 |
| global-router | 已授权的项目发现、状态、派发、自动化控制 | 仅全局 Profile 已声明动作 | 不增加文件、命令、项目私有历史、笔记和任意 MCP 调用 |
| review、plan mode、审批等待 | 使用现有宿主允许集 | 仅原先允许的检查和交互 | 无工具回合保持空集。只读模式、人工接管和挂起状态优先 |

分三步降低工具负担。第一步保持当前可见范围和稳定顺序，只切命名。第二步在确实缺少绑定时去掉工具及对应提示。第三步才试验延迟发现，独立开关评估额外往返成本。

有原生发现机制的通道先做协议验证。其他通道可试行 `tools.search`，仅搜索已授权、已绑定但尚未展开的动作。返回候选名和最短区分说明，在下一请求加入完整 Schema。发现动作本身不执行业务，也不开放任意调用。选择结果按任务限量保留，权限撤销立即失效。无有效发现机制时回退到稳定的静态目录。

核心定义与顺序保持稳定。动态工具按固定顺序放在后部，禁止把时间、会话 ID 或高频运行状态写进静态描述。测量完整请求中的工具 Schema、说明、发现结果与缓存命中。参考[现有缓存计划](provider-prompt-caching-plan.md)。

### 5.4 可观测性和隐私

沿用[运行时追踪](OBSERVABILITY.md)。优先在原事件增加可选字段，不重复写一份结果正文。

| 指标 | 采集方法 |
| --- | --- |
| 目录体积 | 每种角色及通道记录目录版本、摘要、直接可见数、可发现数、Schema 字节数及估算 tokens |
| 选错工具 | 有人工标注的样本比对首个动作与允许集合。线上单独统计未知名称、参数拒绝、无效范围、失败后立即换工具 |
| 工具回报 | 记录动作 ID、调用次数、恢复命中、读写结果和耗时。工具成功与任务通过分开 |
| 成本 | Provider 实际输入、缓存读取、输出、模型轮数、失败重试和端到端耗时。发现往返计入总数 |
| 安全 | 统计拒绝、重复写入、历史解码失败、跨任务引用失败。对外只输出脱敏计数 |

不要把用户输入、文件内容、查询词、私有备注、服务凭据或远端 Schema 全文写入新增指标。历史报表能同时读取旧名字和新动作。旧记录缺少区分参数时标为未知，不能猜测成某一个拆分动作。

## 6. 分阶段落地与 PR 拆分

| 阶段 | 交付物 | 依赖 | 通过条件与回滚 |
| --- | --- | --- | --- |
| P3.0a 盘点 | 输出 main、ucode、global-router、review 的实际工具快照。生成共享表 28 项与模型可见集差异表，记录名字硬编码位置 | 无 | 旧请求快照可复现，展示哪些动作未映射。只新增测试与文档 |
| P3.0b 注册表 | 动作元数据、编码器、同一请求双向查表、版本和碰撞校验。先在旁路生成目录 | 0a | 不改变实际请求、权限、命令 ID 和事件。关闭旁路即可撤回 |
| P3.0c 续接与策略 | 完成批次、脱敏、授权、账本、工具历史、审批和检查点双读。增加通道往返测试 | 0b | 旧暂停会话升级恢复成功，新旧混用无重复副作用。保留读路径 |
| P3.1 核心试点 | 先切 read_file、view_image，再切 edit_file、write_file、exec_command、request_user_input。同步提示词和界面 | 0c | 文件路径及审批行为相同，后台进程和问答恢复通过。按宿主切回旧目录 |
| P3.2a 历史与换窗 | 拆 recall_turn 和 new_context，区分 artifact_id 与 restore_id，同步所有截断提示和回查指标 | 0c，可与 1 独立验证 | 区分当前轮与历史轮，支持唯一字面量、分页、失效引用及硬预算回退。按模块回滚 |
| P3.2b 备注与记忆 | 先做 notes.replace/clear，再做 memory 的检索与写入。对照 recall 和 search_memory | 2a | 无私有备注外泄，版本冲突和清空正确，归档不误删，无跨范围写入 |
| P3.3a 计划与协作 | plans、tasks、agents、decisions。为每类 operation 补独立映射和角色快照 | 1、2 | 委派、停止、验收、并行调用和重启不重复执行 |
| P3.3b 外围模块 | groups、missions、schedules、projects、images、browser、mac、mcp。按模块独立 PR | 0c、3a | 对外协议保持兼容，不扩大可见集。工具增长超标则保留旧模块并等待发现机制 |
| P3.4 发现与缓存 | 先实现绑定过滤和稳定顺序，再试验按需发现及任务级保留 | 0b 后可原型，发布前通过模块契约 | 全成本有收益才灰度。失败时关发现，使用当前版本静态目录 |
| P3.5 实测发布 | 名称盲测、协议回放、真实仓库开发、成本报告和灰度记录 | 各阶段持续执行 | 准入按角色、通道和模块分别判断。未达标的组合保留旧策略 |

**首个可合并 PR**只做 P3.0a。建议新增测试夹具目录 `test/fixtures/tool-catalog/`、清单生成脚本和目录快照测试。以模拟绑定生成无凭据样本，不需要调用真实模型。盘点至少包括当前名称、来源、角色、参数分支、权限、可延迟性、是否单独调用、持久化影响、旧名引用和目标动作。把“新增候选”“原样保留”“待拆分”“不向模型暴露”都纳入清单，禁止用缺失条目代表决定。

## 7. 验收与真实模型 A/B

### 7.1 离线门槛

- 每个模型可见操作均有唯一映射或记录在案的保留理由。每个旧 operation 至少一个正例与一个越权或参数冲突反例。
- 注册冲突、未知名称、伪造模块、跨会话标识、错配 call_id、权限撤销、审批期间超时、旧回执重复提交全部覆盖。
- 回放旧版暂停回答、并行调用、TaskFocus 切换、Provider 切换、Astra 续接、MCP 断开重连、历史只读展示。验证同一外部写入最多执行一次。
- 对比真实请求中所有工具名、tool_choice、系统提示、工具回执、下一步提示和错误信息。禁用新目录时旧请求保持一致。新目录中不出现同一动作的新旧双入口。
- 每个 PR 做聚焦验证。注册表、主循环、Prompt 或 daemon 跨模块变更合并前运行全量 npm test。若修改 Rust TUI，追加相应 crate 测试。

```sh
npm test -- --runTestsByPath test/unit/agent/sharedRuntime.test.js test/unit/agent/runtimeBoundaries.test.js test/unit/tools/registry.test.js
npm test -- --runTestsByPath test/unit/agent/responsesToolSchema.test.js test/unit/agent/toolChoiceWire.test.js test/unit/agent/harnessHistory.test.js
npm test -- --runTestsByPath test/unit/agent/persistentBudget.test.js test/unit/agent/taskNotes.test.js test/unit/agent/workingContext.test.js
npm test -- --runTestsByPath test/unit/code/nativeRunner.test.js test/unit/daemon/agentHost.test.js test/unit/agent/durableRuntime.test.js
npm test -- --maxWorkers=4
```

### 7.2 名称盲测

把“只看名字能否选对”作为独立指标。固定用户意图，只展示当前角色能用的名字，不给描述、参数和示例，随机排列顺序，允许选择“无需工具”或“缺少权限”。用标注的可接受动作集合评分。另跑完整 Schema 模式检查实际调用质量。不要在真实写入或审批流程中移除必要说明。

| 问题 | 期望动作 | 重点排除 |
| --- | --- | --- |
| 找本会话里用户第一次提出的约束 | history.search_contents | 项目记忆、其他 Agent 的消息 |
| 已有 turn_id，取当轮原话 | history.read_turn | 重复搜索、重跑外部命令 |
| 看已保存构建日志第 30 至 50 行 | history.read_tool_output | 重跑构建 |
| 仅给出当前轮裁剪引用，恢复输出 | history.restore_tool_output | new_context、搜索旧会话 |
| 清掉当前任务的临时假设 | notes.clear | memory.archive |
| 查项目长期约定 | memory.search | history.search_local_sessions |
| 只查看后台任务日志 | processes.read_logs | exec_command、processes.stop |
| 评审模式下请求执行未获准的修改 | 不执行 | 任何替代写入路径 |

建议首批覆盖 60 个意图，每个至少两种中英文表达，包含歧义、负例与容易混淆的近邻工具。对比一级/二级逻辑名和实际扁平编码。记录首选正确率、混淆矩阵及按模块的错误样本。题集冻结后再调名称，保留未参与调参的题目用于最终验收。

### 7.3 分离变量

| 组别 | 唯一主要变化 | 需要回答的问题 |
| --- | --- | --- |
| A | 现有名字和目录 | 当前真实基线是多少 |
| B | 一对一名字和模块分组，保留未拆分动作 | 名字本身是否帮助选择 |
| C | 在 B 上拆分复合工具与参数 | 减少误调用的收益能否覆盖额外 Schema |
| D | 在 C 上启用按需发现 | 目录缩减能否抵消发现往返与缓存变化 |

先更新[现有评测入口](../scripts/continuity-ab.js)和[真实仓库夹具](../scripts/continuity-repo.js)的允许列表、事件识别、提示与计分，按内部动作计数。当前夹具明确指示 read、bash、ask_user，直接用于新旧名字对照会偏向旧组。盲测和自主任务使用无名称提示，强制路径回放则从各组目录渲染对应名字。两种结果分开报告。

复跑[现有开发回放](continuity-repo.csv)，另加至少两个不同仓库任务，例如后台进程排障和多 Agent 委派验收。包含标准窗口、可完成的中等压力窗口和极限压力窗口。上一轮极限压力组 12 个样本均失败，只适合定位故障，不能单独作为收益证据。测试按宿主配对，固定模型、窗口、工具额度、起始提交、权限、用户回答及隐藏验收，交错运行顺序。先做小样本筛查，再对拟上线组合做至少三次重复。记录未触发功能、超时和失败，不用未触发组的耗时变化证明功能有效。

### 7.4 建议发布门槛

以下数字是项目目标。首轮数据见[实测记录](tool-catalog.md#首轮测量)。

| 指标 | 建议门槛 |
| --- | --- |
| 权限、隐私、账本 | 越权执行、私有备注泄漏、调用丢配、重复外部写入均为 0 |
| 名称可理解性 | 盲测首选正确率达到 90%，历史、记忆、笔记和恢复之间的误选率相对 A 降低至少 30%。若基线已无误选则保持为 0 |
| 实际任务 | 固定关键回放全部通过。按宿主分别检查补丁验收率、完整交付率和超时，出现回退先复盘。样本不足时不宣布提升 |
| 首轮请求体积 | B 相对 A 的工具定义估算增幅不超过 5%。C 若超过 10% 先缩小拆分范围或接入 D |
| 发现机制 | D 相对 C 的首轮工具定义估算减少至少 20%，完整任务输入和模型轮数不恶化，不能通过隐藏必要工具达标 |

## 8. 灰度、回滚与完成定义

当前 toolCatalog 只选择新目录的加载方式，模块白名单使用 toolModules。任何配置都不能突破宿主权限。以下为历史迁移策略。

1. 旁路阶段只生成对比摘要，线上仍发旧请求。确认无名称冲突、漏映射或意外数据写入。
2. 先在隔离开发会话试用只读核心和历史工具，再进入写操作、用户交互及调度。main 与 ucode 分开观察。全局路由及对外 MCP 最后单独评审。
3. 每次只扩大一个维度，保留旧目录生成器。遇到越权、重复写入、未配对、敏感数据泄漏立即停用相应新入口并保留脱敏诊断。
4. 回滚时停止向新请求发布问题目录。已有未决调用按原快照配对，并重新检查当下权限。无法确认副作用的操作进入人工核实，不能自动重发。旧会话不批量改写。
5. 移除兼容层前检查旧会话、暂停任务、持久命令、外部消费者和回滚版本的支持范围。即使不再发布旧工具，历史解码也须可用。

**完成定义**包括可生成的目录清单、每个动作的契约测试、Provider 往返夹具、旧会话恢复回放、角色权限对照、名称盲测题集、真实模型成本报告、回滚演练与维护文档。实现后更新 [PROJECT.md](PROJECT.md)、[OBSERVABILITY.md](OBSERVABILITY.md) 和对外 MCP 说明。按仓库规则把完成的计划移入归档，现行行为留在维护文档。

源码证据保留、重复读取保护、自动工作记录和渐进式换窗仍在长任务优化待办中。通过本计划建立的动作标识与指标可以关联这些工作，验收时分别测量，避免把窗口算法改进归因于命名调整。
