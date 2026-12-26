# amr 第 0 期：执行端真实输出抓样本 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal：** 在用户本机录下 ZCode、Kimi 无头运行的真实输出和行为，以及 DSH headless 的帮助信息，作为第 1 期解析代码和测试的样本。

**Architecture：** 写一个 PowerShell 7 探测脚本：在 `$env:TEMP` 下为每个执行端建一个独立的一次性 git 仓库；每个执行端跑一个极小的任务，再续接会话跑一次追加任务；把 stdout、stderr、退出码、耗时、git 状态全部落盘，最后生成 `summary.json`。

**Tech Stack：** PowerShell 7（`pwsh`）、git、node。

**Spec：** `docs/superpowers/specs/2026-12-24-amr-design.md`（§5、§10、§12-2、§13）

## Global Constraints

- 只能用 `pwsh` 7 运行，脚本第一行写 `#Requires -Version 7`。
- 脚本**不改动**任何执行端的配置文件，也**不碰**工作区里的现有文件。所有临时仓库都建在 `$env:TEMP\amr-capture-<时间戳>\`。
- 每次执行端调用都有硬超时（默认 600s），超时后用 `taskkill /T /F` 结束整个进程树。
- 输出目录：`<workspace>\test\fixtures\cli\capture-<时间戳>\`。
- 执行端路径用参数传入，默认值和设计文档 §5 一致。

## Review Focus

1. **执行端自己做了提交**：脚本要记录运行前后的 `git rev-list --count HEAD`。设计 §9 假设执行端不会提交，如果它提交了，合并流程就得改。
2. **执行端写到了仓库外**：运行前后对比临时根目录 `$env:TEMP\amr-capture-*\` 下仓库以外的文件列表。
3. **找不到 session id**：正则匹配不上时，不能跳过续接这一步而不留记录。要在 summary 里写 `resume: "skipped: no session id"`，并保留原始输出供人工判断。
4. **输出编码**：GLM/Kimi 输出的中文在 Windows 上可能出现乱码。所有输出都按 UTF-8 字节原样保存，脚本开头设置 `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()`。
5. **Kimi 的工作目录**：Kimi 没有 `--cwd` 参数，脚本用 `Start-Process -WorkingDirectory` 指定，并检查改动确实落在临时仓库里。

---

### Task 1：探测脚本

**Files：**
- Create: `tools/capture-cli-samples.ps1`

**Interfaces：**
- Produces: 输出目录里的这些文件：
  - `<cli>.run1.stdout.txt`、`<cli>.run1.stderr.txt`
  - `<cli>.run2.*`（续接会话那次）
  - `<cli>.git-before.txt`、`<cli>.git-after.txt`
  - `dsh.headless-help.txt`
  - `summary.json`
- `summary.json` 的结构：`{ cli: { version, run1: {exitCode, durationSec, commitsAdded, changedFiles[], timedOut}, sessionId|null, run2: {...}|{skipped:"<原因>"} } }`

- [ ] **Step 1：参数与骨架**
  - 参数：`-ZCodeCjs`、`-KimiExe`、`-DshCmd`（默认值同设计 §5）、`-TimeoutSec 600`、`-Only zcode,kimi,dsh`、`-DryRun`。
  - `-DryRun` 只打印每个执行端将要执行的完整命令行和临时目录，不调用执行端。

- [ ] **Step 2：一次性仓库**
  - 函数 `New-ScratchRepo([string]$name) -> string`：`git init`，写入 `calc.js`（`module.exports = {};`）和 `README.md`，然后提交。

- [ ] **Step 3：带超时的执行函数**
  - 函数 `Invoke-Captured([string]$exe, [string[]]$args, [string]$cwd, [string]$prefix) -> hashtable`
  - 用 `Start-Process` 并重定向 stdout/stderr 到文件，`WaitForExit` 等待超时，超时就 `taskkill /T /F`。
  - 返回值：`exitCode`、`durationSec`、`timedOut`。

- [ ] **Step 4：各执行端的调用方式**
  - 统一任务（run1）：`在 calc.js 中导出 add(a,b) 返回两数之和，并新建 calc.test.js 用 node:assert 测试它。只改这两个文件，不要提交。`
  - 续接任务（run2）：`再导出 sub(a,b) 并补测试，不要提交。`
  - **zcode**：
    - run1：`node <cjs> -p <run1> --cwd <repo> --json --mode yolo`
    - run2：`node <cjs> --resume <sid> -p <run2> --cwd <repo> --json --mode yolo`
  - **kimi**：工作目录为 `<repo>`。
    - run1：`<exe> -p <run1> -y --output-format stream-json`
    - run2：`<exe> -S <sid> -p <run2> -y --output-format stream-json`
  - **dsh**：只执行 `dsh --profile headless --help`，保存为 `dsh.headless-help.txt`，不跑任务（避免在不清楚参数的情况下无人值守挂住）。
  - 先用 `--version` / `-v` 记录各执行端的版本。

- [ ] **Step 5：session id 提取（尽力而为）**
  - zcode：正则 `sess_[A-Za-z0-9_-]+`，取第一个匹配。
  - kimi：逐行解析 JSON，在任意层级找名字匹配 `^session(_?id)?$`（不区分大小写）的字符串字段。
  - 都没找到时，`run2 = {skipped: "no session id"}`。

- [ ] **Step 6：git 现场记录**
  - 每次运行前后都记录：`git status --porcelain=v1 -uall`、`git rev-list --count HEAD`、`git log --oneline -5`。
  - 计算 `commitsAdded` 和 `changedFiles`。

- [ ] **Step 7：DryRun 验证（在沙箱内执行）**
  - 运行：`pwsh -NoProfile -File tools/capture-cli-samples.ps1 -DryRun`
  - 预期：打印 3 段命令行和临时目录路径，退出码 0，不产生任何执行端进程。

- [ ] **Step 8：Commit**
  - 当前工作区还不是 git 仓库，这一步先执行 `git init`，并把旧 zip 放进 `archive/`。**这一步要先征得用户同意。**

### Task 2：用户在本机执行（需要用户操作，或授权在沙箱外执行）

- [ ] 运行：`pwsh -NoProfile -File tools/capture-cli-samples.ps1`
- [ ] 预期：两个执行端各跑两次，生成输出目录和 `summary.json`，大约花几分钟，会消耗少量执行端额度。
- [ ] 用户先浏览一遍输出，确认里面没有令牌或密钥之类的敏感信息，再交给我分析。

### Task 3：分析样本并回写设计文档

- [ ] 根据样本确定 zcode 和 kimi 的 `session_regex`、“最终回复”从哪里提取、退出码的含义，以及是否会自己提交（Review Focus 1）。
- [ ] 根据 DSH 的 help 填写 dsh 档位，关闭 §12-2。
- [ ] 更新设计文档 §5 和能力矩阵；如果发现和设计假设冲突（比如执行端会自己提交、会写到仓库外），**先停下来汇报**，再改设计。
- [ ] 把样本精简成第 1 期要用的测试样本：`test/fixtures/cli/{zcode,kimi}/run1.stdout.txt` 等。
