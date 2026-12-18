# 协调能力对照

[阅读实测分析](../../../../docs/coordination-evaluation.md) · [实测逐次数据](results.json) · [Harness 离线对照](../../harness/results.json)

## 本地回放

在仓库根目录安装项目依赖，使用带有 Chrome 和 `sandbox-exec` 的 macOS。下面两条命令都不请求模型。

```sh
node test/fixtures/mission-coordination/drive.js
node test/fixtures/mission-coordination/benchmark/run.cjs --replay
```

第一条执行四个订单导出场景。第二条使用当前源码和脚本响应，执行两个浏览器场景、一个共享列场景、两次未开工接手和两次执行中改字段。设置 `UFOO_BENCH_PACKAGE` 可让回放改用指定的 `ufoo-core` 包及其依赖。检查结果保存在启动时打印的临时目录。重跑请用新目录。

回放通过后，当前仓库的[任务监控](../../../../docs/OBSERVABILITY.md#ufoo-和-ucode-任务监控)从隔离项目重新读取运行日志，用主任务 ID 核对全部 Worker 的委派 ID、验收状态和模型输入记录。监控与回执不符会令命令返回非零状态，原始交付记录保留。旧版运行包缺少输入记录时无法通过这项检查。

- `cases.cjs` 提供隔离工作区、用户要求、可见测试和预先写好的隐藏样例。`judge.cjs` 从工作区外检查结果。浏览器用 Chrome 中的真实 DOM 控件和回调，后端为同页加载的函数。
- `sandbox.cjs` 隔离工作区、HOME、Git 配置和网络。操作系统、运行时和依赖仍有只读访问。只使用合成输入与可信源码，勿将此工具用于不受信任的任意项目。
- `trial.cjs` 使用项目的主会话、持久任务、内部 ucode、工具、队列与报告。派发和进程注册由测试端口模拟。单 Agent 只运行 ucode，关闭额外委派。各配置使用同一文件与命令权限。
- `replay.cjs` 复用三次用满预算的计划与修改，另外复用配送搜索的初始计划与实现来构造两次改字段。导入接手使用手写计划。模拟响应决定工具调用与验收动作，代码和命令实际执行。运行时必须完成交接、唤醒与验收。第一次查报告后，如果下一轮已经有 Worker 报告唤醒，直接复核该任务。普通续轮仍会再查一次状态。两版共用这个判断。
- 回放不会替代实测。上限结束后的 `postCheck` 只核对文件、命令与浏览器行为，原始状态保持不变。`covered` 只计有用量回执的请求，`cached` 已含在 `input` 内。接手未触发时省略 `takeoverMs`，触发后未接手记为 `null`。

## 比较本地 harness

在同一份测试仓库中运行以下命令。`BEFORE` 和 `AFTER` 指向待比较的两个 ufoo 包目录，都需要包含 `src/`、`templates/`、`package.json` 和已安装依赖。把输出放在不同的空目录中。每次回放的 `projection` 只记录每个模型请求的系统提示、工具和消息分别序列化后的 UTF-8 字节数。网络传输量、token、计费和真实耗时需要另测。

```sh
PAIR=$(mktemp -d /private/tmp/ufoo-compare-XXXXXX)
UFOO_BENCH_PACKAGE="$BEFORE" UFOO_BENCH_DIR="$PAIR/a" node test/fixtures/mission-coordination/benchmark/run.cjs --replay
UFOO_BENCH_PACKAGE="$AFTER" UFOO_BENCH_DIR="$PAIR/b" node test/fixtures/mission-coordination/benchmark/run.cjs --replay
node test/fixtures/harness/report.cjs "$PAIR/a" "$PAIR/b"
node test/fixtures/harness/history.cjs "$BEFORE"
node test/fixtures/harness/history.cjs "$AFTER"
node test/fixtures/harness/latency.cjs "$BEFORE"
node test/fixtures/harness/latency.cjs "$AFTER"
node test/fixtures/harness/status.cjs "$BEFORE"
node test/fixtures/harness/status.cjs "$AFTER"
```

`report.cjs` 只接受完整通过的七场离线记录。`history.cjs` 检查窗口外目标的轮次 ID 和具体答案是否同时进入当前请求，并验证跨页回读和重复请求。`latency.cjs` 测量本地准备请求、复用相同窗口和读取日志末尾的时间。`status.cjs` 在临时项目中构造 200 轮主会话、工具结果与命令回执，测量项目宿主列任务、取状态和重建对话的时间，同时检查待确认回执是否保留。

两份耗时脚本均预热两次，再取 11 个样本的中位数。比较时使用同一 Node 可执行文件，交替执行两个版本各三次，记录每批中位数。文件系统、Node 版本与机器负载会影响耗时。这些脚本都不调用提供商。

## 真实模型试验

仅在另行安排好订阅额度后启动。需要 `UFOO_BENCH_V1` 指向改造前的本地源码快照，包含 `src/`、`templates/` 和 `package.json`。程序将快照和当前版复制到独立目录，确认使用 Codex 订阅，单次仅尝试一次传输。缺少订阅时不会自动改用 API 付费连接。

```sh
export UFOO_BENCH_V1=/path/to/baseline
export UFOO_BENCH_DIR="$(mktemp -d /private/tmp/ufoo-benchmark.XXXXXXXX)"
node test/fixtures/mission-coordination/benchmark/run.cjs
```

以上是三组配置的离线冒烟。正式运行另建空目录，显式附加 `--live-subscription`。同一目录固定运行模式、模型、预算和源码。每次测试共用 36 次模型请求和 180 秒，全部 36 个样本按场景轮换先后顺序。遇到额度或速率限制立即停止，含限额记录的目录禁止续跑。普通传输错误也会停下，排查后可在原目录用原命令继续剩余样本，失败项保留。不要并发写同一目录。

```sh
node test/fixtures/mission-coordination/benchmark/summarize.cjs "$UFOO_BENCH_DIR" > /private/tmp/ufoo-benchmark-summary.json
```

汇总只输出固定字段，按 `src/`、`templates/` 和 `package.json` 的相对路径与内容计算 SHA-256 指纹。原始模型消息、账号资料和工作区路径不写入仓库。保留的两版指纹可用于核对快照。新检出源码包含试验后的修正，直接用它运行会得到新的指纹。
