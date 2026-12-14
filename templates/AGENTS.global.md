# 全局协作与偏好记忆（Antigravity ↔ Codex 共享）

本机全局规则维护在 `~/.codex/AGENTS.md`。在 Antigravity 的 `~/.gemini/config/GEMINI.md` 中设置读取指引，指向同一份文件。公开仓库只保存脱敏模板。

## 用户偏好
- **回复语言**：始终使用**简体中文**沟通（代码、标识符、路径、命令保留原文）。
- **Codex 模型与思考强度**：Antigravity 与 Codex 协作一律强制使用 `gpt-6.3-astra` + `high`，不得降级。
- **表达风格**：简洁直接、结果导向；先摸清现有代码事实再提问，有决策分歧时给带推荐项的简明选项。
- **需求特点**：用户有时会给出探索性/愿景式想法，请先结合项目现状收口边界，明确验收标准后再动手。

## 工作环境与仓库地图
- **系统**：Windows（PowerShell 5.1，注意命令分隔用 `;` 而非 `&&`）。
- **Windows 沙箱浏览器禁忌**：严禁在 Codex 沙箱内运行 Playwright / `chrome-headless-shell.exe`（会触发 `0x80000003` 系统异常弹窗）；真机浏览器验收统一由 Antigravity 内置 `browser` subagent 执行。
- **主要工作区示例**：`<workspace-root>/`
  - `<workspace-root>/antigravity-codex-workflow/`：Antigravity 与 Codex 协作的本地 MCP Bridge v2（实时任务日志位于 `logs/`）。
  - `<workspace-root>/dsh-mcp-bridge/`：Antigravity 与 DeepSeek Harness (`dsh --profile headless --json`) 协作的本地 MCP Bridge（走官方 API，用于大批量低成本初筛与长文本审计；与 Codex `gpt-6.3-astra`/`high` 形成「总控 + 初筛 + 精准复核验收」三方流水线）。
  - `<workspace-root>/<project-a>/`：业务项目目录（具体约定与架构见项目根目录 `AGENTS.md`）。

## 双 Agent 共享记忆约定
1. **进项目先读 `AGENTS.md`**：每个重点项目根目录的 `AGENTS.md` 是 Antigravity 与 Codex 的共同事实源（记录架构决策、接口真相、踩过的坑和当前状态）。
2. **重要变更后同步更新 `AGENTS.md`**：完成重大重构、修复隐蔽 Bug 或改变部署/同步链路后，把核心结论精炼追加到项目 `AGENTS.md`，确保另一侧 Agent 随时无缝衔接。
3. **验证优先**：所有代码改动以真实运行结果（单元测试、构建检查、端到端测试）为准，不做无依据的口头断言。
4. **GitHub 仓库自动同步更新**：凡已关联 GitHub 远端的项目或协作流仓库，在对话中完成实质改动并验证通过后，需自觉核对 `git status`、`git commit` 并 `git push` 到对应远端；若修改了通用协作约定或 `codex-commander` 技能，同步脱敏版本到 `<workspace-root>/antigravity-codex-workflow/` 一并提交推送。推送前严禁误提交本地无关文件、运行日志或个人隐私信息。
