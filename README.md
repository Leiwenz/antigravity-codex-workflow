# Antigravity ↔ OpenAI Codex 双 Agent 协作工作流

一个**零第三方依赖**的 Node.js MCP Server（v2）+ Commander 编排技能 + 双 Agent 共享记忆体系，让 Google Antigravity 与 OpenAI Codex CLI 高效协作完成中大型工程交付。

## 为什么需要这套工作流？

直接让上层 Agent 同步调用 Codex CLI 常见三个痛点：
1. **MCP 调用超时**：长编码任务超过 ~3 分钟容易被宿主断开。
2. **进度黑盒**：等待过程中看不到 Codex 在读哪些文件、跑什么测试，无从判断是否卡死或跑偏。
3. **记忆割裂与模型漂移**：双侧 Agent 各自为战、记忆不互通，或底层模型/思考强度被意外降级。

这套工作流将两者明确分工：
- **Antigravity（Tech Lead / Commander）**：收敛需求歧义、拆解工程规格、低频唤醒追踪进度、真机浏览器验收与把关交付。
- **Codex（Specialized Executor / Reviewer）**：通过异步后台作业独立完成深度研发、构建校验与独立代码审查。
- **双侧共享 `AGENTS.md`**：项目级与全局 `AGENTS.md` 作为共同事实源，保持上下文统一。

---

## 目录结构

```text
.
├── server.mjs                        # 零依赖 Node.js MCP Bridge v2（强制 gpt-6.3-astra + high，支持 env 覆盖）
├── server.test.mjs                   # 入口、失败、超时和续接回归
├── fixture.mjs                       # 离线子进程与临时目录
├── invariants.test.mjs               # 终态、流边界、权限与资源属性
├── bench.mjs                         # 与 Git 基线交替运行的离线基准
├── docs/INVARIANTS.md                # 历史问题、验证范围与性能数据
├── package.json                      # 基础元信息、语法检查和测试命令
├── AGENTS.md                         # 维护说明与验证边界
├── .gitignore                        # 忽略 logs/ 运行日志与临时文件
├── examples/
│   └── mcp_config.example.json       # Antigravity mcp_config.json 配置示例
├── skills/
│   └── codex-commander/
│       └── SKILL.md                  # Antigravity 侧 Commander 编排技能规范
└── templates/
    └── AGENTS.global.md              # 全局共享记忆模板（放置于 ~/.codex/AGENTS.md）
```

---

## 提供的 6 个 MCP 工具

| 工具 | 适用场景 |
|---|---|
| `codex_start` | **主力工具**：异步启动中大型编码/重构/调研任务（支持传 `session_id` 异步续接原上下文），立即返回 `job_id` 与实时进度日志路径 |
| `codex_status` | 查看指定 `job_id`（或全部任务）的实时思考、命令执行、文件变更事件流与最终输出 |
| `codex_stop` | 中止卡死或跑偏的异步后台任务 |
| `codex_exec` | 同步执行 90 秒以内的轻量只读审查或小规模检索 |
| `codex_reply` | 同步续接指定 `session_id`（快速追问或收尾记忆同步） |
| `codex_review` | 调用 `codex review` 审查未提交改动、分支 diff 或指定 commit |

### 模型与思考强度硬锁定

`server.mjs` 默认将 `codex_start`、`codex_exec`、`codex_reply` 与 `codex_review` 强制锁定为：
- **模型**：`gpt-6.3-astra`
- **思考强度**：`high`

外部调用参数不会将其意外降级；如需调整，可通过 MCP 进程环境变量 `CODEX_ENFORCED_MODEL` 与 `CODEX_ENFORCED_REASONING_EFFORT` 统一覆盖。

### 执行结果与续接

- `codex_exec`、`codex_reply` 与 `codex_start` 共用 JSONL 解析和终态判断。异步启动只表示任务已派发。请用 `codex_status` 指定 `job_id` 获取单个任务的执行结果。
- 非零退出、信号退出、`turn.failed`、未被后续 `turn.completed` 消除的 `error`、超时和手动停止，都会在结果中返回 `isError: true`。错误原因与部分输出分栏展示。成功时先读 `-o` 文件，缺失时回退到完整的非 `commentary` 回复。完整 JSON 即使没有末尾换行也会被处理。
- 新任务和续接均默认请求 `read-only`。需要工作区写入时显式传 `sandbox: "workspace-write"`。续接使用 `codex exec -s <mode> -C <cwd> resume ...`，`sandbox_requested` 表示发送给 CLI 的请求。桥无法从当前事件流确认实际权限，因此返回 `sandbox_effective: unconfirmed`。

### 实时进度日志

所有 `codex_start` 启动的任务都会将时间线、命令退出码与文件变更实时写入 `logs/<job_id>.md`（已通过 `.gitignore` 忽略），可随时打开查看。桥在每个含进度的数据块处理完毕前同步写出摘要。运行中若追加日志失败，指定任务的 `codex_status` 会显示 `log_warning`。

桥进程内保留全部进行中的任务，以及最近 24 小时内最多 100 条已结束任务。任务结束并关闭输出流后会释放子进程和计时器引用。过期、超出数量上限或重启后，旧任务无法再通过 `codex_status` 查询，磁盘日志仍保留。

### 离线检查

Node.js 20 及以上版本可直接执行 `npm run check` 和 `npm test`。测试使用内存子进程和独立临时目录，无需登录 Codex。真实 CLI 的会话恢复和权限生效情况需要单独验证。

本地 Git 含 `27eacef` 对象时可运行 `npm run bench`，复核六个工具定义、不同分片下的 JSONL 性能、实时日志和状态查询。详见[不变量与离线复验](docs/INVARIANTS.md)。

---

## 4 步快速安装与跨设备复用

### 前置依赖
- Node.js `>= 20`
- 已安装并登录 OpenAI Codex CLI（全局 `codex` 或 Codex 桌面端 / VS Code 插件内置 `codex.exe`）

### 1. 克隆仓库
```bash
git clone https://github.com/Leiwenz/antigravity-codex-workflow.git
```

### 2. 配置 Antigravity MCP (`mcp_config.json`)
参考 [examples/mcp_config.example.json](examples/mcp_config.example.json)，在 Antigravity 的 `mcp_config.json` 中注册 `codex` 服务（将路径替换为本地克隆目录）：
```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["<path-to-antigravity-codex-workflow>/server.mjs"],
      "env": {
        "CODEX_ENFORCED_MODEL": "gpt-6.3-astra",
        "CODEX_ENFORCED_REASONING_EFFORT": "high"
      }
    }
  }
}
```

### 3. 安装 Commander 技能
将 [skills/codex-commander/SKILL.md](skills/codex-commander/SKILL.md) 复制到 Antigravity 全局技能目录：
- `~/.gemini/config/skills/codex-commander/SKILL.md`

### 4. 部署共享记忆模板
将 [templates/AGENTS.global.md](templates/AGENTS.global.md) 复制到 `~/.codex/AGENTS.md`，并按本机环境调整。在 Antigravity 的 `~/.gemini/config/GEMINI.md` 中加入指引，让它读取同一份 `~/.codex/AGENTS.md`。

在每个业务仓库根目录维护一份 `AGENTS.md`，供双方查阅架构、数据契约与验证命令。

---

## 实战避坑指南

1. **低频定时唤醒，不轮询**：派发 `codex_start` 后使用定时唤醒（`schedule` 180s~240s）配合 `codex_status` 检查进度，避免高频空转消耗上层模型额度。
2. **单写者原则**：Codex 在 `workspace-write` 模式下修改某目录时，Coordinator 不要并发修改同一目录文件。
3. **Windows 沙箱浏览器禁忌**：在 Windows 环境下，**切勿要求 Codex 在沙箱内运行 Playwright / `chrome-headless-shell.exe`**（可能触发系统异常弹窗 `0x80000003`）；浏览器真机视觉与交互验收统一交给 Antigravity 内置 `browser` 子代理执行。
4. **Windows PowerShell 5.1**：传递多条串联命令时注意使用 `;`（而非 `&&`）。
