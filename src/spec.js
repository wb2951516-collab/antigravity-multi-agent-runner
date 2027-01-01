import YAML from 'yaml';
import { AmrError, EXIT_VALIDATION } from './errors.js';
import { isOverbroadPattern, isUnsafePattern, normalizePath } from './glob.js';

const KNOWN_FIELDS = new Set([
  'id',
  'executor',
  'allowed_paths',
  'test',
  'preflight',
  'timeout_sec',
  'max_timeout_sec',
  'toolsearch_mode',
  'workflow_mode',
  'lean_headless',
  'keep_plugins',
]);
const VALID_TOOLSEARCH_MODES = new Set(['auto', 'native', 'local', 'off']);
const VALID_WORKFLOW_MODES = new Set(['disabled', 'onDemand', 'alwaysOn']);
const ID_REGEX = /^[a-z0-9._-]+$/;
const NESTED_PWSH_COMMAND_REGEX =
  /^\s*(?:["']?)(?:pwsh|powershell)(?:\.exe)?(?:["']?)\b[^\r\n]*?\s(?:-Command|-c|-EncodedCommand|-ec)\b/i;

function failValidation(field, reason, fix) {
  throw new AmrError(
    `任务书校验失败 [字段: ${field}]: ${reason}。请修改：${fix}`,
    EXIT_VALIDATION,
    { field }
  );
}

export function extractFrontmatter(markdown) {
  if (typeof markdown !== 'string') {
    failValidation('frontmatter', '任务书内容不是有效文本', '请提供 UTF-8 Markdown 文件');
  }
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) {
    failValidation(
      'frontmatter',
      '缺少合法的 YAML frontmatter（必须以 --- 开头并以 --- 结束）',
      '在文件顶部添加 YAML frontmatter 区块，包含 id、executor、allowed_paths'
    );
  }
  let data;
  try {
    data = YAML.parse(match[1]);
  } catch (err) {
    failValidation('frontmatter', `YAML 解析失败: ${err.message}`, '修复 YAML 语法错误');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    failValidation('frontmatter', 'YAML frontmatter 必须为键值对象', '使用 YAML mapping 格式定义字段');
  }
  return { data, body: match[2] };
}

export function parseAndValidateSpec(markdown, availableExecutors) {
  const { data, body } = extractFrontmatter(markdown);

  // 严格拒绝不认识的顶层字段
  for (const key of Object.keys(data)) {
    if (!KNOWN_FIELDS.has(key)) {
      failValidation(
        key,
        `不认识的字段 "${key}"（允许的字段：${[...KNOWN_FIELDS].join(', ')}）`,
        `删除 "${key}" 字段，或将非结构化说明写入正文`
      );
    }
  }

  // id
  if (typeof data.id !== 'string' || !ID_REGEX.test(data.id)) {
    failValidation(
      'id',
      `任务 id 必填且必须匹配 ^[a-z0-9._-]+$（当前值: ${JSON.stringify(data.id)}）`,
      '使用小写字母、数字、点、下划线或连字符，例如 id: login-api'
    );
  }

  // executor
  if (typeof data.executor !== 'string' || !data.executor.trim()) {
    failValidation('executor', 'executor 必填且必须为非空字符串', '指定一个已定义的执行端档位名');
  }
  const executor = data.executor.trim();
  if (availableExecutors && !availableExecutors.has(executor)) {
    const list = [...availableExecutors].sort().join(', ') || '(无已定义档位)';
    failValidation(
      'executor',
      `未定义的执行端档位 "${executor}"（可用档位：${list}）`,
      '改为 executors.yaml 或 .amr.yaml 中已定义的档位名'
    );
  }

  // allowed_paths
  if (!Array.isArray(data.allowed_paths) || data.allowed_paths.length === 0) {
    failValidation(
      'allowed_paths',
      'allowed_paths 必填且必须为非空路径数组',
      '列出允许修改的相对路径或 glob，例如 ["src/auth/**", "tests/auth/**"]'
    );
  }
  const normalizedPaths = [];
  for (const raw of data.allowed_paths) {
    if (typeof raw !== 'string' || !raw.trim()) {
      failValidation('allowed_paths', 'allowed_paths 中存在空项或非字符串项', '每项都必须是非空字符串路径');
    }
    if (isUnsafePattern(raw)) {
      failValidation(
        'allowed_paths',
        `路径 "${raw}" 非法（禁止绝对路径或 ".." 上级目录穿越）`,
        '改为仓库内相对路径，例如 src/auth/**'
      );
    }
    if (isOverbroadPattern(raw)) {
      failValidation(
        'allowed_paths',
        `路径 "${raw}" 过于宽泛（不允许 "**"、"*"、"/" 等全通配）`,
        '收窄到具体目录或文件范围，例如 src/auth/**'
      );
    }
    normalizedPaths.push(normalizePath(raw));
  }

  // test（可选：非空字符串 或 { none: "<非空理由>" }）
  let testSpec = { command: null, exemptReason: null };
  if (data.test !== undefined && data.test !== null) {
    if (typeof data.test === 'string') {
      const trimmedTest = data.test.trim();
      if (!trimmedTest) {
        failValidation(
          'test',
          'test 不能为空白字符串',
          '填写可执行测试命令，或使用 test: { none: "<豁免理由>" }'
        );
      }
      if (NESTED_PWSH_COMMAND_REGEX.test(trimmedTest)) {
        failValidation(
          'test',
          '禁止在 test 中嵌套调用 pwsh/powershell -Command（外层 pwsh 会提前展开 $var 导致语法或变量丢失错误）',
          'amr 已在 pwsh 中执行 test，请直接写测试命令（去掉外层 pwsh -Command），或改用 YAML "|" 多行脚本块（调用脚本文件请用 pwsh -NoProfile -File <script.ps1>）'
        );
      }
      testSpec = { command: trimmedTest, exemptReason: null };
    } else if (typeof data.test === 'object' && !Array.isArray(data.test)) {
      const keys = Object.keys(data.test);
      if (keys.length !== 1 || keys[0] !== 'none') {
        failValidation(
          'test',
          `test 对象格式只允许唯一键 "none"（当前键：${keys.join(', ') || '(空)'}）`,
          '改写为 test: { none: "<说明为何无需测试>" } 或直接写测试命令字符串'
        );
      }
      if (typeof data.test.none !== 'string' || !data.test.none.trim()) {
        failValidation(
          'test',
          'test.none 豁免理由必须为非空字符串',
          '在 test.none 中写明豁免测试的具体原因'
        );
      }
      testSpec = { command: null, exemptReason: data.test.none.trim() };
    } else {
      failValidation(
        'test',
        'test 必须是命令字符串或 { none: "<理由>" } 对象',
        '例如 test: "npm test -- auth" 或 test: { none: "纯文档变更" }'
      );
    }
  }

  // preflight（可选：boolean，默认 true；派发前在干净 worktree 预检 test 命令）
  let preflight = true;
  if (data.preflight !== undefined && data.preflight !== null) {
    if (typeof data.preflight !== 'boolean') {
      failValidation(
        'preflight',
        `preflight 必须是布尔值 true 或 false（当前值: ${JSON.stringify(data.preflight)}）`,
        '设置为 true 或 false，或省略以默认开启派发前预检'
      );
    }
    preflight = data.preflight;
  }

  // timeout_sec（可选，默认 1800；存在活跃监测时作为软观察阈值）
  let timeoutSec = 1800;
  if (data.timeout_sec !== undefined && data.timeout_sec !== null) {
    if (typeof data.timeout_sec !== 'number' || !Number.isInteger(data.timeout_sec) || data.timeout_sec <= 0) {
      failValidation(
        'timeout_sec',
        `timeout_sec 必须是正整数（当前值: ${JSON.stringify(data.timeout_sec)}）`,
        '设置为正整数秒数（如 600 或 1800）或省略以使用默认值 1800'
      );
    }
    timeoutSec = data.timeout_sec;
  }

  // max_timeout_sec（可选：0 表示不设硬上限，完全等模型自己跑完；正整数必须 >= timeout_sec；省略则由配置/默认决定）
  let maxTimeoutSec = null;
  if (data.max_timeout_sec !== undefined && data.max_timeout_sec !== null) {
    if (typeof data.max_timeout_sec !== 'number' || !Number.isInteger(data.max_timeout_sec) || data.max_timeout_sec < 0) {
      failValidation(
        'max_timeout_sec',
        `max_timeout_sec 必须是非负整数（0 表示不设硬上限，当前值: ${JSON.stringify(data.max_timeout_sec)}）`,
        '设置为 0（不设硬上限）或 >= timeout_sec 的正整数秒数'
      );
    }
    if (data.max_timeout_sec > 0 && data.max_timeout_sec < timeoutSec) {
      failValidation(
        'max_timeout_sec',
        `max_timeout_sec (${data.max_timeout_sec}) 不能小于 timeout_sec (${timeoutSec})`,
        '设为 0（不设硬上限）或大于等于 timeout_sec 的整数'
      );
    }
    maxTimeoutSec = data.max_timeout_sec;
  }

  // toolsearch_mode（可选：auto | native | local | off）
  let toolsearchMode = null;
  if (data.toolsearch_mode !== undefined && data.toolsearch_mode !== null) {
    if (typeof data.toolsearch_mode !== 'string' || !VALID_TOOLSEARCH_MODES.has(data.toolsearch_mode.trim())) {
      failValidation(
        'toolsearch_mode',
        `toolsearch_mode 非法（当前值: ${JSON.stringify(data.toolsearch_mode)}，允许值: auto, native, local, off）`,
        '改为 auto、native、local 或 off，或省略'
      );
    }
    toolsearchMode = data.toolsearch_mode.trim();
  }

  // workflow_mode（可选：disabled | onDemand | alwaysOn；默认不开）
  let workflowMode = null;
  if (data.workflow_mode !== undefined && data.workflow_mode !== null) {
    if (typeof data.workflow_mode !== 'string' || !VALID_WORKFLOW_MODES.has(data.workflow_mode.trim())) {
      failValidation(
        'workflow_mode',
        `workflow_mode 非法（当前值: ${JSON.stringify(data.workflow_mode)}，允许值: disabled, onDemand, alwaysOn）`,
        '改为 disabled、onDemand 或 alwaysOn，或省略'
      );
    }
    workflowMode = data.workflow_mode.trim();
  }

  // lean_headless（可选：boolean，是否对本次无头任务启用独立精简插件/MCP 配置）
  let leanHeadless = null;
  if (data.lean_headless !== undefined && data.lean_headless !== null) {
    if (typeof data.lean_headless !== 'boolean') {
      failValidation(
        'lean_headless',
        `lean_headless 必须是布尔值 true 或 false（当前值: ${JSON.stringify(data.lean_headless)}）`,
        '设置为 true 或 false，或省略'
      );
    }
    leanHeadless = data.lean_headless;
  }

  // keep_plugins（可选：字符串数组，在 lean_headless 启用时按需保留的插件 ID 或短名白名单）
  let keepPlugins = null;
  if (data.keep_plugins !== undefined && data.keep_plugins !== null) {
    if (!Array.isArray(data.keep_plugins)) {
      failValidation(
        'keep_plugins',
        `keep_plugins 必须是字符串数组（当前值: ${JSON.stringify(data.keep_plugins)}）`,
        '使用 YAML 数组，例如 ["context7@claude-plugins-official"]'
      );
    }
    const cleaned = [];
    for (const item of data.keep_plugins) {
      if (typeof item !== 'string' || !item.trim()) {
        failValidation('keep_plugins', 'keep_plugins 中存在空项或非字符串项', '每项都必须是非空插件名或插件 ID');
      }
      cleaned.push(item.trim());
    }
    keepPlugins = cleaned;
  }

  // 正文不能为空
  if (!body || !body.trim()) {
    failValidation('body', '任务书正文不能为空', '在 frontmatter 下方补充目标、约束与验收标准');
  }

  return {
    id: data.id,
    executor,
    allowed_paths: normalizedPaths,
    test: testSpec,
    preflight,
    timeout_sec: timeoutSec,
    max_timeout_sec: maxTimeoutSec,
    toolsearch_mode: toolsearchMode,
    workflow_mode: workflowMode,
    lean_headless: leanHeadless,
    keep_plugins: keepPlugins,
    body: body.trim(),
    raw: markdown,
  };
}
