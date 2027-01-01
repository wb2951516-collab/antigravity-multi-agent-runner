---
id: fixture-nested-pwsh-frontend-2
executor: glm-high
allowed_paths:
  - app/frontend/src/api/cost.ts
  - app/frontend/src/views/cost/shadowUtils.ts
  - app/frontend/src/views/cost/__tests__/shadowUtils.spec.ts
  - app/deploy/.env.example
test: pwsh -NoProfile -Command "$fe='app/frontend'; $feAbs=(Resolve-Path $fe).Path; $nm=Join-Path $feAbs 'node_modules'; $mainNm='D:\workspace\demo-repo\app\frontend\node_modules'; $created=$false; if (-not (Test-Path $nm)) { cmd /c mklink /J $nm $mainNm | Out-Null; $created=$true }; try { Push-Location $feAbs; npm run test; $rc1=$LASTEXITCODE; npm run build; $rc2=$LASTEXITCODE; Pop-Location; & 'D:/workspace/demo-repo/app/backend/.venv/Scripts/pytest.exe' app/backend/tests/test_deploy_lf.py -q; $rc3=$LASTEXITCODE; if ($rc1 -ne 0 -or $rc2 -ne 0 -or $rc3 -ne 0) { exit 1 } } finally { if ($created -and (Test-Path $nm)) { cmd /c rmdir $nm | Out-Null } }"
timeout_sec: 1800
max_timeout_sec: 0
---
## 目标
脱敏回归样本（来源：2027-01-01 前端+部署任务 `p15-frontend-cost-shadow-and-env`）。
该任务书在 `test` 中嵌套调用了 `pwsh -NoProfile -Command "$fe=..."`，导致外层引号展开吞变量。
