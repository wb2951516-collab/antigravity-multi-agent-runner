# amr 第 1–2 期完整实施计划

- 日期：2026-12-24
- 设计依据：`docs/superpowers/specs/2026-12-24-amr-design.md`（§1–§13，含第 0 期实测能力矩阵）
- 目标：以 TDD 方式落地完整的 `amr` CLI（Node.js + 唯一第三方依赖 `yaml`）、全套单元与假执行端集成测试、Antigravity 插件（`plugin.json` + `skills/amr/SKILL.md`）与本机真实端到端闭环验证。

## 模块划分与验收标准

| 模块 | 职责 | 测试覆盖 |
|---|---|---|
| `src/errors.js` | 退出码约定（0/1/2/3/124）与 `AmrError` | 随各模块验证 |
| `src/glob.js` | 路径归一化、全通配/越权检测、glob 匹配、scope 校验（支持 `.amr/` 与 CLI 声明的 `ignored_artifacts`）、精确段级重叠检测 | `test/glob.test.js` |
| `src/spec.js` | Markdown + YAML frontmatter 解析、严格白名单校验、字段级报错与修正提示 | `test/spec.test.js` |
| `src/git.js` | git 封装（`GIT_TERMINAL_PROMPT=0`、UTF-8 路径）、worktree 生命周期、`info/exclude`、ref/status 快照、`git add -N` diff stat、patch 导出 | `test/git.test.js` |
| `src/process.js` | 跨平台子进程执行、Windows `.ps1`/`.cmd` 适配、超时 `taskkill /T /F` 杀进程树、测试命令执行 | `test/process_state.test.js` |
| `src/state.js` | `.git/amr/` 状态目录读写、`attempts/<n>/` 归档、`merge.lock`（带死 PID 自动清理）、`merge.log` | `test/process_state.test.js` |
| `src/config.js` | 加载 `~/.amr/executors.yaml` + `.amr.yaml` 同名覆盖、命令模板替换（`{prompt}`/`{cwd}`/`{session}`）、默认排除规则与 `max_retries` | `test/config_parser.test.js` |
| `src/parser.js` | 基于第 0 期真实样本提取 `session_id`（正则 + JSON 回退）与“最终回复末尾 600 字” | `test/config_parser.test.js`（直接读取 `test/fixtures/cli/`） |
| `src/guardrails.js` | `scope`、`main-repo`（ref 对照 `merge.log` 判 FAIL；主工作区变动判 WARN）、`test`、`timeout` 四项判定与 `PASS`/`FAIL`/`UNVERIFIED` 汇总 | `test/guardrails_report.test.js` |
| `src/report.js` | 约 30 行默认摘要、`--diff [path...]`（默认 8KB 截断 + lockfile/构建产物排除）、`--json` | `test/guardrails_report.test.js` |
| `src/commands/{run,retry,report,merge,discard,status,doctor}.js` + `bin/amr.js` | 全部 7 个子命令完整实现与 CLI 入口 | `test/integration.test.js`（驱动 `test/fake-executor.js` 覆盖 §11 全部场景及并行合并） |
| `plugin.json` + `skills/amr/SKILL.md` + `README.md` | Antigravity 插件封装、标准编排流程 Skill（覆盖派发、后台通知、审核、返工上限、用户授权 discard/merge 等纪律），并同步至 `~/.gemini/config/plugins/amr/` 与 `~/.amr/executors.yaml` | 结构校验 + 全局 `amr doctor` + 真实小仓库端到端派发/审核/合并 |

## 执行顺序（严格 TDD）
1. ✅ 基础核心：`errors`、`glob`、`spec`、`git`、`process`、`state`（16/16 已绿）。
2. `config` + `parser`（用第 0 期真实样本测试）。
3. `guardrails` + `report`（覆盖 `main-repo` §12-1 规则与 8KB 截断）。
4. 7 个命令 + `bin/amr.js` 入口 + `test/fake-executor.js` 全场景集成测试。
5. Antigravity 插件封装（`plugin.json`、`skills/amr/SKILL.md`、logo、README）、本机安装与 `npm link`。
6. 真实 `amr doctor` 与真实临时 git 仓库端到端闭环验证。
