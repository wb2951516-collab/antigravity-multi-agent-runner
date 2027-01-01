---
id: fixture-nested-pwsh-frontend-1
executor: glm-high
allowed_paths:
  - app/frontend/src/api/forecast.ts
  - app/frontend/src/views/forecast/capacityPlanUtils.ts
  - app/frontend/src/views/forecast/__tests__/capacityPlanUtils.spec.ts
test: pwsh -NoProfile -Command "$fe='app/frontend'; $feAbs=(Resolve-Path $fe).Path; $nm=Join-Path $feAbs 'node_modules'; $mainNm='D:\workspace\demo-repo\app\frontend\node_modules'; $created=$false; if (-not (Test-Path $nm)) { cmd /c mklink /J $nm $mainNm | Out-Null; $created=$true }; try { Push-Location $feAbs; npm run test; $rc1=$LASTEXITCODE; npm run build; $rc2=$LASTEXITCODE; Pop-Location; if ($rc1 -ne 0 -or $rc2 -ne 0) { exit 1 } } finally { if ($created -and (Test-Path $nm)) { cmd /c rmdir $nm | Out-Null } }"
timeout_sec: 1800
max_timeout_sec: 0
---
## 目标
脱敏回归样本（来源：2027-01-01 前端任务 `p15-frontend-forecast-capacity`）。
该任务书在 `test` 中嵌套调用了 `pwsh -NoProfile -Command "$fe=..."`，导致外层 `pwsh -Command` 提前将 `$fe` 展开为空串并触发 `ParserError`。
