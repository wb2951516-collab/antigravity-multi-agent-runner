---
id: fixture-missing-venv-backend
executor: glm-high
allowed_paths:
  - app/backend/workbench/capacity_service.py
  - app/backend/workbench/router.py
  - app/backend/tests/test_capacity_service.py
test: app/backend/.venv/Scripts/python.exe -m pytest app/backend/tests/test_capacity_service.py -q
timeout_sec: 1800
max_timeout_sec: 0
---
## 目标
脱敏回归样本（来源：2027-01-01 后端任务 `p15-capacity-plan-template-perm` / `p15-cost-denom-and-tier`）。
该任务书直接调用未跟踪的 `.venv/Scripts/python.exe`，在未配置 `worktree_links` 的隔离 worktree 中会因为解释器不存在而无法启动测试，应在派发前预检被 exit 2 拦下；配置 `worktree_links` 后应正常通过预检。
