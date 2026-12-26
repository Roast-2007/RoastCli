# Hive Link 外部驱动

在至少有一个提交的本地 Git 仓库根目录运行 `roast link run`，让一个已安装的 CLI 处理新目标或接手一个任务。每次都创建新的原生会话。继续任务时传递已有文件快照、任务说明、报告和改动摘要，不复制其他工具的聊天记录、内部推理或登录信息。

## 先试一次只读评审

先用原生 CLI 登录，检查项目配置，确认信任该目录后运行 `roast trust`。以下命令任选一条，会使用对应工具的账户，可能产生费用并把代码发送给该工具的供应商。

```sh
roast link run codex "检查重试逻辑有无重复写入，列出依据" --approve
roast link run claude "评审最近的错误处理改动" --approve --timeout 600
roast link run acp "用 OpenCode 检查边界条件" --approve
```

要让工具修改独立副本，加 `--write`。可以用 `--task` 替代目标，接手已指派给该成员的任务。接手前先查看任务内容、上游报告与项目状态，确认可以交给外部工具。以下用 `t1` 举例，请替换成实际任务编号。

```sh
roast link run codex "修复重试导致的重复写入，并补回归测试" --approve --write
roast link tasks t1
roast link handoff t1 claude "在已有修改上补并发用例"
roast link run claude --task t1 --approve --write
roast link apply t1
```

最后一步仅预览。如何确认回写、保留未完成的工作或回放现场，见[跨工具接力](LINK-RELAY.md)。`--fallback claude` 允许首次运行失败后额外调用 Claude 一次，并授权第二次发送代码和计费。取消或中断不会触发接力。自定义程序需手工接力。

## 选择模型和 Fast

`run` 和 `worker` 可以传 `--model`。下面的命令是独立示例，执行前请核对本机客户端的模型可用性、登录账户、服务地址、计费方式和授权范围。

```sh
roast link run codex "只读评审本次改动" --model gpt-6.3-astra --fast --approve
roast link worker claude --model haiku --from alice --approve
roast link race "实现边界检查并补测试" --with codex --with claude --codex-model gpt-6.3-astra --claude-model haiku --fast --write --approve
```

- Codex 在 `thread/start` 确认模型和 Fast 档位后才收到目标。若应用服务器报告改用了其他模型，指定模型的任务会停止。`--fast` 在 `race` 中只影响 Codex。
- Claude Code 使用自身的 `--model`。`haiku` 等别名可在用户配置中映射到具体型号。Roast 会检查客户端报告的模型。此时客户端可能已经发出了请求。自定义服务后端的真实路由、计费和剩余额度需由服务方确认。
- 指定 `--model` 或 `--fast` 时禁止 `--fallback`。`race` 使用各自的模型参数，在任何候选启动前检查参数组合。多个同名候选使用相同模型。
- `roast link --json status` 的 `runs` 区分请求的 `requestedModel`、`requestedServiceTier` 与实际报告的 `model`、`serviceTier`。未收到费用时 `costUsd` 为 `null`。客户端显示的用量估价不等同于订阅账单。

## 只接受一次新委托

假设 `alice` 已通过 MCP 或 RoastCli 在同一房间在线。先确认你信任这个发件人，然后在另一个终端运行以下命令。

```sh
roast link worker codex --from alice --as reviewer --approve --wait 300
```

接下来请 `alice` 在原生会话中使用 `hive_delegate`，将新的评审任务直接发给 `reviewer`。接收端只处理当前连接发来的一次新委托，不领取旧任务或广播任务，等待 300 秒仍无合适委托就退出。`alice` 可用 `hive_inbox` 或 `hive_tasks` 读取报告。此处提前授权一次调用，派发前务必检查可以共享哪些材料。

## 授权范围

- `--approve` 授权这一次启动和传递任务。Roast 检查项目是否受信任和启动权限。外部程序使用自己的配置、工具、插件、环境和权限。Roast 无法逐条拦截其内部操作，只运行你信任的程序和项目。
- 默认请求只读。执行结束后 Roast 比较独立副本和起点，检测到可见改动就拒绝该只读结果。独立副本隔离项目改动，无法限制外部程序访问其他路径、联网或写入自己的数据目录。忽略文件及副本外的写入无法通过这次比较发现。需要强隔离时请在受限容器或虚拟机中运行。
- `--write` 允许在副本中修改。它不授予额外的工具审批，修改仍需单独预览和应用。外部程序在获取任务之前就可能加载本地配置，使用 ACP 或自定义工具时尤其要先检查插件、MCP、自动批准规则及命令。
- 子进程保留系统路径、用户目录、临时目录、语言和原生配置目录等环境变量。Roast 不主动转发 API Key、`ROAST_HOME`、`ROASTCLI_CONFIG` 和 `NODE_OPTIONS`。只依靠环境变量配置供应商、端点或认证时，请先核对外部工具的本地配置，避免改用其他账户。程序仍有当前操作系统用户的文件访问能力。不要把密钥放进任务或命令行参数。
- `--timeout` 的单位为秒，默认 1800。取消或超时会请求停止正在运行的 Codex 或 ACP 回合，必要时结束本地进程树。远端工作能否停止取决于对端。中断前已消费的费用可能没有返回。

## 原生协议与限制

| 驱动 | 启动与只读行为 | 指定 `--write` 后 |
|---|---|---|
| [Codex](https://developers.openai.com/codex/app-server/) | `codex app-server`，请求 `read-only` 沙箱，拒绝命令、文件和额外权限审批 | 请求 `workspace-write`，指定副本为可写根目录。工具沙箱网络仍关闭 |
| [Claude Code](https://code.claude.com/docs/en/cli-reference) | `claude -p`，通过 stdin 输入，读取 `stream-json`。使用 `dontAsk`，内置工具限 Read、Glob、Grep，禁用 MCP 工具、技能和斜杠命令。只选用户配置源，用户和组织配置仍可能生效 | 使用 `acceptEdits`，另开放 Edit、Write。仍不开放 Bash |
| [ACP v1](https://agentclientprotocol.com/protocol/session-config-options) | 默认 `opencode acp`，选择对端提供的 `read-only`、`read_only`、`readonly` 或 `plan` 模式。找不到时在发送目标前终止 | 使用新会话默认模式，拒绝已识别的 `yolo`、`bypassPermissions` 等完全放行模式。能否编辑由对端决定 |
| `custom` | 将 `write: false` 传给你指定的程序 | 传入 `write: true` |

Roast 的 ACP 驱动不提供客户端文件系统或终端能力，所有新增授权请求都取消。对端仍有自己的工具。以 [OpenCode 的 plan 模式](https://opencode.ai/docs/agents/) 为例，它可以写自己的计划文件，shell 受 OpenCode 权限设置约束。第三方模式名和自定义程序的 `write` 字段需要对端遵守。

使用其他 ACP 实现时，给出完整的启动参数，Roast 不再自动添加 `acp`。只使用交换 UTF-8 JSONL 的 stdio 服务端。

```sh
roast link run acp "评审改动" --command opencode --arg acp --approve
```

用 `--command` 指定 PATH 中的名称或本机可执行文件绝对路径，包含空格的路径请加引号。`--arg` 可重复使用，每个参数分别传入。Roast 不拼接 shell 命令，会跳过项目和执行副本内自动发现的程序。Windows 支持原生 exe 和已知的 Codex、Claude Code、OpenCode npm 入口，其他脚本请用解释器及明确的脚本绝对路径。Codex 与 Claude 的原生选项由驱动设置，不接受额外的选项开关。

## 自定义 JSONL

下面的离线示例只回显任务模式。保存为项目外的 `review.mjs`，再把命令中的路径换成实际绝对路径。

```js
import { createInterface } from 'node:readline'

for await (const line of createInterface({ input: process.stdin })) {
  const task = JSON.parse(line)
  if (task.type !== 'task' || task.write !== false) {
    console.log(JSON.stringify({ type: 'error', message: '仅支持只读' }))
    break
  }
  console.log(JSON.stringify({ type: 'progress', text: '已收到任务' }))
  console.log(JSON.stringify({ type: 'result', text: '只读接收成功' }))
}
```

```sh
roast link run custom "检查连接" --command node --arg "/absolute/path/review.mjs" --approve
```

Roast 向 stdin 写入一行后关闭输入。示意请求中的 `prompt` 包含任务简报，`cwd` 是本次执行的绝对路径。

```json
{"type":"task","prompt":"任务简报","cwd":"/path/to/checkout","write":false}
```

stdout 每行一个对象，可以先返回任意条进度，再返回一条最终结果并正常退出。失败时返回 `{"type":"error","message":"失败原因"}`。避免把敏感信息写入任何输出。为减少泄露，驱动不转发外部 stderr、协议报错正文或自定义错误详情。

```jsonl
{"type":"progress","text":"正在检查重试路径"}
{"type":"result","text":"找到一处缺少幂等检查的写入","sessionId":"review-7","usage":{"input":1200,"output":100},"costUsd":0.01}
```

`result.text` 必须是非空文本。会话 ID、token 用量、美元费用可省略。`error` 也可以携带这三个字段，记录失败前已产生的费用。缺失时保留未知，费用只采用工具最终报告的值。输入 token 包含缓存读写，Claude 的普通输入和两类缓存分别计入一次。ACP 取回合响应中的用量，正常结束时采用会话最后一次美元费用更新。[OpenCode](https://opencode.ai/docs/cli/acp/) 的回合 token 不含子会话，费用可能包含子会话。

每行最多 8,388,608 个 UTF-16 代码单元，stdout 总量最多 32 MiB。格式错误、缺失最终结果、重复结果或非零退出码都会让任务失败。进度只用于观察，外部报告中的“测试通过”仍需独立验证。
