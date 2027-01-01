# amr (Antigravity Multi-agent Runner)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

`amr` 是一个 **Antigravity 插件 + 轻量级 Node.js CLI**（唯一第三方依赖：`yaml`）。它由 Antigravity 编排，把编码任务外包给本机的低成本无头 CLI（ZCode/GLM、Kimi Code、DeepSeek Harness），在独立 `git worktree` 中隔离执行，通过确定性代码护栏检查越界、主仓完整性、实际模型路由与测试结果，输出约 30 行的低 token 报告供审核、返工、合并或丢弃。

> **定位说明**：`amr` 是本地 CLI 编排器，**不是 API 反代/中转服务**——所有模型推理均由本机已安装的官方 CLI 本体直连官方服务端点完成。

## 核心特性

- **工作树物理隔离与只读依赖联接（`worktree_links`）**：每个任务运行在 `<repo>.amr-wt/<id>`（分支 `amr/<id>`），`.amr/` 与声明的 CLI 副产物目录（含 `lean_headless` 生成的临时 `.zcode/`）自动写入共享 `.git/info/exclude`。支持在 `.amr.yaml` 声明 `worktree_links`（如 `.venv`、`node_modules`），建 worktree 时以目录联接（Windows Junction / POSIX symlink）链向主仓并自动排除，拒绝与 `allowed_paths` 重叠，执行期间若被改动报 `LINKED-ENV WARN`，**清理 worktree 前先安全卸载联接节点本身**，杜绝穿透误删主仓依赖。
- **派发前 `test` 预检、基线记录与多行脚本**：
  - `spec` 校验器直接拒绝以 `pwsh`/`powershell -Command` 开头的嵌套包装（防外层引号吞 `$var`，`pwsh -File` 放行），并原生支持 YAML `|` 多行 `test` 脚本块（自动写临时 `.ps1`/`.sh` 以 `-File` 执行后清理）；
  - `preflight` 默认开启（任务书可设 `preflight: false` 关闭）：建好 worktree 并挂好联接后、启动执行端前先跑一次 `spec.test`——命令/解释器跑不起来直接清理空 worktree 并以 `exit 2` 拒绝派发（零额度消耗；TDD 待新建测试文件在 `allowed_paths` 内自动豁免为基线失败）；base 上失败或已绿均写入报告 `BASELINE:` 行，base 已绿时最终通过会标注 `already green at base`（最终 `PASS` 仍要求 `exit 0`）。
- **结果导向确定性护栏（不交给模型猜）**：
  - `scope`：所有修改/新增/删除文件（含 `.env` 等未跟踪文件）必须落在任务书 `allowed_paths` 内；
  - `main-repo`：主仓库 ref 变更必须能对应 `.git/amr/merge.log` 的合法合并链，主工作区改动或共享联接改动列为 `WARN` 不误阻断；
  - `gate`（防门禁放松）：自动检测删除测试文件、新增 `skip`/`xfail`/`only`/`todo` 标记、修改测试配置/入口脚本（含 `pyproject.toml` pytest 段与 `package.json` test 脚本）；命中后标 `gate=WARN` 并要求 `amr merge <id> --ack-gate "<理由>"` 主脑审阅完整 diff 后会签（写入 commit `Gate-Ack:` 与 `merge.log`）；
  - `model-route`：对声明 `zcode_model` 的 ZCode 档位，动态注入临时只读配置快照（不改用户原配置）并在执行后按 `traceId` 核对实际命中的 `providerId/modelId`，杜绝静默回退烧错额度池；
  - `test` / `timeout` / `PASS_RECOVERED`：测试命令超时设保底时长；对 ZCode 默认不设硬超时（`max_timeout_sec: 0`），并在 `turn.completed` 后滞留超 15 秒时自动无损回收。即使进程超时或异常退出，只要 `allowed_paths` 内改动与测试全过，则判为 **`PASS_RECOVERED`**（退出码 `0`，允许合并但报告附显性 `RECOVERY NOTICE`，**合并前必须审核完整 diff**）。
- **ZCode 实时观测、`OBSERVER_BLIND` 自检、真成本指标与执行端纪律**：通过 `amr watch <id> [--follow]` 实时追踪阶段、轮次、工具调用（含 `tools/call` 并行度）、token（按 `model.response.diagnostics` 拆分 `cache%` / `new` / `out` 真成本，不再把缓存读与新增输入混算）与事件时间线；启动后 45 秒未捕获任何日志事件自动触发 **`OBSERVER_BLIND`** 并退回“只等不杀”保护；自动记录 ZCode `cliVersion` 与入口文件 `sha256` 指纹；每次执行自动在隔离 worktree 注入极简 `.amr/WORKER_RULES.md`（鼓励批量并发读、禁后台常驻 Bash、禁碰 `worktree_links` 与弱化测试）。
- **默认无头精简配置与参数透传**：针对 `zcode` 默认开启 `toolsearch_mode=auto` 与 `lean_headless=true`（在隔离 worktree 生成临时 `.zcode/config.json` 禁用非白名单插件，通过 `keep_plugins` 按需放行，零影响桌面端全局配置），并支持 `workflow_mode`（`disabled` / `onDemand` / `alwaysOn`）透传，优先级为 `任务书 spec > 执行端档位 > CLI 全局配置 > 内置默认`。
- **重试会话自动续跑与原地回退**：`amr retry` 自动从 `progress.json` 或 ZCode 日志回填 `sessionId` 续接上下文；若 `--resume` 遇到会话失效且无新改动，自动原地回退为新会话继续完成任务。
- **额度耗尽优雅暂停（退出码 `4`）**：识别 429 / 限流 / 5h 或周套餐耗尽，标为 `PAUSED_QUOTA`，完整保留 worktree 半成品且不消耗 `max_retries`，交由 Antigravity 询问用户是否切备用池原地接力或等待重置。
- **两层低 Token 报告**：默认输出 ~30 行摘要；`--diff [path...]` 按需查看单文件 diff（默认排除 lockfile/构建产物、8KB UTF-8 安全截断）。
- **并发防冲突与安全合并**：派发前精确检测 `allowed_paths` 重叠；合并时持 `merge.lock`（自动清理死 PID 锁），仅提交范围内文件，先在 worktree 合入最新主分支并重跑测试，再 squash 合并回主分支。

## 已知限制与协同分工边界

- **ZCode Start Plan 无头可用性以实测探测为准（不再硬编码拦截）**：`amr` 已移除对 `account:bigmodel-start-plan` 的写死拦截，改为通过 `amr doctor --probe start-plan` 发送最小只读探测并核验实际路由。在当前 ZCode `4.2.4`（CLI `0.18.4`）未写入 standalone Start Plan 凭证时，无头调用会静默回退到其他供应商（`probe` 会明确标 `UNAVAILABLE` 并报出实际回退路由）；如需消费 **Start Plan** 额度，请先用 `amr doctor --probe start-plan` 验证，若不可用则采用**桌面端接力**（Antigravity 编写任务书与隔离 worktree → 在 ZCode 桌面端打开执行 → 回到 Antigravity 审核 diff、跑测试并合入）。
- **无头模式适用粒度与并发规范（防长程空转与资源争用）**：
  - 适合走 `amr run`：边界清晰、单任务 **≤ 3–5 个文件**、约 **5–15 分钟**内可单测闭环的确定性子任务；较大需求建议由 Antigravity 拆成多个路径不重叠的小任务书分批派发。
  - **同一仓库建议并发不超过 2 路**：并行派发时确保 `allowed_paths` 严格互斥，避免过度并发争抢本机 CPU/IO 与接口限流；并在任务书中提供精确入口签名与参考文件，减少执行端零散只读探测轮次。
  - 适合走 ZCode 桌面端接力：跨越多层（如 10+ 文件）、需要复用主仓长期记忆、过程实时可视纠偏或依赖 ZCode 内部子 Agent 长程探索的任务。
  - 常规实现建议优先使用 `glm-flash` / `glm-53` / `kimi`；复杂逻辑可使用 `GLM-5.4` `high`/`max`（`zcode` 默认 `max_timeout_sec: 0` 等待自然完成并持续输出实时进度，可通过 `amr watch <id> --follow` 观测，仅在确需硬截断时显式配置 `max_timeout_sec`）。
- **桌面端不可见无头临时会话**：`amr` 在 `<repo>.amr-wt/<id>` 隔离目录运行无头 CLI，不会自动注册到 ZCode 桌面端项目栏，且合并/丢弃后会清理临时 worktree 目录。

## 安装与配置

### 1. 安装依赖与全局 CLI
```powershell
npm install
npm link
```

### 2. 配置 `~/.amr/executors.yaml`
参考 [config/executors.example.yaml](config/executors.example.yaml) 创建 `~/.amr/executors.yaml`，将 `<YOUR_USER>`、`<ZCODE_INSTALL_DIR>`、`<YOUR_ZCODE_DATA_DIR>` 替换为你的本机实际路径（单个仓库可用根目录 `.amr.yaml` 覆盖同名档位）。

### 3. 安装 Antigravity 插件（可选，Windows PowerShell 7）
```powershell
pwsh -NoProfile -File tools/install-plugin.ps1
```
或手动将 `plugin.json`、`assets/logo.svg`、`skills/amr/SKILL.md`、`README.md` 复制到 `~/.gemini/config/plugins/amr/`。

### 4. 自检契约
```powershell
amr doctor
```

## 命令一览

| 命令 | 作用 |
|---|---|
| `amr run --spec <path>` | 校验任务书 → 路径冲突预检 → 建 worktree 与 `worktree_links` → 派发前 `test` 预检 → 执行 → 护栏检查 → 输出报告 |
| `amr retry <id> --feedback <file> [--executor <name>]` | 同 worktree 返工；同执行端且有 session id 时自动续会话，换 `--executor` 强制开新会话 |
| `amr report <id> [--diff [path...]] [--max-bytes <n>] [--json]` | 输出约 30 行摘要报告（含 `BASELINE:` 与 `gate`），或按文件输出带 8KB 截断与 lockfile 排除的 diff |
| `amr merge <id> [--ack-gate <reason>] [--force]` | 仅提交 `allowed_paths` 内改动（`gate=WARN` 须传 `--ack-gate` 会签）→ 在 worktree 合入最新基线分支并重跑测试 → squash 合并到主分支并记入 `merge.log` → 先安全卸载联接再清理 worktree 与分支 |
| `amr discard <id> --yes` | 先将含新文件的完整改动导出到 `discarded.patch`，再删除 worktree 与分支 |
| `amr status [--json]` | 列出当前仓库所有任务及其生命周期、实时进度与护栏状态 |
| `amr watch <id> [--follow] [--json]` | 查看任务实时进度快照与事件时间线（`--follow` 持续流式跟踪直至任务结束） |
| `amr doctor [--probe start-plan] [--json]` | 列出全部档位并对各 CLI 的 `--help`、账号凭证与 ZCode 版本指纹做契约检查；可选 `--probe start-plan` 实测 Start Plan 无头路由可用性 |

## 退出码约定

- `0`：成功（`PASS`、`PASS_RECOVERED` 或 `UNVERIFIED`）
- `2`：校验或前置检查失败（未启动执行端）
- `3`：护栏不通过（越界、测试失败、主仓未授权 ref 变更、静默模型回退、执行端非零退出等）
- `4`：额度耗尽或触发限流（`PAUSED_QUOTA`，保留 worktree 半成品且不扣重试次数）
- `124`：超时（已用 `taskkill /T /F` 结束整个进程树）
- `1`：其他错误

## 测试

```powershell
npm test
```

## License

[MIT](LICENSE) © 2026 wb2951516-collab
