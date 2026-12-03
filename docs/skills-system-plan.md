# ufoo Skills 系统改造方案

状态：首版已实现。Desktop 市场默认展示 skills.sh Hot 榜，Chat TUI、原生 ucode 和 CLI 的空查询也使用同一榜单。CLI 提供可脚本化的项目扫描与单技能安装入口。首版搜索和安装覆盖 GitHub 仓库来源。

用户打开项目，输入 `/` 就能在独立的 **Skills** 分组中找到当前项目的技能。选中技能后可以继续写需求，发送时才激活。缺少技能时，从同一分组打开 skills.sh 市场，安装到当前项目，回到输入框即可使用。

## 一、现状与可复现的问题

| 入口 | 仓库现状 | 用户看到的结果 |
| --- | --- | --- |
| Desktop 输入框 | `ComposerCommandMenu.tsx` 在根层过滤静态 `COMMAND_DEFS`；`/skills` 位于 Workspace & Tools，只有内置模板的 list、install | 输入 `/` 或技能名都找不到具体项目技能 |
| Chat 与 CLI | Chat 把当前项目根传给模板管理器，管理器在参数目录下找 `SKILLS/`。CLI 给同一管理器传的是 ufoo 安装包根 | 在 ufoo 自身仓库里看似正常，换到普通项目，两处列出的内置模板可能不同 |
| 原生 ucode | `src/code/skills/loader.js` 已扫描项目的 `.agents/skills`、`.codex/skills`，另有用户、系统和内置来源。注入层支持明确的 `$name` 或文件链接 | 项目扫描已有基础，但 Chat 和 Desktop 没共用这份结果，扫描范围也漏了 Claude 项目目录 |
| 安装 | `ufoo skills install` 从随包模板复制到选定目标，另有 opt-in 模板；当前 Chat 的 `/skills install` 省略名称会安装内置集合 | 市场安装需要独立、精确到单个技能的入口 |

已在本仓库核对：`.claude/skills/ui-ux-pro-max/SKILL.md` 存在，调用 `listUcodeSkills({ workspaceRoot })` 按真实路径比对，返回结果中没有该文件。实现时用临时项目复制这一布局做回归，避免依赖开发机器的全局技能。

## 二、把具体技能放进一级 `/` 菜单

以项目里有 `ui-ux-pro-max` 为例，打开根菜单时应直接看到以下分组，其他命令组照常显示。

```text
Skills
  /ui-ux-pro-max     UI/UX 设计与评审          当前项目
  /skills            查看全部本地技能
  /skills market     在 skills.sh 查找并安装
```

- **浏览与补全。** 空查询优先展示当前项目技能，首屏最多五个技能，固定保留“全部”和“市场”入口。输入 `/ui-ux` 时搜索全部本地索引，匹配项仍归入同一个 Skills 分组。无项目技能时分组仍可见，并提示项目技能的存放目录。
- **调用。** 点击或按回车选中技能，只填入可编辑草稿。手输 `/ui-ux-pro-max 评审登录页` 与菜单选择走同一解析器，发送时保留参数并按选中项的精确路径调用现有显式注入机制。普通文字中的斜杠保持原义。TUI 现有叶子补全默认立即执行，需要增加“填入技能”动作。
- **重名。** 原生命令优先占用已有名称，例如 `/status`。同名技能在分组内分别展示作用域、来源和路径，通过选择项 ID 或 `/skills use <id> <任务>` 调用。裸名冲突时展示候选，沿用 `$name` 的歧义规则。路径链接继续有效。
- **会话范围。** 有活动项目且执行端支持显式注入时显示调用动作。全局控制视图先选择项目；外部 SDK／ACP worker 的能力单独验证，只有能兑现调用语义的宿主才展示该动作。

## 三、让菜单、列表与执行读取同一份项目技能目录

沿用 `src/code/skills/` 的发现与解析逻辑，由宿主注入明确的 `workspaceRoot` 和独立的 `packageRoot`。保留已有 `listUcodeSkills` 返回契约，在其结果上建立按项目获取的目录视图。Chat、Desktop、TUI、CLI 和发送时的解析均消费它；内置模板安装器继续负责复制与备份。

| 来源 | 建议首版扫描范围 | 用途 |
| --- | --- | --- |
| 当前项目 | 活动项目根下的 `.agents/skills/`、`.codex/skills/`、`.claude/skills/`，以及仓库发布型布局 `skills/`、`SKILLS/` | 显示“当前项目”；市场默认写入 `.agents/skills/<name>/` |
| 用户和系统 | 沿用 loader 的用户和 Codex 系统根，补入现有默认安装目标 `~/.claude/skills/` | 在“全部”可见，按作用域标注 |
| ufoo 随包 | 从 ufoo 安装包根定位 `SKILLS/`、`OPTIONAL_SKILLS/` | 默认模板沿用现有发现规则，可选模板在显式安装后进入可用列表 |

项目从子目录启动时，以宿主已解析的活动项目根为准。CLI 的 `ufoo skills scan [--project <dir>] [--json]` 复用项目根解析，以便脚本和 UI 对照。目录条目包含稳定 ID、名称、描述、作用域、来源和规范路径；扫描错误单列。相同真实路径只显示一次，保留来源别名，覆盖 macOS 大小写目录与合法项目内链接；不同路径的同名技能始终可区分。跳过安装备份、暂存目录、依赖目录和越过项目边界的链接，沿用扫描深度限制。

打开项目时后台建索引，打开分组时复核已知根和技能文件的变化，通过 `/skills refresh` 强制重扫。增删目录、修改元数据以及安装成功均能刷新当前会话。补全复用内存快照，避免每次按键遍历磁盘。按规范项目根隔离缓存，异步结果带项目标识与请求序号；切项目即清除旧候选，提交前重新核对技能归属和文件存在性。

项目决策 0310 将原生技能正文限定在明确选择后的当轮注入，并将 Claude 目录兼容留作后续。本提案建议启用该目录的 Markdown 发现；脚本、hooks 和模型设置继续服从现有运行时边界。市场浏览只读取摘要；安装负责落盘，激活仍由用户发送带技能的请求触发。

## 四、用 skills.sh 做市场

**首版采用官方开源客户端。** 在 `/skills market [关键词]` 中搜索，展示名称、发布来源、安装量和详情链接。选择条目后预览具体技能、随附文件和当前项目目标目录。用户点“安装到当前项目”后，精确安装所选技能；成功后提供“在输入框使用”。搜索只在进入市场后发起。官方库提供 `searchSkills`、`resolveSource` 和 `installSkills`，可对同一个已解析来源完成预览和安装。[官方库接口](https://github.com/vercel-labs/skills/blob/main/docs/api.md)

| 环节 | 实施约定 |
| --- | --- |
| 运行环境 | ufoo 声明支持 Node ≥18.17，官方库要求 ESM 和 Node ≥22.20。把固定版本的市场适配器放进按需启动的兼容 Node helper。优先使用满足条件的运行时；旧 Node 用户可单独配置 helper，并可打开官网浏览。本地技能功能继续使用 ufoo 原运行时。[上游运行时要求](https://github.com/vercel-labs/skills/blob/main/docs/api.md) |
| 服务接入 | 搜索走官方客户端。空查询读取公开 Hot 榜，保留官方顺序，重复打开共享一分钟的缓存。公开榜单失效时，市场显示重试和官网入口。[skills.sh Hot 榜](https://www.skills.sh/hot) |
| 安装与来源 | 使用当前项目 cwd、单一技能选择器、project scope、universal 目标和 copy 模式；携带上游项目锁文件 `skills-lock.json`，用于识别来源与还原。安装流程按结果中的成功／失败项判断。同源同版本再次安装返回“已安装”，同名异源或本地已修改时展示现有路径并保留内容。[官方安装与锁文件](https://github.com/vercel-labs/skills) |
| 失败恢复 | 预览和下载在临时目录完成，校验 `SKILL.md` 和目标边界。按项目串行提交技能目录及对应锁条目，保留崩溃恢复记录；提交完成后才刷新本地索引。取消、断网、限流或下载失败时保留原列表，市场给出具体错误、重试和官网入口。 |

保留 `ufoo skills list [--optional]`、`ufoo skills install <name|all>` 及既有目标选项，用于随包模板。Chat 的旧 `/skills list` 作为内置模板兼容入口；新的 `/skills` 打开本地目录，`/skills market` 负责远程来源。安装页使用独立动作，避免误触历史命令的默认 `all`。首版交付搜索、预览、安装、立即调用；批量升级与卸载可独立排期。

## 五、实施顺序与验收

| 阶段 | 改动落点 | 放行条件 |
| --- | --- | --- |
| 1．统一发现 | `src/code/skills/`、`src/app/cli/run.js`、`src/app/chat/commandExecutor.js`，以及原生技能能力适配器 | 在普通项目中，CLI 扫描、Chat 本地目录、ucode 列表可找到同一 Claude 项目技能；普通项目仍可列出 ufoo 随包模板。测大小写、符号链接、备份、重名与损坏 frontmatter |
| 2．一级菜单与调用 | Desktop 的 `ComposerCommandMenu.tsx`、`CenterStage.tsx`；Chat 命令目录、`src/ui/rustChatHost.js`、`src/ui/format/`；ucode slash 分发和 Rust TUI 补全动作 | 桌面和终端输入 `/` 都有独立 Skills 分组。键入前缀可达具体技能，选择后仍可补充任务。发送后只注入选中路径一次。A 项目切到 B 时即使旧请求迟到也看不到 A 的候选 |
| 3．市场闭环 | 宿主侧新增 skills.sh 适配器，界面共用搜索、预览、安装结果和项目刷新事件 | 空项目搜索并安装单个技能，确认目录和锁条目只属于当前项目；无需重启即可调用。覆盖多技能仓库、重复点击、同名自定义目录、无兼容 helper、断网及提交中断恢复 |

端到端验收走两遍：先在含 `.claude/skills/ui-ux-pro-max/SKILL.md` 的项目中，从 `/ui-ux` 选中并发送任务；再在空项目从市场安装一个指定技能，回到 `/` 选择并发送。两次均检查实际送入原生运行时的技能路径和正文，避免只验证菜单截图。

回归从 `ucodeSkills.test.js`、`skillsBoundary.test.js`、`completions.test.js`、`rustChatHost.test.js` 和内置安装器测试起步，补上 Desktop 菜单及 Rust 键盘行为；涉及共享能力和 prompt 接线时执行全量 `npm test`。市场 CI 用固定响应与本地样例仓库验证，发布前另外验证一次官方服务的真实搜索和单技能安装。
