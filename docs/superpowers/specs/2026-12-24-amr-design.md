# amr（Antigravity Multi-agent Runner）设计文档

- 日期：2026-12-24
- 来源：对 `antigravity-multi-agent-runner.zip`（VSIX v0.1.0）做 grill-me 评审后，12 个决策的汇总
- 状态：设计已定稿；§12-1、§12-2 均已确认关闭（第 0 期实测完成）

## 1. 目标与非目标

**目标**：由 Antigravity 来编排，把编码任务外包给本机的低成本执行端（ZCode/GLM、Kimi Code、DeepSeek Harness）。执行端在 git worktree 里隔离执行；确定性检查全部交给代码；Antigravity 只读取低 token 的判定报告，再决定返工、合并还是丢弃。

**非目标**：
- 可视化面板（旧 VSIX 退役）
- 系统级沙箱
- 按执行端限制并发数
- 驱动 ACP / app-server 协议

## 2. 形态

- 一个 Antigravity 插件，包含：
  - `amr` CLI（Node.js，唯一第三方依赖：`yaml`）
  - 一份 Skill，规定 Antigravity 的标准流程
- `amr run` 和 `amr retry` 由 Antigravity 通过 `run_command` 放到后台执行，完成后系统自动通知，不需要轮询。
- 所有 `amr` 子命令都在**沙箱外**执行：执行端可执行文件和仓库外的 worktree，沙箱都访问不了。用户第一次用时，对 `amr <子命令>` 前缀选“始终允许”。

## 3. 命令

| 命令 | 作用 |
|---|---|
| `amr run --spec <path>` | 校验任务书 → 冲突预检 → 建 worktree → 执行 → 护栏检查 → 生成报告 |
| `amr retry <id> --feedback <file> [--executor <name>]` | 在同一个 worktree 里返工；能续会话就续 |
| `amr report <id> [--diff [path...]] [--json]` | 两层报告（见 §8） |
| `amr merge <id> [--force]` | 见 §9 |
| `amr discard <id> --yes` | 先导出 patch 备份，再删除 worktree 和分支 |
| `amr status [--json]` | 列出所有任务及其状态 |
| `amr doctor` | 列出所有档位；对照各 CLI 的 `--help` 做契约检查 |

退出码约定：`0` 成功 / `2` 校验或前置检查失败（还没启动执行端）/ `3` 护栏不通过 / `4` 额度耗尽或限流暂停（`PAUSED_QUOTA`，保留 worktree 且不扣重试次数）/ `124` 超时 / `1` 其他错误。

## 4. 任务书（Markdown + YAML frontmatter）

```markdown
---
id: login-api              # 必填，^[a-z0-9._-]+$，不能与已有任务重复
executor: kimi-think       # 必填，必须是已定义的档位
allowed_paths:             # 必填，不能为空；不允许 "**"、"*"、"/" 这类全通配
  - src/auth/**
  - tests/auth/**
test: npm test -- auth     # 可选；也可写 {none: "<理由>"}，作为有记录的豁免
timeout_sec: 1800          # 可选，默认 1800
---
## 目标 / 约束 / 验收标准（自由正文，给执行端读）
```

- 校验在启动执行端**之前**完成。任何一项不合格都以退出码 2 结束，报错里写明是哪个字段、该怎么改。
- 校验通过后，任务书复制到 `.git/amr/tasks/<id>/spec.md` 和 worktree 里的 `.amr/TASK_SPEC.md`，之后一律以副本为准。
- 不认识的字段直接报错，不会悄悄忽略。

## 5. 执行端档位（声明式配置）

配置文件：`~/.amr/executors.yaml`，仓库里的 `.amr.yaml` 可以覆盖同名档位。

```yaml
clis:
  zcode:
    cmd: [node, '<ZCODE_INSTALL_DIR>\resources\glm\zcode.cjs']
    prompt_args: [-p, '{prompt}', --cwd, '{cwd}', --json, --mode, yolo]
    resume_args: [--resume, '{session}']
    session_regex: 'sess_[A-Za-z0-9_-]+'      # 第 0 期实测确认（0.18.4 JSON 顶层 sessionId）
    output_format: zcode-json                 # 最终回复取顶层 JSON response 字段
    extra_args: [--disallowed-tools, 'AskUserQuestion,WebFetch,WebSearch']
    env:                                      # 仅注入子进程环境，不改 ZCode 任何配置文件
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '<ZCODE_INSTALL_DIR>\resources\config\provider\zcode-builtin.json'
      ZCODE_DATA_BASE_DIR: '<YOUR_ZCODE_DATA_DIR>'
      ZCODE_CREDENTIALS_FILE: 'C:\Users\<YOUR_USER>\.amr\zcode-credentials.json'
      ZCODE_CREDENTIAL_SECRET_FILE: 'C:\Users\<YOUR_USER>\.amr\zcode-credential.secret'
      ZCODE_MODEL_RETRY_MAX_RETRIES: '2'      # Fail Fast：遇到 5h/周额度限流 ~15s 内快速失败，不傻等默认 11 次退避
      ZCODE_MODEL_RETRY_MAX_DELAY_MS: '10000'
    ignored_artifacts: ['.mimosa/']           # ZCode 本地插件副产物，写进 info/exclude 且不参与 merge
    help_args: [--help]
    contract_flags: [-p, --cwd, --json, --mode, --resume]
  kimi:
    cmd: ['C:\Users\<YOUR_USER>\.kimi-code\bin\kimi.exe']
    prompt_args: [-p, '{prompt}', --output-format, stream-json]   # 0.27.0 禁止 -p 与 -y/--auto 合用；cwd 通过进程工作目录传入
    resume_args: [-S, '{session}']
    session_regex: 'session_[0-9a-fA-F-]{8,}'   # 第 0 期实测确认（0.27.0 末行 meta.session_id，避免匹配键名 session_id）
    output_format: kimi-stream-json           # 最终回复取最后一条 role=assistant 的文本 content
    help_args: [--help]
    contract_flags: [-p, --output-format, -S, -m]
  dsh:
    cmd: ['C:\Users\<YOUR_USER>\AppData\Roaming\npm\dsh.ps1']
    prompt_args: [--profile, headless, '{prompt}']   # 0.1.5-rc.3 headless profile 通过进程 cwd 运行，reasoning 走 stderr，最终回复走 stdout
    supports_resume: false
    output_format: plain-text
    help_args: [--profile, headless, --help]
    contract_flags: [--help]
executors:
  glm:            { cli: zcode, zcode_model: { providerId: 'bigmodel-api', modelId: 'GLM-5.4', reasoningLevel: 'max' } }
  glm-flash:      { cli: zcode, zcode_model: { providerId: 'bigmodel-api', modelId: 'GLM-5.3-Flash', reasoningLevel: 'high' } }
  glm-53:         { cli: zcode, zcode_model: { providerId: 'bigmodel-api', modelId: 'GLM-5.3', reasoningLevel: 'max' } }
  kimi:           { cli: kimi }                                        # 沿用 Kimi 默认模型（本机实测为 deepseek/deepseek-v4-flash；kimi-code/* 需订阅）
  kimi-think:     { cli: kimi, args: [-m, 'deepseek/deepseek-v4-pro'] }
  kimi-coding:    { cli: kimi, args: [-m, 'kimi-code/kimi-for-coding'] }
  zcode-ds-flash: { cli: zcode, zcode_model: { providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'off' } }
  zcode-ds-pro:   { cli: zcode, zcode_model: { providerId: 'deepseek', modelId: 'deepseek-v4-pro', reasoningLevel: 'high' } }
  dsh:            { cli: dsh }
```

### 第 0 期实测能力矩阵（2026-12-24）

| CLI | 实测版本 | 传工作目录 | 无头自动放行 | 续会话 | 选模型参数 | 最终回复位置 | 自行提交 / 仓库外写 |
|---|---|---|---|---|---|---|---|
| ZCode | 0.18.4 | `--cwd {cwd}` | `--mode yolo` | ✅ `--resume <sess_...>` | 无（桌面端默认） | stdout JSON `.response` | 否 / 否（插件会写 `.mimosa/`，由 `ignored_artifacts` 隔离） |
| Kimi | 0.27.0 | 进程 `cwd` | `-p` 默认自动执行（禁配 `-y`/`--auto`） | ✅ `-S <session_...>` | `-m <alias>` | stdout JSONL 末条 `assistant.content` | 否 / 否 |
| DSH | 0.1.5-rc.3 | 进程 `cwd` | `--profile headless` 内置 | ❌ `supports_resume: false` | 无独立 `-m`（走 profile / `--patch`） | stdout 文本（stderr 为 reasoning） | 仅验证 `--help` |

- **prompt 只有一句固定短指令**：“阅读 .amr/TASK_SPEC.md 并严格执行；只修改 allowed_paths 内的文件；不要提交。” 返工时追加“阅读 .amr/FEEDBACK-<n>.md 并修正”。
- `.amr/`（以及对应 CLI 声明的 `ignored_artifacts`）写进仓库共享的 `info/exclude`，越界检查时忽略这些目录且绝不在 `amr merge` 时被提交。
- 进程环境里注入 `GIT_TERMINAL_PROMPT=0`。Windows 下超时或取消时，用 `taskkill /T /F` 结束整个进程树。
- ZCode 没有 `--model` 命令行参数，但支持通过 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 注入临时只读快照覆写 `config.defaultModelSelection`（含必填 `options.reasoningLevel`），实现按档位精确路由供应商（额度池）与模型，且 `amr` **不修改**任何执行端原配置文件。关于 Start Plan（`account:bigmodel-start-plan`）：已移除早期硬编码拦截，改为通过 `amr doctor --probe start-plan` 实时探测并核对实际路由（2026-12-31 在 ZCode 4.2.4 / CLI 0.18.4 未写入独立 Start Plan 凭证时实测会静默回退至 `deepseek/deepseek-flash`，探测明确判 `UNAVAILABLE`）。

## 6. 状态与目录布局

```text
<repo>/.git/amr/
  tasks/<id>/spec.md  run.json  report.md  raw.log
            attempts/<n>/{report.md, raw.log}
            discarded.patch         # discard 时生成
  merge.lock                        # 里面记录 PID；进程已经不在的锁自动清理
<repo>.amr-wt/<id>/                 # worktree，分支名 amr/<id>
```

`run.json` 记录这些字段：基线分支、基线提交、执行端、session id、会话是否续接（以及原因）、尝试次数、每次的退出码、各项检查结果、主仓库快照。

## 7. 护栏（代码判定，不交给模型）

| 检查 | 规则 | 不通过时 |
|---|---|---|
| scope | worktree 里所有改动（包括新文件、删除）都要落在 `allowed_paths` 内，`.amr/` 除外 | FAIL，并列出越界文件 |
| main-repo | ① 主仓库的引用（ref）变化必须都能对应到 `amr merge` 的合并日志（`.git/amr/merge.log`）；② 主工作区的文件变化和执行前快照对比 | ① 不符合 → FAIL；② 有变化 → 只在报告里列为 WARN，不阻断 PASS |
| test | 退出码为 0；测试本身也受 `timeout_sec` 限制 | FAIL，并附上测试输出尾部 |
| timeout | 执行端在 `timeout_sec` 内退出 | FAIL |
| model-route | 档位声明 `zcode_model` 时，按 `traceId` 核对实际命中的 `providerId/modelId` 与声明一致 | FAIL（防静默回退烧错额度池） |

- 最终状态：`PASS`、`FAIL`、`UNVERIFIED` 或 `PAUSED_QUOTA`（额度耗尽/限流暂停，退出码 `4`，保留 worktree 半成品且不消耗 `max_retries`）。没配测试或使用了 `test.none` 豁免时，最高只能是 UNVERIFIED。
- **冲突预检**：`amr run` 时，如果 `allowed_paths` 和仍在运行或尚未合并的任务有重叠，以退出码 2 拒绝。

## 8. 报告

- 默认输出大约 30 行：
  - STATUS 和尝试次数
  - CHECKS
  - OUT-OF-SCOPE 文件
  - CHANGED 统计（先用 `git add -N` 把新文件纳入，再做 diff）
  - 测试失败尾部，最多 40 行，只在失败时输出
  - 执行端最终回复的末尾，最多 600 字
  - SESSION 行
- `--diff [path...]`：只输出指定文件，每次调用默认上限 8KB，超出就截断，并提示还剩多少没显示。lockfile 和构建产物默认排除，排除规则可以配置。
- `--json`：输出同样内容的 JSON。

## 9. 合并与丢弃

`amr merge <id>`：
1. **前置检查**：报告是 PASS（或带了 `--force`）；主工作区干净；主仓库当前分支等于基线分支；拿到 merge.lock。
2. 在 worktree 里**只** `git add` 落在 `allowed_paths` 内的改动，然后提交。范围外的文件不提交，并在输出里列出来。
3. 在 worktree 里 `git merge <基线分支>` 合入最新主分支，然后重跑测试。冲突或测试失败就中止，主分支保持不动。
4. 在主仓库执行 `git merge --squash amr/<id>` 并提交。提交信息包含：任务 id、执行端、尝试次数、CHECKS 摘要。
5. 删除 worktree 和分支，保留状态目录。

`amr discard <id> --yes`：先把完整改动（包括新文件）导出到 `discarded.patch`，再删除。Skill 规定 Antigravity 在调用前必须先征得用户同意。

## 10. 返工

- 同一个执行端、并且解析到了 session id：用 `resume_args` 续接会话。
- 解析失败或档位不支持续会话：开新会话，并在报告的 SESSION 行注明原因。
- 用 `--executor` 换执行端时，**强制开新会话**。
- 最多重试 3 次（可以配置），超过后以退出码 2 拒绝；Skill 规定这时 Antigravity 要找用户决定下一步。

## 11. 测试策略

- **单元测试（`node:test`）**：
  - 任务书校验，包括各种非法输入
  - glob 越界判定
  - 重叠检测
  - 报告渲染和字节截断
  - session id 解析（用第 0 期抓到的真实输出做测试样本）
- **集成测试**：写一个假执行端 `test/fake-executor.js`，在临时 git 仓库里按场景模拟以下行为，逐一断言护栏和合并流程的表现：
  - 正常改文件
  - 越界改文件
  - 改主仓库
  - 生成 `.env`
  - 挂起超时
  - 输出 session id
  - 非零退出
- **契约检查**：`amr doctor`。

## 12. 待确认事项

1. ✅ **已确认（2026-12-24），按下面的建议执行。** **main-repo 检查与“你同时在主仓库工作”冲突**：并行运行时，另一个任务的 `amr merge` 会改变主分支 HEAD；你或 Antigravity 在主仓库编辑文件，也会改变 `git status`。这两种情况都会让硬检查误报。
   **建议**：
   - 引用（ref）变化如果都能对应到 merge 日志里由 `amr merge` 产生的记录，就视为正常；
   - 主工作区里的文件变化只作为 **WARN** 列在报告中，不阻断 PASS。
   - 代价：执行端越界写主仓库时，只会以警告的形式暴露。
2. ✅ **已确认关闭（2026-12-24，第 0 期实测 `dsh 0.1.5-rc.3`）** **DSH 档位**：`dsh --profile headless --help` 确认为位置参数 `dsh --profile headless [task...]`，进程 `cwd` 传入工作目录，内置无头执行循环，无独立续会话与选模型参数（`supports_resume: false`），reasoning 输出到 stderr，最终回复输出到 stdout。已回填至 §5。

## 13. 分期

| 阶段 | 范围 | 验收 |
|---|---|---|
| 0 抓样本 | 在本机录下 ZCode 和 Kimi 无头运行的真实输出；拿到 DSH headless help | 样本存入 `test/fixtures/cli/`；能力矩阵和 session_regex 确定下来 |
| 1 最小闭环 | 任务书校验、run（ZCode + Kimi）、护栏、报告、merge、discard、Skill | 集成测试全部通过；在真实小仓库里由 Antigravity 端到端完成一次“派发 → 审核 → 合并” |
| 2 补齐 | retry + 续会话、重叠预检、合并锁、DSH、doctor、status | 对应测试通过；两个任务并行时，能正确拒绝重叠、依次合并 |

结构性决定（目录布局、任务书格式、档位配置结构）在第 1 期就按最终形态实现。
