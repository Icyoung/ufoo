# 原生 Agent 工具目录

main 和 ucode 默认使用按需发现。global-router 直接发布项目动作。原生模型请求只接受新名称。评审快照、禁用工具的回合、外部 CLI 和共享 MCP 保持各自的契约。备注与主动换窗仍由各自的开关控制。

## 加载方式

启动新宿主无需配置。可在 `createAgentHost` 或 `runNativeAgentTask` 的 `contextPolicy` 选择 `toolCatalog`，也可在启动宿主前设置 `UFOO_TOOL_CATALOG`。宿主策略优先。已运行的 daemon 需要重新加载代码才能应用变更。

| 值 | 模型能看到什么 |
| --- | --- |
| `discover`（默认） | 常用动作和 `tools__search`。图片生成在绑定服务后直接可见。使用 `{"query":"browser"}` 加载浏览器动作，下一轮即可调用。保留最近加载的三个模块 |
| `v2` | 静态展开相同的新动作，适用于需要首轮直接调用特定模块的宿主 |

旧的 `legacy`、`shadow` 和 `UFOO_TOOL_CATALOG_DISABLED` 均无法切回旧工具。无目录检查点的旧会话继续使用原始调用 ID 配对，后续请求只发送新工具。历史消息中的旧名保留，不能作为可执行别名。助手文本里的旧结构化命令也不会执行。

`toolModules: ["core", "history", "notes"]` 只发布这三个模块，其余模块不会以旧名保留。留空数组会隐藏全部动作。该选项用于缩小试验范围，权限和审批仍由宿主决定。按需发现只支持列出的模块名，不能用它直接执行工具。任务暂停后记录已加载模块，恢复时重新与当前绑定取交集。遇到未确认副作用先核实回执。

## 调用规则

- 一级名称直接发送。二级名称在开发文档中写成 `模块.动作`，目前统一编码为 `模块__动作`。新旧名字不会在同一轮并列发布。完整映射见[角色清单](../test/fixtures/tool-catalog/inventory.json)。
- 读工作区用 `read_file`，新建或覆盖用 `write_file`，匹配替换用 `edit_file`，追加用 `files__append`。运行命令用 `exec_command`，停止后台进程用 `processes__stop` 和 `background_id`。提问用 `request_user_input`，单独调用。选择题设置 `allow_free_chat: false` 时，只接受指定选项。
- 按关键词找当前会话用 `history__search_contents`，已知轮次或独特原文用 `history__read_turn`。已有 artifact_id 用 `history__read_tool_output`。本轮裁剪标记中的 restore_id 只交给 `history__restore_tool_output`。无参数的 `new_context` 单独请求换窗。
- 项目记忆用 `memory__search`、`memory__list` 和 `memory__read`。三者继续调用同一个 recall 后端。归档用 `memory__archive`。共享 search_memory 单独保留。私有任务备注用 `notes__replace` 和 `notes__clear`，都需要 expected_version。
- 顶层参数使用 snake_case。工具结果保留原字段，如 backgroundId。远端参数、图节点依赖字段和结果对象保留业务格式。嵌套工具也使用当轮名称和完整参数。图创建要求 graph.nodes，修改工具参数同时指定 tool。控制动作使用 actions[].op，修改参数通过 patch 完成。clear 与 cancel 保留独立入口，现有图引擎将 clear 归一为取消。
- 宿主授权回调仍接收旧 handler 名和权限。新调用可用 context.actionId 和 context.logicalName 进一步限制动作。挂起问答沿用原 call ID。发现不会绕过绑定或为未注册的服务创建执行器。

## 维护与验证

业务映射位于 [toolCatalog.js](../src/agents/capabilities/toolCatalog.js)，通用编码、快照和校验位于 [catalog.js](../src/agents/runtime/tools/catalog.js)。增加动作时检查固定参数、权限、嵌套调用、提示词、暂停恢复和隐私。不要直接把新服务放入所有角色。更新清单后审查差异。

```sh
node scripts/tool-catalog.js --write
npm test -- --runTestsByPath test/unit/agent/toolCatalog.test.js
npm test -- --maxWorkers=4
```

以下命令使用现有 Codex 订阅并消耗额度。仓库任务使用两份指定历史源码及测试，在独立临时目录执行固定断言。

```sh
LIVE_AB=1 node scripts/tool-catalog-blind.js
AB_PERSISTENT=1 LIVE_AB=1 node scripts/continuity-ab.js main guided all
AB_PERSISTENT=1 LIVE_AB=1 node scripts/continuity-ab.js ucode guided all
for mode in v2 discover; do
  UFOO_TOOL_CATALOG=$mode AB_PERSISTENT=1 LIVE_AB=1 node scripts/continuity-ab.js ucode repo working
done
```

## 首轮测量

使用 GPT-6.3 Astra。名称盲测每组 60 个意图，中英文各一次，按语言批量作答。每组模型只看到打乱的名称和题目，可以回答无需工具或无权限。[题集](../test/fixtures/tool-catalog/intents.tsv)使用模拟全绑定 main。旧目录按入口评分，因此多个动作选中同一个旧入口也能得分。这项测试没有检查参数生成。

| 名称 | 中文 | 英文 | 合计 |
| --- | ---: | ---: | ---: |
| 旧入口 | 58/60 | 56/60 | 114/120 |
| 二级点号 | 60/60 | 60/60 | 120/120 |
| 实际双下划线 | 60/60 | 60/60 | 120/120 |

旧名的两组都将一次本会话查找误判成 search_history，一次裁剪恢复误判成历史或产物读取。英文另有两次代理通信与本地历史、项目注册表混淆。题集规模有限且批内可能存在关联。

当前版本全绑定时按工具定义 JSON 的 UTF-8 字节数衡量，包含参数和描述，不含系统提示及历史。实际启用服务会影响这些数字。

| 角色 | 内部执行器数 / 字节 | v2 数 / 字节 | 默认首轮数 / 字节 |
| --- | ---: | ---: | ---: |
| main | 36 / 45802 | 96 / 90953 | 39 / 27708 |
| ucode | 16 / 30660 | 63 / 54793 | 25 / 18693 |
| global-router | 4 / 2392 | 11 / 5317 | 11 / 5317 |

在 discover 模式下，main 与 ucode 各完成一次引导任务，分别使用 5 次模型请求。两者均按顺序读取文件、替换私有备注、请求换窗、暂停提问，恢复后正确返回两个标识与用户选择。该任务明确给出工具名，验证调用和恢复链路。全局路由只有 projects 模块，已改为直接加载，避免额外往返。

另一次 ucode 真实模型试验要求先加载浏览器模块，然后只回答列举浏览器工具的名称。首轮浏览器动作数为 0，模型只调用了一次 `tools__search`。第二轮请求出现 5 个浏览器动作，模型回答 `browser__list_tools`。宿主拒绝所有业务执行，没有连接浏览器。

### 隔离仓库开发任务

下表记录切换前的一次历史对照。当前代码只支持两种新目录加载方式。

在 ucode 的 working 组使用默认恢复摘要，关闭可选的任务备注和主动换窗。两组各运行一次相同历史版本的双文件开发任务，用各自公开名称指示文件、命令与问答操作。先复现 5 项失败，修复第一阶段后让用户选择兼容策略，恢复后继续修改。最终运行 check、catalog 和隐藏断言。两组都修改了两份文件，通过全部断言，均无重复读取和夹具拒绝。

| 目录 | 请求 | 输入 tokens | 缓存读取 | 输出 tokens | 写入次数 | 耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| legacy | 32 | 615057 | 298010 | 10035 | 16 | 342.6 秒 |
| discover | 26 | 459358 | 183970 | 8754 | 15 | 289.6 秒 |

本次总输入下降 25.3%，请求减少 6 次。缓存读取包含在输入中，不能按相同比例折算费用。新组只用了 read_file、exec_command、edit_file 和 request_user_input。该任务没有需要动态加载的模块。测量在开发过程中进行，之后还调整了工具描述、结果提示和图权限复查。单次样本不能证明稳定收益，也无法分离工具改名、参数拆分和初始工具数量的影响。

### 切换验证

`node test/fixtures/mission-coordination/benchmark/run.cjs --replay` 在 macOS 的隔离目录中验证七个脚本回放。两项浏览器任务、一项共享列任务、两项未开工接手和两项中途变更均通过。回放校验任务回执和监控记录。真实外部服务断线、更多仓库和模型仍需独立评测。
