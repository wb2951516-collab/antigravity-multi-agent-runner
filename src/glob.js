export function normalizePath(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (s.startsWith('./')) {
    s = s.slice(2);
  }
  return s;
}

export function isUnsafePattern(raw) {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return true;
  const norm = normalizePath(trimmed);
  const segs = norm.split('/');
  return segs.includes('..');
}

export function isOverbroadPattern(raw) {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed === '/' || trimmed === '\\' || trimmed === './' || trimmed === '.') return true;
  const norm = normalizePath(trimmed).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!norm) return true;
  const segs = norm.split('/');
  return segs.every((seg) => seg === '*' || seg === '**');
}

function splitPatternSegments(pattern) {
  let norm = normalizePath(pattern);
  if (norm.endsWith('/')) {
    norm = `${norm}**`;
  }
  const rawSegs = norm.split('/').filter((s) => s.length > 0);
  // 合并连续的 **
  const segs = [];
  for (const seg of rawSegs) {
    if (seg === '**' && segs[segs.length - 1] === '**') continue;
    segs.push(seg);
  }
  return segs;
}

function segmentToRegex(seg) {
  let re = '^';
  for (const ch of seg) {
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re);
}

function matchSegments(patSegs, pathSegs) {
  const memo = new Map();
  const dp = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i === patSegs.length && j === pathSegs.length) {
      res = true;
    } else if (i === patSegs.length) {
      res = false;
    } else if (patSegs[i] === '**') {
      // ** 匹配 0 段，或消耗 1 段
      res = dp(i + 1, j) || (j < pathSegs.length && dp(i, j + 1));
    } else if (j === pathSegs.length) {
      res = false;
    } else {
      res = segmentToRegex(patSegs[i]).test(pathSegs[j]) && dp(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

export function matchGlob(pattern, filePath) {
  const patSegs = splitPatternSegments(pattern);
  const normFile = normalizePath(filePath).replace(/^\/+/, '');
  const pathSegs = normFile.split('/').filter((s) => s.length > 0);
  if (patSegs.length === 0 || pathSegs.length === 0) return false;
  return matchSegments(patSegs, pathSegs);
}

export function isIgnoredAmrPath(filePath) {
  const norm = normalizePath(filePath).replace(/^\/+/, '');
  return norm === '.amr' || norm.startsWith('.amr/');
}

export function checkScope(changedFiles, allowedPaths, extraIgnored = []) {
  const inScope = [];
  const outOfScope = [];
  const ignored = [];

  for (const raw of changedFiles) {
    const norm = normalizePath(raw);
    if (!norm) continue;
    if (isIgnoredAmrPath(norm) || extraIgnored.some((pat) => matchGlob(pat, norm))) {
      ignored.push(norm);
      continue;
    }
    const ok = allowedPaths.some((pat) => matchGlob(pat, norm));
    if (ok) inScope.push(norm);
    else outOfScope.push(norm);
  }

  return {
    pass: outOfScope.length === 0,
    inScope,
    outOfScope,
    ignored,
  };
}

// 精确判断两个单段通配符（含 * 与 ?）的匹配集合是否存在交集（字符级 NFA 乘积 DP）
function singleSegmentOverlap(a, b) {
  const memo = new Map();
  const dp = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i === a.length && j === b.length) {
      res = true;
    } else if (i < a.length && a[i] === '*') {
      // a[i]='*' 匹配空串，或匹配 b[j] 并继续
      res = dp(i + 1, j) || (j < b.length && dp(i, j + 1));
    } else if (j < b.length && b[j] === '*') {
      res = dp(i, j + 1) || (i < a.length && dp(i + 1, j));
    } else if (i < a.length && j < b.length) {
      const ca = a[i];
      const cb = b[j];
      if (ca === '?' || cb === '?' || ca === cb) {
        res = dp(i + 1, j + 1);
      }
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

export function patternsOverlap(patA, patB) {
  const segsA = splitPatternSegments(patA);
  const segsB = splitPatternSegments(patB);
  if (segsA.length === 0 || segsB.length === 0) return false;

  const memo = new Map();
  const dp = (i, j) => {
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i === segsA.length && j === segsB.length) {
      res = true;
    } else if (i < segsA.length && segsA[i] === '**') {
      // ** 匹配 0 段，或消耗 segsB[j]（可多段）
      res = dp(i + 1, j) || (j < segsB.length && dp(i, j + 1));
    } else if (j < segsB.length && segsB[j] === '**') {
      res = dp(i, j + 1) || (i < segsA.length && dp(i + 1, j));
    } else if (i < segsA.length && j < segsB.length) {
      res = singleSegmentOverlap(segsA[i], segsB[j]) && dp(i + 1, j + 1);
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

export function allowedPathsOverlap(pathsA, pathsB) {
  const pairs = [];
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (patternsOverlap(a, b)) {
        pairs.push([a, b]);
      }
    }
  }
  return {
    overlap: pairs.length > 0,
    pairs,
  };
}
