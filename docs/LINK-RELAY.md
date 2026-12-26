# 跨工具接力与现场回放

在受信任的本地 Git 仓库根目录运行 `roast link`。仓库需要至少一个提交。使用非默认房间时，每条命令都加上相同的 `--room` 参数，如 `roast link --room api tasks`。

## 交给另一名成员

例如，Codex 在独立工作树里改了接口，想让 Claude Code 接着补测试。以下用 `t1` 和事件 `23` 举例，实际编号见 `roast link tasks` 和 `roast link replay`。

```sh
roast link run codex "修复重复提交问题" --write --approve
roast link tasks t1
roast link handoff t1 claude "服务端去重已完成" --decisions "沿用原请求 ID" --failed-attempts "单靠前端禁用按钮挡不住重试" --todo "补并发测试" --checks "单请求已通过"
roast link run claude --task t1 --write --approve
roast link apply t1
```

每次 `run` 使用新的独立目录。交接内容包括任务目标、验收条件、已有报告、决策、失败经验、待办、检查说明和代码快照。收到的检查说明来自成员，仍应独立复核。各工具的私有会话和内部推理不会迁移。

`--approve` 允许这一次启动指定程序，可能会使用对应账户、计费及外发源码。确认信任程序和项目后再使用。需要修改副本时另加 `--write`。可以在首次运行时加 `--fallback claude`，允许失败后由另一工具继续一次。若原工具未能保存最新文件快照，先检查保留的工作树，必要时手动冻结。

## 冻结已有工作树与分叉

已经在其他终端编辑代码时，先让写入方停止改文件。用 `checkpoint` 冻结当前目录或同仓库登记的另一工作树。首次冻结时，当前项目工作区的磁盘内容就是任务起点。若要比较接力前后的差异，应在委托工作开始前记录起点。

```sh
roast link delegate codex "完善导入流程" --acceptance "保留空行和中文"
roast link checkpoint t1 --report "记录当前工作区作为起点"
roast link checkpoint t1 --source ../import-worktree --report "已实现导入，待验证"
roast link replay --task t1
roast link checkout t1 --at 23
roast link fork t1 claude --at 23 --goal "试试流式解析"
```

`checkout` 输出新工作树的绝对路径，原目录和原任务保持不变。`fork` 从指定事件序号之前或当时最新的已记录快照派生新任务。后续可让目标成员领取，或通过 `run --task` 启动。回放不能复现两次快照之间尚未保存的文件状态。

交接给独立客户端时，请从 `checkout` 输出的新目录启动它，或明确提供该目录并核对客户端的工作区权限。`hive_claim` 只改变归属，不会切换客户端的当前目录。MCP 的 `hive_checkpoint` 冻结的是服务配置中的项目根目录。若在另一份工作树完成修改，请等对方交付并停止编辑，再由操作员在原项目执行 `roast link checkpoint t1 --source "<新工作树路径>"`。托管模式会自动提供当前副本的路径。

## 审阅与回写

`roast link apply t1` 只预览最终快照相对该任务起点的变化。审阅文件列表和补丁后，使用预览显示的 `--confirm` 与完整快照 ID 确认应用。预览正文最多约 256 KiB。遇到截断、非 UTF-8 文本或二进制文件，请先用 `checkout` 检查原始内容。

回写前逐个检查所有涉及的路径、权限和起点文件字节。冲突、链接或文件与目录互换时拒绝覆盖。无关文件的本地改动会保留。实际写入前再次检查，出错时尝试按相反顺序恢复已写文件。若恢复时文件又发生变化，会列出需要手动检查的路径。回写仅改变工作区文件，保留 Git 暂存区、分支和 HEAD。不会自动提交或推送。

## 文件与信任边界

- 现场取自磁盘，包含未提交和未跟踪的普通文件。一个文件若同时有暂存和未暂存的修改，交接的是磁盘上的最终版本。使用 Git 原始对象读写，保留 CRLF、编码和二进制字节。内部 Git 操作禁用钩子，不用项目的 clean 或 smudge 过滤器转换文件。
- 遵循项目的 Git 忽略规则筛选未跟踪文件。另排除 `.roast`、`.claude`、`.codex`、`.agents`、`.opencode`、`opencode.json`、`opencode.jsonc`、`.mcp.json`、`logs`、`node_modules`、`.env*`、`.npmrc`、`*.key`、`*.pem` 等常见敏感路径，包括这些路径下已跟踪的文件。接力副本不自动安装依赖。
- 读取按原项目的权限规则检查。遇到需要询问或拒绝读取的文件会停止。稀疏检出缺少已跟踪文件时，请改用完整工作树，避免把缺少的文件视为删除。链接、子模块、未解决的 Git 冲突及部分跨平台不兼容的路径（如 Windows 设备名）不支持自动接力。单文件上限 128 MiB，回写涉及的文件修改前后合计最多 256 MiB。
- Link 和 Arena 只从 PATH 中的绝对目录查找 Git，跳过项目、当前工作树和 `node_modules/.bin`。请使用独立安装的 Git。
- 路径排除无法识别普通源码和报告中夹带的秘密。Git 工作树共享对象库、引用和仓库配置，外部工具也可能访问其他目录。涉及不可信程序或敏感源码时请使用独立的系统沙箱，并检查要分享的内容。

## 存储与清理

工作树位于 `~/.roast/relay/wt-*`，可用项目外的本地 `ROAST_HOME` 更改根目录。快照写入当前仓库的 Git 对象库，以 `refs/roast/relay/<完整提交 ID>` 保留，常规 Git 垃圾回收后仍可回放。镜像推送或同步全部 Git 引用可能包含这些私有快照。

`roast link prune --yes` 按仓库清理已释放且未改变的接力工作树。输出 `removed` 和 `kept`，后者列出保留原因。仍在使用、有改动、额外提交、暂存项、未跟踪或忽略内容的目录会保留。手动打开的副本若仍在使用，请先通过 `git worktree lock <目录>` 锁定。清理保留事件日志和快照引用，后续仍可重新检出。
