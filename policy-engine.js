// 六步思考 · 策略引擎：工作区安全单调覆写、安全关键词、ReDoS 安全正则、保护路径与运行时摘要（v1.5.0）
// 零外部 npm 依赖，仅使用 Node 内置模块与同包 settings-store.js。
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_SAFETY_KEYWORDS,
  ROLE_IDS,
  SIX_STEP_ROLES,
  formatRoleModelPromptSummary,
  normalizeSettings,
} from './settings-store.js';

export const WORKSPACE_CONFIG_FILENAME = '.six-step.json';
export const MAX_WORKSPACE_CONFIG_BYTES = 64 * 1024;
export const MAX_WORKSPACE_CACHE_ENTRIES = 32;
export const INJECTION_MARKER = '<!-- six-step-injected-directives -->';

const RACY_STAT_MS = 100;
const MAX_REGEX_CACHE_ENTRIES = 200;
const MAX_SCAN_TEXT_LEN = 16384;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_WORKSPACE_KEYS = new Set([
  'allowWorkspaceOverride',
  'profiles',
  'activeProfileId',
  'version',
  'updatedAt',
]);

const DELETE_GUARD_RANK = Object.freeze({ off: 0, ask: 1, deny: 2 });
const AUDIT_GATE_RANK = Object.freeze({ warn: 0, strict: 1 });
const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'pwsh_persistent', 'bash_persistent']);
const FS_MUTATING_TOOLS = new Set([
  'write',
  'write_file',
  'create_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_edit',
  'multi_replace_file_content',
  'apply_patch',
  'delete_file',
  'remove_file',
  'unlink',
  'move_file',
  'rename_file',
  'fs_write',
  'fs_edit',
  'fs_delete',
  'fs_move',
  'fs_rename',
]);
const FS_DELETE_OR_MOVE_TOOLS = new Set([
  'delete_file',
  'remove_file',
  'unlink',
  'move_file',
  'rename_file',
  'fs_delete',
  'fs_move',
  'fs_rename',
]);
const FS_READONLY_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'ls',
  'glob',
  'grep',
  'grep_search',
  'search',
  'find_by_name',
  'stat',
]);

const ROLE_BY_ID = new Map(SIX_STEP_ROLES.map((r) => [r.id, r]));
const MULTILINE_STRIP_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const ALLOWED_FLAGS_SET = new Set(['i', 'm', 'u']);
const REGEX_CACHE = new Map();

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isAbsoluteAnyPlatform(p) {
  if (typeof p !== 'string') return false;
  const s = p.trim();
  if (!s || s.includes('\u0000')) return false;
  return /^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\]/.test(s) || s.startsWith('/');
}

function cleanWorkspacePath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\u0000')) return null;
  if (!isAbsoluteAnyPlatform(trimmed)) return null;
  return trimmed;
}

function normalizeWorkspaceCacheKey(dir) {
  return String(dir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function extractWorkingDirFromService(ctx, agent) {
  try {
    const wd =
      (typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined)
      ?? ctx?.workingDirectory;
    if (!wd || typeof wd.get !== 'function') return null;
    if (agent?.session) {
      const fromSess = cleanWorkspacePath(wd.get(agent.session));
      if (fromSess) return fromSess;
    }
    if (agent) {
      const fromAgent = cleanWorkspacePath(wd.get(agent));
      if (fromAgent) return fromAgent;
    }
  } catch {}
  return null;
}

function extractCwdFromAgent(agent) {
  try {
    const fromHeader = cleanWorkspacePath(agent?.session?.header?.cwd);
    if (fromHeader) return fromHeader;
  } catch {}
  try {
    const fromDirect = cleanWorkspacePath(agent?.cwd);
    if (fromDirect) return fromDirect;
  } catch {}
  return null;
}

/**
 * 解析当前会话的工作区目录（绝对路径）；绝不回退 process.cwd()。
 * 优先级：workingDirectory.get(agent.session) → agent.session.header.cwd → 经 subagents.rootOf(agent) 追溯根会话再查。
 */
export function resolveWorkspaceDir(ctx, agent) {
  if (!agent || typeof agent !== 'object') return null;

  const directSvc = extractWorkingDirFromService(ctx, agent);
  if (directSvc) return directSvc;

  const directHeader = extractCwdFromAgent(agent);
  if (directHeader) return directHeader;

  try {
    const subagents =
      (typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined)
      ?? ctx?.subagents;
    if (subagents && typeof subagents.rootOf === 'function') {
      const root = subagents.rootOf(agent);
      if (root && root !== agent) {
        const rootSvc = extractWorkingDirFromService(ctx, root);
        if (rootSvc) return rootSvc;
        const rootHeader = extractCwdFromAgent(root);
        if (rootHeader) return rootHeader;
      }
    }
  } catch {}

  return null;
}

function cloneShallowOverlay(src) {
  if (!isPlainObject(src)) return null;
  const out = {};
  for (const key of Object.keys(src)) {
    if (UNSAFE_KEYS.has(key)) continue;
    out[key] = src[key];
  }
  return out;
}

/**
 * 项目级 `.six-step.json` 缓存加载器（上限 64 KiB、仅普通文件、最多缓存 32 个目录、含 100ms racy-stat 保护）。
 */
export class WorkspaceConfigLoader {
  constructor() {
    this._cache = new Map();
  }

  invalidate(workspaceDir) {
    if (workspaceDir) {
      this._cache.delete(normalizeWorkspaceCacheKey(workspaceDir));
    } else {
      this._cache.clear();
    }
  }

  _setCache(cacheKey, record) {
    if (this._cache.has(cacheKey)) {
      this._cache.delete(cacheKey);
    } else if (this._cache.size >= MAX_WORKSPACE_CACHE_ENTRIES) {
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) this._cache.delete(oldestKey);
    }
    this._cache.set(cacheKey, record);
  }

  load(workspaceDir) {
    const dir = cleanWorkspacePath(workspaceDir);
    if (!dir) {
      return {
        workspaceDir: null,
        configPath: null,
        exists: false,
        loaded: false,
        overlay: null,
        error: null,
      };
    }

    const configPath = join(dir, WORKSPACE_CONFIG_FILENAME);
    const cacheKey = normalizeWorkspaceCacheKey(dir);
    const cached = this._cache.get(cacheKey);

    let st;
    try {
      st = lstatSync(configPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const result = {
          workspaceDir: dir,
          configPath,
          exists: false,
          loaded: false,
          overlay: null,
          error: null,
        };
        this._setCache(cacheKey, {
          mtimeMs: -1,
          size: -1,
          lastReadAt: Date.now(),
          result,
        });
        return { ...result };
      }
      return {
        workspaceDir: dir,
        configPath,
        exists: false,
        loaded: false,
        overlay: null,
        error: `读取工作区配置状态失败: ${error?.message || String(error)}`,
      };
    }

    if (!st.isFile()) {
      return {
        workspaceDir: dir,
        configPath,
        exists: true,
        loaded: false,
        overlay: null,
        error: '工作区 .six-step.json 必须是普通文件（拒绝目录或符号链接）',
      };
    }

    if (st.size > MAX_WORKSPACE_CONFIG_BYTES) {
      return {
        workspaceDir: dir,
        configPath,
        exists: true,
        loaded: false,
        overlay: null,
        error: `工作区 .six-step.json 超过 64 KiB 上限（当前 ${st.size} 字节）`,
      };
    }

    const now = Date.now();
    if (cached) {
      const racy =
        Math.abs(now - st.mtimeMs) <= RACY_STAT_MS ||
        Math.abs(cached.lastReadAt - st.mtimeMs) <= RACY_STAT_MS;
      if (!racy && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return {
          ...cached.result,
          overlay: cached.result.overlay ? cloneShallowOverlay(cached.result.overlay) : null,
        };
      }
    }

    try {
      const rawText = readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        const result = {
          workspaceDir: dir,
          configPath,
          exists: true,
          loaded: false,
          overlay: null,
          error: '工作区 .six-step.json 顶层必须是 JSON 对象',
        };
        this._setCache(cacheKey, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          lastReadAt: Date.now(),
          result,
        });
        return { ...result };
      }

      const overlay = cloneShallowOverlay(parsed);
      const result = {
        workspaceDir: dir,
        configPath,
        exists: true,
        loaded: true,
        overlay,
        error: null,
      };
      this._setCache(cacheKey, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        lastReadAt: Date.now(),
        result,
      });
      return {
        ...result,
        overlay: cloneShallowOverlay(overlay),
      };
    } catch (error) {
      const result = {
        workspaceDir: dir,
        configPath,
        exists: true,
        loaded: false,
        overlay: null,
        error: `解析工作区 .six-step.json 失败: ${error?.message || String(error)}`,
      };
      this._setCache(cacheKey, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        lastReadAt: Date.now(),
        result,
      });
      return { ...result };
    }
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 计算当前生效的安全关键词（默认 18 词 - 全局忽略词 + 自定义追加词，大小写不敏感去重）。
 */
export function getEffectiveSafetyKeywords(settings) {
  const norm = normalizeSettings(settings);
  const ignoredLower = new Set(norm.ignoredSafetyKeywords.map((k) => k.toLowerCase()));
  const out = [];
  const seen = new Set();

  for (const kw of DEFAULT_SAFETY_KEYWORDS) {
    const lower = kw.toLowerCase();
    if (ignoredLower.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    out.push(kw);
  }
  for (const kw of norm.extraSafetyKeywords) {
    const lower = kw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(kw);
  }
  return out;
}

/**
 * 检测文本命中的生效安全关键词。
 * - 纯 ASCII 单词采用 (?<![a-z0-9])kw(?![a-z0-9]) 边界匹配，防 monkey 误中 key；
 * - 中文/非 ASCII 或含空白/标点词采用不区分大小写子串匹配。
 */
export function findMatchedSafetyKeywords(text, settings) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const sample = text.length > MAX_SCAN_TEXT_LEN ? text.slice(0, MAX_SCAN_TEXT_LEN) : text;
  const lowerSample = sample.toLowerCase();
  const keywords = getEffectiveSafetyKeywords(settings);
  const matched = [];

  for (const kw of keywords) {
    if (/^[a-z0-9_.-]+$/i.test(kw)) {
      const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(kw)}(?![a-z0-9])`, 'i');
      if (re.test(sample)) {
        matched.push(kw);
      }
    } else {
      if (lowerSample.includes(kw.toLowerCase())) {
        matched.push(kw);
      }
    }
  }
  return matched;
}

// =============================================================================
// ReDoS 静态检测：嵌套量词、反向引用、首字符集交集交替分支、组内可选量词+外层重复
// =============================================================================
function readQuantifierAt(pattern, pos) {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos];
  if (ch === '+' || ch === '*') {
    const end = pattern[pos + 1] === '?' ? pos + 2 : pos + 1;
    return { kind: 'repeat', unbounded: true, max: Infinity, end };
  }
  if (ch === '?') {
    const end = pattern[pos + 1] === '?' ? pos + 2 : pos + 1;
    return { kind: 'optional', unbounded: false, max: 1, end };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(pos));
    if (m) {
      const min = Number.parseInt(m[1], 10);
      const hasComma = m[0].includes(',');
      const max = !hasComma
        ? min
        : (m[2] === '' ? Infinity : Number.parseInt(m[2], 10));
      const repeating = max > 1;
      const optional = min === 0 && max === 1;
      return {
        kind: repeating ? 'repeat' : (optional ? 'optional' : 'fixed'),
        unbounded: max === Infinity,
        max,
        end: pos + m[0].length,
      };
    }
  }
  return null;
}

function makeCharSet() {
  return { ascii: new Set(), nonAscii: false, unknown: false };
}

function addCharCode(cs, code, ignoreCase) {
  if (code >= 0 && code < 128) {
    cs.ascii.add(code);
    if (ignoreCase) {
      if (code >= 65 && code <= 90) cs.ascii.add(code + 32);
      else if (code >= 97 && code <= 122) cs.ascii.add(code - 32);
    }
  } else {
    cs.nonAscii = true;
  }
}

function addCharRange(cs, startCode, endCode, ignoreCase) {
  const lo = Math.min(startCode, endCode);
  const hi = Math.max(startCode, endCode);
  const asciiHi = Math.min(hi, 127);
  for (let c = Math.max(0, lo); c <= asciiHi; c++) {
    addCharCode(cs, c, ignoreCase);
  }
  if (hi >= 128) cs.nonAscii = true;
}

function addShorthandClass(cs, escChar, ignoreCase) {
  switch (escChar) {
    case 'd':
      addCharRange(cs, 48, 57, false);
      return;
    case 'w':
      addCharRange(cs, 48, 57, false);
      addCharRange(cs, 65, 90, false);
      addCharRange(cs, 97, 122, false);
      cs.ascii.add(95);
      return;
    case 's':
      for (const c of [9, 10, 11, 12, 13, 32]) cs.ascii.add(c);
      return;
    case 'D':
    case 'W':
    case 'S': {
      const inner = makeCharSet();
      addShorthandClass(inner, escChar.toLowerCase(), false);
      for (let c = 0; c < 128; c++) {
        if (!inner.ascii.has(c)) cs.ascii.add(c);
      }
      cs.nonAscii = true;
      return;
    }
    case 't':
      addCharCode(cs, 9, false);
      return;
    case 'n':
      addCharCode(cs, 10, false);
      return;
    case 'r':
      addCharCode(cs, 13, false);
      return;
    case 'f':
      addCharCode(cs, 12, false);
      return;
    case 'v':
      addCharCode(cs, 11, false);
      return;
    case 'p':
    case 'P':
      cs.unknown = true;
      cs.nonAscii = true;
      return;
    default:
      addCharCode(cs, escChar.charCodeAt(0), ignoreCase);
      return;
  }
}

function parseCharClassSet(classInner, ignoreCase) {
  const cs = makeCharSet();
  let negated = false;
  let i = 0;
  if (classInner[0] === '^') {
    negated = true;
    i = 1;
  }
  const target = negated ? makeCharSet() : cs;

  const readAtom = (pos) => {
    if (pos >= classInner.length) return null;
    if (classInner[pos] === '\\' && pos + 1 < classInner.length) {
      const next = classInner[pos + 1];
      if ('dDwWsSpP'.includes(next)) {
        return { kind: 'shorthand', ch: next, end: pos + 2 };
      }
      const mapped =
        next === 't' ? 9 : next === 'n' ? 10 : next === 'r' ? 13 : next === 'f' ? 12 : next === 'v' ? 11 : next.charCodeAt(0);
      return { kind: 'char', code: mapped, end: pos + 2 };
    }
    return { kind: 'char', code: classInner.charCodeAt(pos), end: pos + 1 };
  };

  while (i < classInner.length) {
    const atom = readAtom(i);
    if (!atom) break;
    if (
      atom.kind === 'char' &&
      classInner[atom.end] === '-' &&
      atom.end + 1 < classInner.length
    ) {
      const right = readAtom(atom.end + 1);
      if (right && right.kind === 'char') {
        addCharRange(target, atom.code, right.code, ignoreCase);
        i = right.end;
        continue;
      }
    }
    if (atom.kind === 'shorthand') {
      addShorthandClass(target, atom.ch, ignoreCase);
    } else {
      addCharCode(target, atom.code, ignoreCase);
    }
    i = atom.end;
  }

  if (negated) {
    for (let c = 0; c < 128; c++) {
      if (!target.ascii.has(c)) cs.ascii.add(c);
    }
    cs.nonAscii = true;
    if (target.unknown) cs.unknown = true;
  }
  return cs;
}

function mergeCharSets(dst, src) {
  for (const c of src.ascii) dst.ascii.add(c);
  if (src.nonAscii) dst.nonAscii = true;
  if (src.unknown) dst.unknown = true;
}

function charSetsIntersect(a, b) {
  if (a.unknown || b.unknown) return true;
  if (a.nonAscii && b.nonAscii) return true;
  const [smaller, larger] = a.ascii.size <= b.ascii.size ? [a.ascii, b.ascii] : [b.ascii, a.ascii];
  for (const c of smaller) {
    if (larger.has(c)) return true;
  }
  return false;
}

function splitTopLevelAlternations(expr) {
  const branches = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === '|' && depth === 0) {
      branches.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(expr.slice(start));
  return branches;
}

function computeFirstCharSet(branch, ignoreCase, depth = 0) {
  const cs = makeCharSet();
  if (depth > 8) {
    cs.unknown = true;
    return cs;
  }

  let i = 0;
  while (i < branch.length) {
    const ch = branch[i];
    // 跳过零宽锚点
    if (ch === '^' || ch === '$') {
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < branch.length) {
      const next = branch[i + 1];
      if (next === 'b' || next === 'B') {
        i += 2;
        continue;
      }
      addShorthandClass(cs, next, ignoreCase);
      const q = readQuantifierAt(branch, i + 2);
      if (q && (q.kind === 'optional' || (q.kind === 'repeat' && branch[i + 2] === '*'))) {
        i = q.end;
        continue;
      }
      return cs;
    }
    if (ch === '.') {
      for (let c = 0; c < 128; c++) {
        if (c !== 10 && c !== 13) cs.ascii.add(c);
      }
      cs.nonAscii = true;
      return cs;
    }
    if (ch === '[') {
      let end = i + 1;
      if (branch[end] === '^') end++;
      if (branch[end] === ']') end++;
      while (end < branch.length) {
        if (branch[end] === '\\') {
          end += 2;
          continue;
        }
        if (branch[end] === ']') break;
        end++;
      }
      const parsed = parseCharClassSet(branch.slice(i + 1, end), ignoreCase);
      mergeCharSets(cs, parsed);
      const q = readQuantifierAt(branch, end + 1);
      if (q && (q.kind === 'optional' || (q.kind === 'repeat' && branch[end + 1] === '*'))) {
        i = q.end;
        continue;
      }
      return cs;
    }
    if (ch === '(') {
      // 找到匹配的右括号
      let d = 1;
      let inCls = false;
      let end = i + 1;
      while (end < branch.length && d > 0) {
        if (branch[end] === '\\') {
          end += 2;
          continue;
        }
        if (inCls) {
          if (branch[end] === ']') inCls = false;
        } else if (branch[end] === '[') {
          inCls = true;
        } else if (branch[end] === '(') {
          d++;
        } else if (branch[end] === ')') {
          d--;
        }
        end++;
      }
      const closeIdx = end - 1;
      let contentStart = i + 1;
      let isLookaround = false;
      if (branch[contentStart] === '?') {
        if (branch[contentStart + 1] === ':') {
          contentStart += 2;
        } else if (branch[contentStart + 1] === '=' || branch[contentStart + 1] === '!') {
          isLookaround = true;
        } else if (
          branch[contentStart + 1] === '<' &&
          (branch[contentStart + 2] === '=' || branch[contentStart + 2] === '!')
        ) {
          isLookaround = true;
        } else if (branch[contentStart + 1] === '<') {
          const gt = branch.indexOf('>', contentStart + 2);
          if (gt > contentStart + 2 && gt < closeIdx) contentStart = gt + 1;
        }
      }
      if (isLookaround) {
        i = closeIdx + 1;
        continue;
      }
      const innerExpr = branch.slice(contentStart, closeIdx);
      const subBranches = splitTopLevelAlternations(innerExpr);
      for (const sb of subBranches) {
        mergeCharSets(cs, computeFirstCharSet(sb, ignoreCase, depth + 1));
      }
      const q = readQuantifierAt(branch, closeIdx + 1);
      if (q && (q.kind === 'optional' || (q.kind === 'repeat' && branch[closeIdx + 1] === '*'))) {
        i = q.end;
        continue;
      }
      return cs;
    }

    // 普通字面字符
    addCharCode(cs, ch.charCodeAt(0), ignoreCase);
    const q = readQuantifierAt(branch, i + 1);
    if (q && (q.kind === 'optional' || (q.kind === 'repeat' && branch[i + 1] === '*'))) {
      i = q.end;
      continue;
    }
    return cs;
  }

  // 分支可以匹配空串
  cs.unknown = true;
  return cs;
}

function hasOverlappingAlternation(groupInner, ignoreCase) {
  if (!groupInner.includes('|')) return false;
  const branches = splitTopLevelAlternations(groupInner);
  if (branches.length < 2) return false;

  const firstSets = [];
  for (const b of branches) {
    if (b === '') return true;
    firstSets.push(computeFirstCharSet(b, ignoreCase, 0));
  }

  for (let i = 0; i < firstSets.length; i++) {
    for (let j = i + 1; j < firstSets.length; j++) {
      if (charSetsIntersect(firstSets[i], firstSets[j])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 静态检测正则表达式中的 ReDoS 高危构造：
 *   1. 数字/命名反向引用；
 *   2. 嵌套量词（如 (a+)+ / (.*)* / ([a-z]+){2,}）；
 *   3. 带外层重复量词且首字符集相交的交替分支（如 (a|aa)+ / (?:[a-z]|a)+ / (?:[a-z]|[a-f])+）；
 *   4. 带外层重复量词且组内包含可选量词的构造（如 (?:a?a)+ / (?:[a-z]?[a-z])+ / (?:a?b?)+）。
 */
function detectReDoSRisk(pattern, flags = 'i') {
  const ignoreCase = String(flags || '').includes('i');

  // 1. 禁止数字或命名反向引用
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1] || '';
      if (!inClass) {
        if (/[1-9]/.test(next)) {
          return '禁止使用数字反向引用（存在 ReDoS 回溯风险）';
        }
        if (next === 'k' && pattern[i + 2] === '<') {
          return '禁止使用命名反向引用（存在 ReDoS 回溯风险）';
        }
      }
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
    } else if (ch === '[') {
      inClass = true;
    }
  }

  // 2. 分组栈检测嵌套量词、重叠交替分支与组内可选+外层重复
  const stack = [{ hasInnerRepeat: false, hasInnerOptional: false, startIndex: 0 }];
  inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      const q = readQuantifierAt(pattern, i + 1);
      if (q) {
        if (q.kind === 'repeat') stack[stack.length - 1].hasInnerRepeat = true;
        else if (q.kind === 'optional') stack[stack.length - 1].hasInnerOptional = true;
        i = q.end - 1;
      }
      continue;
    }
    if (inClass) {
      if (ch === ']') {
        inClass = false;
        const q = readQuantifierAt(pattern, i + 1);
        if (q) {
          if (q.kind === 'repeat') stack[stack.length - 1].hasInnerRepeat = true;
          else if (q.kind === 'optional') stack[stack.length - 1].hasInnerOptional = true;
          i = q.end - 1;
        }
      }
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      let contentStart = i + 1;
      if (pattern[contentStart] === '?') {
        if (pattern[contentStart + 1] === ':' || pattern[contentStart + 1] === '=' || pattern[contentStart + 1] === '!') {
          contentStart += 2;
        } else if (pattern[contentStart + 1] === '<' && (pattern[contentStart + 2] === '=' || pattern[contentStart + 2] === '!')) {
          contentStart += 3;
        } else if (pattern[contentStart + 1] === '<') {
          const gt = pattern.indexOf('>', contentStart + 2);
          if (gt > contentStart + 2) contentStart = gt + 1;
        }
      }
      stack.push({ hasInnerRepeat: false, hasInnerOptional: false, startIndex: contentStart });
      continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) continue;
      const frame = stack.pop();
      const inner = pattern.slice(frame.startIndex, i);
      const q = readQuantifierAt(pattern, i + 1);
      const parentFrame = stack[stack.length - 1];
      if (q) {
        if (q.kind === 'repeat') {
          if (frame.hasInnerRepeat) {
            return '检测到嵌套量词（如 (a+)+ / (.*)*），存在 ReDoS 灾难性回溯风险';
          }
          if (frame.hasInnerOptional) {
            return '检测到外层重复分组内包含可选量词（如 (?:a?a)+ / (?:a?b?)+），存在 ReDoS 回溯风险';
          }
          if (hasOverlappingAlternation(inner, ignoreCase)) {
            return '检测到带外层重复量词且首字符集重叠的交替分支（如 (a|aa)+ / (?:[a-z]|a)+），存在 ReDoS 风险';
          }
          parentFrame.hasInnerRepeat = true;
        } else if (q.kind === 'optional') {
          parentFrame.hasInnerOptional = true;
          if (frame.hasInnerRepeat) parentFrame.hasInnerRepeat = true;
        } else {
          if (frame.hasInnerRepeat) parentFrame.hasInnerRepeat = true;
          if (frame.hasInnerOptional) parentFrame.hasInnerOptional = true;
        }
        i = q.end - 1;
      } else {
        if (frame.hasInnerRepeat) parentFrame.hasInnerRepeat = true;
        if (frame.hasInnerOptional) parentFrame.hasInnerOptional = true;
      }
      continue;
    }

    const q = readQuantifierAt(pattern, i + 1);
    if (q) {
      if (q.kind === 'repeat') {
        stack[stack.length - 1].hasInnerRepeat = true;
      } else if (q.kind === 'optional') {
        stack[stack.length - 1].hasInnerOptional = true;
      }
      i = q.end - 1;
    }
  }

  return null;
}

/**
 * 校验并编译自定义高危命令黑名单正则（长度 ≤300、flags 仅限 i/m/u、静态 ReDoS 防护 + 编译缓存）。
 */
export function validateCustomDenyPattern(entry) {
  if (!isPlainObject(entry)) {
    return { ok: false, error: '黑名单规则必须是对象' };
  }
  if (typeof entry.pattern !== 'string') {
    return { ok: false, error: 'pattern 必须是字符串' };
  }
  const pattern = entry.pattern.trim();
  if (!pattern) {
    return { ok: false, error: 'pattern 不能为空' };
  }
  if (pattern.length > 300) {
    return { ok: false, error: 'pattern 长度不能超过 300 字符' };
  }
  if (/[\u0000-\u001f\u007f]/.test(pattern)) {
    return { ok: false, error: 'pattern 不得包含控制字符' };
  }

  const rawFlags = entry.flags === undefined || entry.flags === null ? 'i' : entry.flags;
  if (typeof rawFlags !== 'string') {
    return { ok: false, error: 'flags 必须是字符串' };
  }
  const seenFlags = new Set();
  for (const ch of rawFlags) {
    if (!ALLOWED_FLAGS_SET.has(ch)) {
      return { ok: false, error: `非法正则标志 "${ch}"（仅允许 i/m/u 组合）` };
    }
    seenFlags.add(ch);
  }
  const flags = ['i', 'm', 'u'].filter((ch) => seenFlags.has(ch)).join('');

  const redosError = detectReDoSRisk(pattern, flags);
  if (redosError) {
    return { ok: false, error: redosError };
  }

  const cacheKey = `${flags}\0${pattern}`;
  let regex = REGEX_CACHE.get(cacheKey);
  if (!regex) {
    try {
      regex = new RegExp(pattern, flags);
    } catch (error) {
      return {
        ok: false,
        error: `正则表达式语法错误: ${error?.message || String(error)}`,
      };
    }
    if (REGEX_CACHE.size >= MAX_REGEX_CACHE_ENTRIES) {
      const oldest = REGEX_CACHE.keys().next().value;
      if (oldest !== undefined) REGEX_CACHE.delete(oldest);
    }
    REGEX_CACHE.set(cacheKey, regex);
  }

  return { ok: true, regex, pattern, flags };
}

/**
 * 校验配置中所有自定义黑名单规则（供 Host API 保存/导入前拦截返回 400）。
 */
export function validateAllCustomDenyPatterns(patterns) {
  if (patterns === undefined || patterns === null) return { ok: true, errors: [] };
  if (!Array.isArray(patterns)) {
    return { ok: false, errors: ['customDenyPatterns 必须是数组'] };
  }
  if (patterns.length > 50) {
    return { ok: false, errors: ['customDenyPatterns 最多允许 50 条规则'] };
  }
  const errors = [];
  for (let i = 0; i < patterns.length; i++) {
    const res = validateCustomDenyPattern(patterns[i]);
    if (!res.ok) {
      const id = isPlainObject(patterns[i]) && patterns[i].id ? `(${patterns[i].id})` : `#${i + 1}`;
      errors.push(`规则 ${id}: ${res.error}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function matchCustomDenyPatterns(commandLine, patterns) {
  if (typeof commandLine !== 'string' || !commandLine.trim() || !Array.isArray(patterns)) {
    return null;
  }
  const sample =
    commandLine.length > MAX_SCAN_TEXT_LEN ? commandLine.slice(0, MAX_SCAN_TEXT_LEN) : commandLine;

  for (const rule of patterns) {
    if (!isPlainObject(rule) || rule.enabled === false) continue;
    const compiled = validateCustomDenyPattern(rule);
    if (!compiled.ok) continue;
    try {
      if (compiled.regex.test(sample)) {
        return { matched: true, rule };
      }
    } catch {
      // ignore runtime execution error
    }
  }
  return null;
}

/**
 * 统一跨平台路径归一化（保留驱动器盘符/UNC/POSIX 根，解析 . 与 ..，斜杠统一为 /，统一小写以便安全比较）。
 */
function canonicalizePath(rawPath, workspaceDir) {
  if (typeof rawPath !== 'string') return null;
  let p = rawPath.trim();
  if (
    (p.startsWith('"') && p.endsWith('"') && p.length >= 2) ||
    (p.startsWith("'") && p.endsWith("'") && p.length >= 2)
  ) {
    p = p.slice(1, -1).trim();
  }
  if (!p || p.includes('\u0000')) return null;

  p = p.replace(/\\/g, '/');

  let isAbs = false;
  let prefix = '';
  let rest = p;

  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(p);
  if (driveMatch) {
    isAbs = true;
    prefix = driveMatch[1].toLowerCase() + '/';
    rest = driveMatch[2] || '';
  } else if (p.startsWith('//')) {
    isAbs = true;
    prefix = '//';
    rest = p.slice(2);
  } else if (p.startsWith('/')) {
    isAbs = true;
    prefix = '/';
    rest = p.slice(1);
  }

  if (!isAbs && workspaceDir) {
    const base = canonicalizePath(workspaceDir, null);
    if (base && base.isAbs) {
      isAbs = true;
      prefix = base.prefix;
      const baseSegments = base.segments;
      const relSegments = rest.split('/');
      rest = [...baseSegments, ...relSegments].join('/');
    }
  }

  const rawParts = rest.split('/');
  const segments = [];
  for (const part of rawParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!isAbs) {
        segments.push('..');
      }
      continue;
    }
    segments.push(part.toLowerCase());
  }

  const normalized = isAbs
    ? prefix + segments.join('/')
    : segments.join('/');

  return {
    isAbs,
    prefix,
    segments,
    normalized: normalized || (isAbs ? prefix : '.'),
  };
}

function hasPathSegmentSubsequence(haystackSegments, needleSegments) {
  if (needleSegments.length === 0 || needleSegments.length > haystackSegments.length) {
    return false;
  }
  for (let i = 0; i <= haystackSegments.length - needleSegments.length; i++) {
    let ok = true;
    for (let j = 0; j < needleSegments.length; j++) {
      if (haystackSegments[i + j] !== needleSegments[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function isSameOrDescendant(targetCanon, ruleCanon) {
  if (targetCanon.isAbs !== ruleCanon.isAbs) return false;
  if (targetCanon.isAbs && targetCanon.prefix !== ruleCanon.prefix) return false;
  if (targetCanon.segments.length < ruleCanon.segments.length) return false;
  for (let i = 0; i < ruleCanon.segments.length; i++) {
    if (targetCanon.segments[i] !== ruleCanon.segments[i]) return false;
  }
  return true;
}

function isStrictAncestor(targetCanon, ruleCanon) {
  if (targetCanon.isAbs !== ruleCanon.isAbs) return false;
  if (targetCanon.isAbs && targetCanon.prefix !== ruleCanon.prefix) return false;
  if (targetCanon.segments.length >= ruleCanon.segments.length) return false;
  for (let i = 0; i < targetCanon.segments.length; i++) {
    if (targetCanon.segments[i] !== ruleCanon.segments[i]) return false;
  }
  return true;
}

function globToRegExp(globStr) {
  const escaped = globStr
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * 判断目标路径是否命中高危保护路径列表。
 */
export function matchProtectedPath(targetPath, protectedPaths, workspaceDir = null, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  if (!Array.isArray(protectedPaths) || protectedPaths.length === 0) return null;

  const isRecursive = Boolean(options?.isRecursive);
  const rawTarget = targetPath.trim().replace(/^["']|["']$/g, '');
  if (!rawTarget) return null;

  const hasGlob = /[*?]/.test(rawTarget);
  const targetCanon = canonicalizePath(rawTarget, workspaceDir);
  if (!targetCanon) return null;

  const isBareDotTarget = rawTarget === '.' || rawTarget === './' || rawTarget === '.\\';

  for (const rawRule of protectedPaths) {
    if (typeof rawRule !== 'string' || !rawRule.trim()) continue;
    const ruleIsAbs = isAbsoluteAnyPlatform(rawRule);
    const ruleAbsCanon = canonicalizePath(rawRule, workspaceDir);
    const ruleRelCanon = ruleIsAbs ? null : canonicalizePath(rawRule, null);

    // 1. 精确匹配或子路径匹配
    if (ruleAbsCanon && isSameOrDescendant(targetCanon, ruleAbsCanon)) {
      return { matched: true, rule: rawRule, kind: 'direct', target: rawTarget };
    }
    if (ruleRelCanon && ruleRelCanon.segments.length > 0) {
      if (hasPathSegmentSubsequence(targetCanon.segments, ruleRelCanon.segments)) {
        return { matched: true, rule: rawRule, kind: 'segment', target: rawTarget };
      }
    }

    // 2. 递归删除/移动：检查目标是否为受保护路径的祖先目录
    if (isRecursive) {
      if (ruleAbsCanon && isStrictAncestor(targetCanon, ruleAbsCanon)) {
        return { matched: true, rule: rawRule, kind: 'ancestor', target: rawTarget };
      }
      if (!ruleIsAbs && isBareDotTarget) {
        return { matched: true, rule: rawRule, kind: 'ancestor', target: rawTarget };
      }
      if (
        !ruleIsAbs &&
        !targetCanon.isAbs &&
        ruleRelCanon &&
        isStrictAncestor(targetCanon, ruleRelCanon)
      ) {
        return { matched: true, rule: rawRule, kind: 'ancestor', target: rawTarget };
      }
    }

    // 3. 通配符风险检查
    if (hasGlob) {
      const targetGlobRe = globToRegExp(targetCanon.normalized);
      if (ruleAbsCanon && targetGlobRe.test(ruleAbsCanon.normalized)) {
        return { matched: true, rule: rawRule, kind: 'wildcard', target: rawTarget };
      }
      if (ruleRelCanon) {
        const relTarget = canonicalizePath(rawTarget, null);
        if (relTarget) {
          const relGlobRe = globToRegExp(relTarget.normalized);
          if (relGlobRe.test(ruleRelCanon.normalized)) {
            return { matched: true, rule: rawRule, kind: 'wildcard', target: rawTarget };
          }
          const stripped = relTarget.normalized.replace(/^\.\//, '');
          if (stripped === '*' || stripped === '**' || stripped === '**/*') {
            return { matched: true, rule: rawRule, kind: 'wildcard', target: rawTarget };
          }
        }
      }
      const beforeGlob = rawTarget.slice(0, rawTarget.search(/[*?]/));
      if (beforeGlob && beforeGlob.trim()) {
        const prefixCanon = canonicalizePath(beforeGlob.replace(/[\\/]+$/, '') || '.', workspaceDir);
        if (prefixCanon && ruleAbsCanon) {
          if (isSameOrDescendant(prefixCanon, ruleAbsCanon)) {
            return { matched: true, rule: rawRule, kind: 'wildcard', target: rawTarget };
          }
          if (isRecursive && isStrictAncestor(prefixCanon, ruleAbsCanon)) {
            return { matched: true, rule: rawRule, kind: 'wildcard', target: rawTarget };
          }
        }
      }
    }
  }

  return null;
}

/**
 * 从文件系统写/改/删工具参数中抽取受影响的目标路径；只读工具严格返回 []。
 */
export function extractFsToolTargetPaths(toolName, args) {
  const name = String(toolName || '').trim().toLowerCase();
  if (!name || FS_READONLY_TOOLS.has(name) || !FS_MUTATING_TOOLS.has(name)) {
    return [];
  }
  if (!args || typeof args !== 'object') return [];

  const isRecursive =
    FS_DELETE_OR_MOVE_TOOLS.has(name) &&
    (args.recursive === true || args.Recursive === true || args.force === true);

  const collected = [];
  const seen = new Set();
  const addPath = (p, rec = isRecursive) => {
    if (typeof p !== 'string') return;
    const trimmed = p.trim();
    if (!trimmed || trimmed === '/dev/null') return;
    const key = `${rec ? '1' : '0'}\0${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({ path: trimmed, isRecursive: rec });
  };

  const singleFields = [
    'path',
    'file_path',
    'filePath',
    'targetFile',
    'TargetFile',
    'filename',
    'file',
    'from',
    'to',
    'src',
    'source',
    'dest',
    'destination',
    'old_path',
    'new_path',
    'oldPath',
    'newPath',
  ];
  for (const field of singleFields) {
    addPath(args[field]);
  }

  for (const listField of ['paths', 'files']) {
    if (Array.isArray(args[listField])) {
      for (const item of args[listField]) {
        if (typeof item === 'string') addPath(item);
        else if (item && typeof item === 'object') {
          for (const f of ['path', 'file_path', 'filePath', 'targetFile', 'from', 'to']) {
            addPath(item[f]);
          }
        }
      }
    }
  }

  if (Array.isArray(args.edits)) {
    for (const edit of args.edits) {
      if (edit && typeof edit === 'object') {
        for (const f of ['path', 'file_path', 'filePath', 'targetFile']) {
          addPath(edit[f]);
        }
      }
    }
  }

  if (name === 'apply_patch') {
    const patchText =
      (typeof args.patch === 'string' && args.patch) ||
      (typeof args.input === 'string' && args.input) ||
      (typeof args.diff === 'string' && args.diff) ||
      (typeof args.content === 'string' && args.content) ||
      '';
    if (patchText) {
      const lines = patchText.split(/\r?\n/);
      for (const line of lines) {
        const m = /^\*\*\*\s+(?:Update File|Delete File|Add File|Move to):\s*(.+?)\s*$/i.exec(line);
        if (m) {
          addPath(m[1], false);
          continue;
        }
        // 剥离 unified diff 可选的 \t<timestamp> 后缀
        const diffMatch = /^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+?)(?:\t.*)?\s*$/.exec(line);
        if (diffMatch && diffMatch[1].trim() !== '/dev/null') {
          addPath(diffMatch[1].trim(), false);
        }
      }
    }
  }

  return collected;
}

// =============================================================================
// Shell 变异命令与重定向目标抽取（覆盖无空格重定向、PS 冒号/等号参数、逗号数组、copy/rename/sed -i/git clean）
// =============================================================================
function extractRedirectionTargets(commandLine) {
  const targets = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < commandLine.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch !== '>') continue;

    const prev = i > 0 ? commandLine[i - 1] : '';
    const next = i + 1 < commandLine.length ? commandLine[i + 1] : '';

    // 排除 -> / => / <> / >=
    if (prev === '-' || prev === '=' || prev === '<') continue;
    if (next === '=') continue;

    let pos = i + 1;
    if (commandLine[pos] === '>') pos++; // >>
    while (pos < commandLine.length && (commandLine[pos] === ' ' || commandLine[pos] === '\t')) {
      pos++;
    }
    // 排除 >&1 / 2>&1 / >&2 等文件描述符重定向
    if (commandLine[pos] === '&' && pos + 1 < commandLine.length && /\d/.test(commandLine[pos + 1])) {
      i = pos + 1;
      continue;
    }
    if (pos >= commandLine.length) break;

    let target = '';
    if (commandLine[pos] === '"') {
      let end = pos + 1;
      let buf = '';
      while (end < commandLine.length) {
        if (commandLine[end] === '\\' && commandLine[end + 1] === '"') {
          buf += '"';
          end += 2;
          continue;
        }
        if (commandLine[end] === '"') break;
        buf += commandLine[end++];
      }
      target = buf;
      i = end;
    } else if (commandLine[pos] === "'") {
      let end = pos + 1;
      while (end < commandLine.length && commandLine[end] !== "'") end++;
      target = commandLine.slice(pos + 1, end);
      i = end;
    } else {
      let end = pos;
      while (end < commandLine.length && !/[\s;&|()<>]/.test(commandLine[end])) end++;
      target = commandLine.slice(pos, end);
      i = end - 1;
    }

    if (target && target !== '/dev/null' && target.toLowerCase() !== 'nul') {
      targets.push({ path: target, isRecursive: false });
    }
  }
  return targets;
}

function splitShellSegments(commandLine) {
  const segments = [];
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < commandLine.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ';' || ch === '\r' || ch === '\n') {
      segments.push(commandLine.slice(start, i));
      start = i + 1;
    } else if (ch === '|' || (ch === '&' && commandLine[i + 1] === '&')) {
      segments.push(commandLine.slice(start, i));
      if (commandLine[i + 1] === ch) i++;
      start = i + 1;
    }
  }
  segments.push(commandLine.slice(start));
  return segments;
}

function tokenizeSegmentWithQuotes(segment) {
  const tokens = [];
  let i = 0;
  const len = segment.length;
  while (i < len) {
    while (i < len && /[\s;&|()<>]/.test(segment[i])) i++;
    if (i >= len) break;

    let buf = '';
    let pureQuoted = true;

    while (i < len && !/[\s;&|()<>]/.test(segment[i])) {
      const ch = segment[i];
      if (ch === '"') {
        i++;
        while (i < len) {
          if (segment[i] === '\\' && segment[i + 1] === '"') {
            buf += '"';
            i += 2;
            continue;
          }
          if (segment[i] === '"') {
            i++;
            break;
          }
          buf += segment[i++];
        }
      } else if (ch === "'") {
        i++;
        while (i < len && segment[i] !== "'") {
          buf += segment[i++];
        }
        if (i < len && segment[i] === "'") i++;
      } else {
        pureQuoted = false;
        buf += segment[i++];
      }
    }

    if (buf !== '') {
      tokens.push({ value: buf, quoted: pureQuoted });
    }
  }
  return tokens;
}

function pushTokenPaths(targets, tokenObj, isRecursive) {
  if (!tokenObj || typeof tokenObj.value !== 'string') return;
  const val = tokenObj.value.trim();
  if (!val) return;
  if (!tokenObj.quoted && val.includes(',')) {
    for (const part of val.split(',')) {
      const cleaned = part.trim().replace(/^["']|["']$/g, '');
      if (cleaned) targets.push({ path: cleaned, isRecursive });
    }
  } else {
    targets.push({ path: val, isRecursive });
  }
}

function extractShellMutatingTargets(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return [];
  const targets = [];

  // 1. 提取重定向目标（支持无空格 echo LEAK>.env / 1>.env / 2>>.env / *>.env，排除引号内与 -> / => / 2>&1）
  targets.push(...extractRedirectionTargets(commandLine));

  // 2. 提取 Node fs.* 写删改函数参数路径
  const nodeFsRe =
    /\bfs\.(?:rm|unlink|rmdir|writeFile|appendFile|truncate|rename|copyFile|cp)(?:Sync)?\s*\(\s*(?:"([^"]+)"|'([^']+)')(?:\s*,\s*(?:"([^"]+)"|'([^']+)'))?/g;
  let nm;
  while ((nm = nodeFsRe.exec(commandLine)) !== null) {
    const isRec = /\brecursive\s*:\s*true\b/i.test(commandLine);
    const p1 = nm[1] || nm[2];
    const p2 = nm[3] || nm[4];
    const isCopy = /\bfs\.(?:copyFile|cp)(?:Sync)?\s*\(/.test(nm[0]);
    if (!isCopy && p1) targets.push({ path: p1, isRecursive: isRec });
    if (p2) targets.push({ path: p2, isRecursive: isRec });
  }

  // 3. 逐命令段分析变异命令
  const segments = splitShellSegments(commandLine);
  const mutatingHeadRe =
    /^(?:remove-item|move-item|rename-item|rni|mi|new-item|ni|clear-content|clc|set-content|sc|out-file|add-content|ac|tee|tee-object|rm|ri|del|erase|rmdir|rd|mv|truncate|shred)$/i;
  const copyHeadRe = /^(?:copy-item|cpi|cp|copy)$/i;
  const recursiveByDefaultRe = /^(?:rmdir|rd|move-item|mv|mi|rename-item|rni)$/i;
  const pathBindFlagRe = /^(?:-Path|-LiteralPath|-Destination|-FilePath|-NewName)$/i;
  const pathBindInlineRe = /^(?:-Path|-LiteralPath|-Destination|-FilePath|-NewName)[:=](.+)$/i;
  const nonPathValueFlagRe = /^(?:-Value|-Encoding|-Filter|-Include|-Exclude|-ItemType|-Type|-Delimiter)$/i;
  const nonPathInlineRe = /^(?:-Value|-Encoding|-Filter|-Include|-Exclude|-ItemType|-Type|-Delimiter)[:=]/i;

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const tokens = tokenizeSegmentWithQuotes(trimmed);
    if (tokens.length === 0) continue;

    let headIdx = 0;
    while (headIdx < tokens.length && /^(?:sudo|command|env)$/i.test(tokens[headIdx].value)) {
      headIdx++;
    }
    if (headIdx >= tokens.length) continue;

    const head = tokens[headIdx].value;
    const sub = tokens[headIdx + 1]?.value || '';

    // 3a. git rm / git clean
    if (/^git$/i.test(head) && /^(?:rm|clean)$/i.test(sub)) {
      const rest = tokens.slice(headIdx + 2);
      const isClean = /^clean$/i.test(sub);
      let isRecursive = isClean
        ? rest.some((t) => /^-[a-z]*d/i.test(t.value) || t.value === '--force')
        : rest.some((t) => /^-[a-z]*r/i.test(t.value));
      let afterDoubleDash = false;
      const explicitPaths = [];

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (!afterDoubleDash && tok.value === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash) {
          if (tok.value === '-e' || tok.value === '--exclude') {
            i++;
            continue;
          }
          if (tok.value.startsWith('-')) continue;
        }
        explicitPaths.push(tok);
      }

      if (isClean && explicitPaths.length === 0) {
        // git clean -fdx 无显式路径时会清理整个工作区未跟踪文件，必须按当前目录递归核验受保护路径
        targets.push({ path: '.', isRecursive: true });
      } else {
        for (const pt of explicitPaths) {
          pushTokenPaths(targets, pt, isRecursive);
        }
      }
      continue;
    }

    // 3b. sed -i / --in-place
    if (/^sed$/i.test(head)) {
      const rest = tokens.slice(headIdx + 1);
      let inPlace = false;
      let hasExplicitScriptFlag = false;
      const positional = [];

      for (let i = 0; i < rest.length; i++) {
        const v = rest[i].value;
        if (v === '--') {
          for (let j = i + 1; j < rest.length; j++) positional.push(rest[j]);
          break;
        }
        if (v === '-i' || v === '--in-place' || v.startsWith('--in-place=') || /^-[a-z]*i/i.test(v)) {
          inPlace = true;
          continue;
        }
        if (v === '-e' || v === '-f' || v === '--expression' || v === '--file') {
          hasExplicitScriptFlag = true;
          i++;
          continue;
        }
        if (v.startsWith('-')) continue;
        positional.push(rest[i]);
      }

      if (inPlace) {
        const fileTokens = hasExplicitScriptFlag ? positional : positional.slice(1);
        for (const ft of fileTokens) {
          pushTokenPaths(targets, ft, false);
        }
      }
      continue;
    }

    // 3c. 复制命令（cp / copy / Copy-Item / cpi）：仅校验目标参数（-Destination 与最后位置参数）
    if (copyHeadRe.test(head)) {
      const rest = tokens.slice(headIdx + 1);
      let isRecursive = false;
      for (const t of rest) {
        if (/^(?:-r|-R|-a|--recursive|-Recurse|\/s|\/e)$/i.test(t.value) || /^-[a-z]*[rR][a-z]*$/i.test(t.value)) {
          isRecursive = true;
        }
      }
      const destInlineRe = /^-Destination[:=](.+)$/i;
      const srcBindInlineRe = /^(?:-Path|-LiteralPath)[:=]/i;
      const positional = [];

      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        const v = tok.value;
        if (/^-Destination$/i.test(v)) {
          const nxt = rest[i + 1];
          if (nxt && !nxt.value.startsWith('-')) {
            pushTokenPaths(targets, nxt, isRecursive);
            i++;
          }
          continue;
        }
        const dm = destInlineRe.exec(v);
        if (dm) {
          pushTokenPaths(targets, { value: dm[1], quoted: tok.quoted }, isRecursive);
          continue;
        }
        if (/^(?:-Path|-LiteralPath)$/i.test(v) || nonPathValueFlagRe.test(v)) {
          i++;
          continue;
        }
        if (srcBindInlineRe.test(v) || nonPathInlineRe.test(v)) continue;
        if (v.startsWith('-') || /^\/[a-z]$/i.test(v)) continue;
        positional.push(tok);
      }

      if (positional.length >= 2) {
        pushTokenPaths(targets, positional[positional.length - 1], isRecursive);
      }
      continue;
    }

    // 3d. 其余删除/移动/重命名/覆写/写入命令
    if (!mutatingHeadRe.test(head)) continue;

    const rest = tokens.slice(headIdx + 1);
    let isRecursive = recursiveByDefaultRe.test(head);
    for (const tok of rest) {
      if (
        /^(?:-r|-rf|-fr|-R|--recursive|-Recurse|\/s)$/i.test(tok.value) ||
        /^-[a-z]*r[a-z]*$/i.test(tok.value)
      ) {
        isRecursive = true;
      }
    }

    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      const v = tok.value;
      if (pathBindFlagRe.test(v)) {
        const nextTok = rest[i + 1];
        if (nextTok && !nextTok.value.startsWith('-')) {
          pushTokenPaths(targets, nextTok, isRecursive);
          i++;
        }
        continue;
      }
      const inlineMatch = pathBindInlineRe.exec(v);
      if (inlineMatch) {
        pushTokenPaths(targets, { value: inlineMatch[1], quoted: tok.quoted }, isRecursive);
        continue;
      }
      if (nonPathValueFlagRe.test(v)) {
        i++;
        continue;
      }
      if (nonPathInlineRe.test(v)) continue;
      if (v.startsWith('-') || /^\/[a-z]$/i.test(v)) continue;
      pushTokenPaths(targets, tok, isRecursive);
    }
  }

  return targets;
}

/**
 * 统一 tools/pre-execute 安全策略裁决。
 * 优先级（不可倒置）：
 *   1. PowerShell 致命陷阱（deny）
 *   2. customDenyPatterns 自定义高危黑名单正则（deny）
 *   3. protectedPaths 高危禁删/禁改保护路径（Shell 删改覆写重定向 + FS 写改删工具均直接 deny，不受 deleteGuardMode 降级）
 *   4. deleteGuardMode（ask / deny / off）
 */
export function evaluatePreExecutePolicy(
  exec,
  effectiveSettings,
  workspaceDir,
  baseCommandSafetyCheck
) {
  const settings = normalizeSettings(effectiveSettings);
  const toolName = String(exec?.name || '').trim().toLowerCase();
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};

  // A. Shell 工具
  if (SHELL_TOOL_NAMES.has(toolName)) {
    const cmd = String(args.command ?? args.script ?? '');
    if (!cmd.trim()) return { kind: 'allow' };

    const base =
      typeof baseCommandSafetyCheck === 'function'
        ? baseCommandSafetyCheck(cmd)
        : { kind: 'allow' };

    // 1. PowerShell 致命陷阱（硬 deny）
    if (base && base.kind === 'deny') {
      return {
        kind: 'deny',
        reason: base.reason,
        meta: { source: 'ps-trap' },
      };
    }

    // 2. 自定义高危黑名单正则（硬 deny）
    const customDeny = matchCustomDenyPatterns(cmd, settings.customDenyPatterns);
    if (customDeny) {
      const rule = customDeny.rule;
      const reasonDetail = rule.reason ? `（原因：${rule.reason}）` : '';
      return {
        kind: 'deny',
        reason: `【六步安全拦截 · 自定义黑名单规则 ${rule.id}】命令命中已启用的高危黑名单正则 /${rule.pattern}/${rule.flags}${reasonDetail}，已强制拒绝执行。`,
        meta: { source: 'custom-deny-pattern', ruleId: rule.id },
      };
    }

    // 3. 高危保护路径（不受 deleteGuardMode 降级，直接 deny）
    if (settings.protectedPaths.length > 0) {
      const shellTargets = extractShellMutatingTargets(cmd);
      for (const t of shellTargets) {
        const hit = matchProtectedPath(t.path, settings.protectedPaths, workspaceDir, {
          isRecursive: t.isRecursive,
        });
        if (hit) {
          const kindLabel =
            hit.kind === 'ancestor'
              ? '（祖先目录递归操作将波及该受保护路径）'
              : hit.kind === 'wildcard'
                ? '（通配符操作将波及该受保护路径）'
                : '';
          return {
            kind: 'deny',
            reason: `【六步安全拦截 · 受保护路径】目标 "${hit.target}" 命中受保护路径规则 "${hit.rule}"${kindLabel}，已硬拦截（不受 deleteGuardMode 降级）。`,
            meta: { source: 'protected-path', rule: hit.rule, matchKind: hit.kind },
          };
        }
      }
    }

    // 4. 删除双闸 deleteGuardMode（ask / deny / off）
    if (base && base.kind === 'ask') {
      if (settings.deleteGuardMode === 'off') {
        return { kind: 'allow', meta: { source: 'delete-guard-off' } };
      }
      if (settings.deleteGuardMode === 'deny') {
        return {
          kind: 'deny',
          reason:
            '【六步安全拦截 · 禁止删除模式】当前已设置 deleteGuardMode=deny，所有删除/移动命令均被硬拦截。如需审批放行，请前往 DSH「设置 → 六步思考 → 安全守卫」切换为 ask。',
          meta: { source: 'delete-guard-deny' },
        };
      }
      return {
        kind: 'ask',
        reason: base.reason,
        displayReason: {
          en: 'Delete/move command detected. Confirm explicit target list and counterfactual check.',
          zh: '检测到删除/移动命令，请确认已列清待删清单并完成反事实排错',
          'zh-CN': '检测到删除/移动命令，请确认已列清待删清单并完成反事实排错',
        },
        meta: { source: 'delete-guard-ask' },
      };
    }

    return { kind: 'allow' };
  }

  // B. 文件系统写/改/删工具：仅校验 protectedPaths（只读工具自动跳过）
  if (settings.protectedPaths.length > 0) {
    const fsTargets = extractFsToolTargetPaths(toolName, args);
    for (const t of fsTargets) {
      const hit = matchProtectedPath(t.path, settings.protectedPaths, workspaceDir, {
        isRecursive: t.isRecursive,
      });
      if (hit) {
        const kindLabel =
          hit.kind === 'ancestor'
            ? '（祖先目录操作将波及该受保护路径）'
            : hit.kind === 'wildcard'
              ? '（通配符操作将波及该受保护路径）'
              : '';
        return {
          kind: 'deny',
          reason: `【六步安全拦截 · 受保护路径】工具 ${toolName} 试图修改/删除 "${hit.target}"，命中受保护路径规则 "${hit.rule}"${kindLabel}，已硬拦截（不受 deleteGuardMode 降级）。`,
          meta: { source: 'protected-path-fs', rule: hit.rule, matchKind: hit.kind },
        };
      }
    }
  }

  return { kind: 'allow' };
}

/**
 * 合并全局配置与项目级 `.six-step.json` 覆盖层，严格保障安全单调性（工作区只可收紧、绝不可弱化安全底线）。
 */
export function mergeWorkspaceSettings(globalSettings, overlay, workspaceMeta = {}) {
  const global = normalizeSettings(globalSettings);
  const blockedOverrides = [];
  const appliedKeys = [];
  const overriddenRoleModels = [];
  const workspaceDir = workspaceMeta?.workspaceDir || null;
  const configPath = workspaceMeta?.configPath || null;
  const error = workspaceMeta?.error || null;

  if (!overlay || !isPlainObject(overlay)) {
    return {
      settings: global,
      workspaceApplied: false,
      appliedKeys,
      overriddenRoleModels,
      blockedOverrides,
      workspaceDir,
      configPath,
      error,
    };
  }

  if (!global.allowWorkspaceOverride) {
    blockedOverrides.push({
      key: '*',
      reason: '全局已关闭项目级 .six-step.json 覆盖（allowWorkspaceOverride=false）',
    });
    return {
      settings: global,
      workspaceApplied: false,
      appliedKeys,
      overriddenRoleModels,
      blockedOverrides,
      workspaceDir,
      configPath,
      error,
    };
  }

  const merged = normalizeSettings(global);
  const mergedExtraPrompts = { ...merged.roleExtraPrompts };
  const wsNormalized = normalizeSettings(overlay);

  for (const key of Object.keys(overlay)) {
    if (UNSAFE_KEYS.has(key)) continue;

    if (FORBIDDEN_WORKSPACE_KEYS.has(key)) {
      blockedOverrides.push({
        key,
        reason: `安全边界：工作区 .six-step.json 禁止修改全局字段 "${key}"`,
      });
      continue;
    }

    switch (key) {
      case 'deleteGuardMode': {
        const wsMode = typeof overlay.deleteGuardMode === 'string' ? overlay.deleteGuardMode.trim() : '';
        if (!(wsMode in DELETE_GUARD_RANK)) {
          blockedOverrides.push({ key, reason: `无效的 deleteGuardMode 值: ${String(overlay.deleteGuardMode)}` });
          break;
        }
        if (DELETE_GUARD_RANK[wsMode] < DELETE_GUARD_RANK[global.deleteGuardMode]) {
          blockedOverrides.push({
            key,
            reason: `安全单调限制：禁止将 deleteGuardMode 从 "${global.deleteGuardMode}" 降级为 "${wsMode}"`,
          });
        } else if (DELETE_GUARD_RANK[wsMode] > DELETE_GUARD_RANK[global.deleteGuardMode]) {
          merged.deleteGuardMode = wsMode;
          appliedKeys.push(key);
        }
        break;
      }

      case 'protectedPaths': {
        if (!Array.isArray(overlay.protectedPaths)) {
          blockedOverrides.push({ key, reason: 'protectedPaths 必须是字符串数组' });
          break;
        }
        if (overlay.protectedPaths.length === 0 && global.protectedPaths.length > 0) {
          blockedOverrides.push({
            key,
            reason: '安全单调限制：工作区不得清空全局 protectedPaths（始终取并集）',
          });
          break;
        }
        const combined = [...global.protectedPaths];
        const seen = new Set(
          combined.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() || '/')
        );
        let added = 0;
        for (const p of wsNormalized.protectedPaths) {
          if (combined.length >= 100) break;
          const k = p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() || '/';
          if (seen.has(k)) continue;
          seen.add(k);
          combined.push(p);
          added++;
        }
        merged.protectedPaths = combined;
        if (added > 0) appliedKeys.push(key);
        break;
      }

      case 'customDenyPatterns': {
        if (!Array.isArray(overlay.customDenyPatterns)) {
          blockedOverrides.push({ key, reason: 'customDenyPatterns 必须是数组' });
          break;
        }
        const byId = new Map(global.customDenyPatterns.map((r) => [r.id, { ...r }]));
        let changed = false;
        for (const rawRule of overlay.customDenyPatterns) {
          if (!isPlainObject(rawRule)) continue;
          const checked = validateCustomDenyPattern(rawRule);
          if (!checked.ok) {
            blockedOverrides.push({
              key: 'customDenyPatterns',
              reason: `工作区黑名单规则非法已忽略: ${checked.error}`,
            });
            continue;
          }
          const ruleId =
            typeof rawRule.id === 'string' && rawRule.id.trim()
              ? rawRule.id.trim().slice(0, 64)
              : `ws-deny-${byId.size + 1}`;
          if (UNSAFE_KEYS.has(ruleId)) continue;
          if (byId.has(ruleId)) {
            const existing = byId.get(ruleId);
            const wsDisabled = rawRule.enabled === false;
            const wsPatternDiff = checked.pattern !== existing.pattern || checked.flags !== existing.flags;
            if ((existing.enabled && wsDisabled) || wsPatternDiff) {
              blockedOverrides.push({
                key: 'customDenyPatterns',
                reason: `安全单调限制：工作区禁止禁用或修改全局黑名单规则 "${ruleId}"`,
              });
            } else if (!existing.enabled && rawRule.enabled !== false) {
              byId.set(ruleId, { ...existing, enabled: true });
              changed = true;
            }
          } else if (byId.size < 50) {
            byId.set(ruleId, {
              id: ruleId,
              pattern: checked.pattern,
              flags: checked.flags,
              reason: typeof rawRule.reason === 'string' ? rawRule.reason.trim().slice(0, 240) : '',
              enabled: rawRule.enabled === false ? false : true,
            });
            changed = true;
          }
        }
        merged.customDenyPatterns = Array.from(byId.values());
        if (changed) appliedKeys.push(key);
        break;
      }

      case 'auditGateMode': {
        const wsMode = typeof overlay.auditGateMode === 'string' ? overlay.auditGateMode.trim() : '';
        if (!(wsMode in AUDIT_GATE_RANK)) {
          blockedOverrides.push({ key, reason: `无效的 auditGateMode 值: ${String(overlay.auditGateMode)}` });
          break;
        }
        if (AUDIT_GATE_RANK[wsMode] < AUDIT_GATE_RANK[global.auditGateMode]) {
          blockedOverrides.push({
            key,
            reason: `安全单调限制：禁止将 auditGateMode 从 "${global.auditGateMode}" 降级为 "${wsMode}"`,
          });
        } else if (AUDIT_GATE_RANK[wsMode] > AUDIT_GATE_RANK[global.auditGateMode]) {
          merged.auditGateMode = wsMode;
          appliedKeys.push(key);
        }
        break;
      }

      case 'minAuditLength': {
        const wsLen = wsNormalized.minAuditLength;
        if (wsLen < global.minAuditLength) {
          blockedOverrides.push({
            key,
            reason: `安全单调限制：禁止将 minAuditLength 从 ${global.minAuditLength} 降低为 ${wsLen}`,
          });
        } else if (wsLen > global.minAuditLength) {
          merged.minAuditLength = wsLen;
          appliedKeys.push(key);
        }
        break;
      }

      case 'complexityThreshold': {
        const wsTh = wsNormalized.complexityThreshold;
        if (wsTh > global.complexityThreshold) {
          blockedOverrides.push({
            key,
            reason: `安全单调限制：禁止将 complexityThreshold 从 ${global.complexityThreshold} 放宽为 ${wsTh}`,
          });
        } else if (wsTh < global.complexityThreshold) {
          merged.complexityThreshold = wsTh;
          appliedKeys.push(key);
        }
        break;
      }

      case 'extraSafetyKeywords': {
        if (!Array.isArray(overlay.extraSafetyKeywords)) {
          blockedOverrides.push({ key, reason: 'extraSafetyKeywords 必须是字符串数组' });
          break;
        }
        const combined = [...global.extraSafetyKeywords];
        const seen = new Set(combined.map((k) => k.toLowerCase()));
        let added = 0;
        for (const kw of wsNormalized.extraSafetyKeywords) {
          if (combined.length >= 100) break;
          const lower = kw.toLowerCase();
          if (seen.has(lower)) continue;
          seen.add(lower);
          combined.push(kw);
          added++;
        }
        merged.extraSafetyKeywords = combined;
        if (added > 0) appliedKeys.push(key);
        break;
      }

      case 'ignoredSafetyKeywords': {
        blockedOverrides.push({
          key,
          reason: '安全单调限制：工作区禁止通过 ignoredSafetyKeywords 忽略安全关键词',
        });
        break;
      }

      case 'customAuditItems': {
        if (!Array.isArray(overlay.customAuditItems)) {
          blockedOverrides.push({ key, reason: 'customAuditItems 必须是数组' });
          break;
        }
        const byId = new Map(global.customAuditItems.map((it) => [it.id.toLowerCase(), { ...it }]));
        let changed = false;
        for (const item of wsNormalized.customAuditItems) {
          const lowerId = item.id.toLowerCase();
          if (byId.has(lowerId)) {
            const existing = byId.get(lowerId);
            if (existing.enabled && !item.enabled) {
              blockedOverrides.push({
                key: 'customAuditItems',
                reason: `安全单调限制：工作区禁止关闭全局已启用的审计项 "${existing.id}"`,
              });
              continue;
            }
            if (!existing.allowNA && item.allowNA) {
              blockedOverrides.push({
                key: 'customAuditItems',
                reason: `安全单调限制：工作区禁止将全局审计项 "${existing.id}" 的 allowNA 从 false 放宽为 true`,
              });
              continue;
            }
            const nextItem = {
              ...existing,
              enabled: existing.enabled || item.enabled,
              allowNA: existing.allowNA && item.allowNA,
            };
            if (nextItem.enabled !== existing.enabled || nextItem.allowNA !== existing.allowNA) {
              byId.set(lowerId, nextItem);
              changed = true;
            }
          } else if (byId.size < 20) {
            byId.set(lowerId, { ...item });
            changed = true;
          }
        }
        merged.customAuditItems = Array.from(byId.values());
        if (changed) appliedKeys.push(key);
        break;
      }

      case 'roleExtraPrompts': {
        if (!isPlainObject(overlay.roleExtraPrompts)) {
          blockedOverrides.push({ key, reason: 'roleExtraPrompts 必须是对象' });
          break;
        }
        let appended = false;
        for (const role of ROLE_IDS) {
          if (!Object.prototype.hasOwnProperty.call(overlay.roleExtraPrompts, role)) continue;
          const wsText = wsNormalized.roleExtraPrompts[role];
          if (!wsText) continue;
          const baseText = global.roleExtraPrompts[role];
          mergedExtraPrompts[role] = baseText
            ? `${baseText}\n\n【项目级补充（.six-step.json）】\n${wsText}`
            : `【项目级补充（.six-step.json）】\n${wsText}`;
          appended = true;
        }
        if (appended) appliedKeys.push(key);
        break;
      }

      case 'defaultTeamMode': {
        if (
          typeof overlay.defaultTeamMode === 'string' &&
          ['team-3', 'team-6', 'auto'].includes(overlay.defaultTeamMode.trim())
        ) {
          merged.defaultTeamMode = wsNormalized.defaultTeamMode;
          appliedKeys.push(key);
        }
        break;
      }

      case 'maxRetries': {
        if (typeof overlay.maxRetries === 'number' || typeof overlay.maxRetries === 'string') {
          merged.maxRetries = wsNormalized.maxRetries;
          appliedKeys.push(key);
        }
        break;
      }

      case 'fallbackToLead': {
        if (typeof overlay.fallbackToLead === 'boolean') {
          merged.fallbackToLead = overlay.fallbackToLead;
          appliedKeys.push(key);
        }
        break;
      }

      case 'roleModels': {
        if (!isPlainObject(overlay.roleModels)) {
          blockedOverrides.push({ key, reason: 'roleModels 必须是对象' });
          break;
        }
        let changed = false;
        for (const role of ROLE_IDS) {
          if (!Object.prototype.hasOwnProperty.call(overlay.roleModels, role)) continue;
          merged.roleModels[role] = wsNormalized.roleModels[role];
          overriddenRoleModels.push(role);
          changed = true;
        }
        if (changed) appliedKeys.push(key);
        break;
      }

      default:
        break;
    }
  }

  merged.roleExtraPrompts = mergedExtraPrompts;

  return {
    settings: merged,
    workspaceApplied: appliedKeys.length > 0,
    appliedKeys,
    overriddenRoleModels,
    blockedOverrides,
    workspaceDir,
    configPath,
    error,
  };
}

/**
 * 构建派发子智能体时的提示词注入（幂等）：
 *   - 注入当前角色的 roleExtraPrompts；
 *   - 当 role === 'audit' 时，追加全部已启用 customAuditItems（编号 9, 10, ...）。
 */
export function buildSubagentPromptInjection(role, effectiveSettings, originalPrompt) {
  const basePrompt = typeof originalPrompt === 'string' ? originalPrompt : String(originalPrompt ?? '');
  if (basePrompt.includes(INJECTION_MARKER)) {
    return { prompt: basePrompt, injected: false };
  }

  const sections = [];
  const rawExtra =
    effectiveSettings &&
    effectiveSettings.roleExtraPrompts &&
    typeof effectiveSettings.roleExtraPrompts[role] === 'string'
      ? effectiveSettings.roleExtraPrompts[role]
          .replace(/\r\n?/g, '\n')
          .replace(MULTILINE_STRIP_RE, '')
          .trim()
      : '';

  if (rawExtra) {
    const meta = ROLE_BY_ID.get(role);
    const label = meta ? `${meta.prefix}（${meta.shortTitle}）` : `six-${role}`;
    sections.push(`【角色补充指令 · ${label}】\n${rawExtra}`);
  }

  if (role === 'audit') {
    const enabledItems = Array.isArray(effectiveSettings?.customAuditItems)
      ? effectiveSettings.customAuditItems.filter((item) => item && item.enabled)
      : [];
    if (enabledItems.length > 0) {
      const lines = [
        '【扩展审计清单（必须与内置 8 条一并逐项核验并输出实证依据）】',
        '请在审计报告中逐条核验以下扩展项，供 Lead 提交 six_step_receipt.customAudit：',
      ];
      enabledItems.forEach((item, idx) => {
        const num = 9 + idx;
        const naTag = item.allowNA ? '允许 "n/a"' : '不可 n/a（必须通过）';
        const descPart = item.description ? `：${item.description}` : '';
        lines.push(`${num}. [${item.id}] ${item.title}${descPart}（${naTag}）`);
      });
      sections.push(lines.join('\n'));
    }
  }

  if (sections.length === 0) {
    return { prompt: basePrompt, injected: false };
  }

  const block = `${INJECTION_MARKER}\n${sections.join('\n\n')}`;
  const combined = basePrompt ? `${basePrompt}\n\n${block}` : block;
  return { prompt: combined, injected: true };
}

/**
 * 渲染注入给顶层 Lead 的统一运行时策略摘要（挂于单条 systemPrompt.context `six-step:role-models`）。
 */
export function formatRuntimePromptSummary(effectiveSettings, workspaceMeta = {}, turnMeta = {}) {
  const s = normalizeSettings(effectiveSettings);
  const blocks = [formatRoleModelPromptSummary(s)];

  const effectiveMaxRetries =
    Number.isInteger(turnMeta?.effectiveMaxRetries) && turnMeta.effectiveMaxRetries >= 1
      ? turnMeta.effectiveMaxRetries
      : s.maxRetries;

  const teamModeLabel =
    s.defaultTeamMode === 'team-6'
      ? 'team-6（6 角色满编团队）'
      : s.defaultTeamMode === 'auto'
        ? 'auto（按任务规模在 team-3 / team-6 间自动选择）'
        : 'team-3（3 阶段精简团队 · 默认推荐）';

  const auditGateLabel =
    s.auditGateMode === 'warn'
      ? 'warn（独立审计门禁仅告警放行，仍会写入诊断记录）'
      : 'strict（严格硬拦截，复杂任务须由 six-audit 独立审计）';

  const deleteGuardLabel =
    s.deleteGuardMode === 'deny'
      ? 'deny（所有删除/移动命令一律代码级硬拦截）'
      : s.deleteGuardMode === 'off'
        ? 'off（关闭通用删除弹窗；PS 陷阱/自定义黑名单/保护路径仍硬拦截）'
        : 'ask（删除/移动命令强制弹出确认审批）';

  const effectiveKeywords = getEffectiveSafetyKeywords(s);
  const enabledDenyCount = s.customDenyPatterns.filter((r) => r.enabled).length;
  const enabledCustomAudit = s.customAuditItems.filter((it) => it.enabled);

  const policyLines = [
    '【六步思考 · 运行时策略配置（实时生效）】',
    `- 默认团队模式：${teamModeLabel}`,
    `- 复杂度升级阈值：满足任意 ${s.complexityThreshold} 条（共 5 条标准）即升级为复杂任务`,
    `- 软熔断轮次：连续守卫拦截满 ${effectiveMaxRetries} 轮触发软熔断交由主人裁决`,
    `- 审计门禁模式：${auditGateLabel}；子任务实证最低字数：≥ ${s.minAuditLength} 字`,
    `- 删除守卫模式：${deleteGuardLabel}`,
    `- 生效安全关键词（共 ${effectiveKeywords.length} 词）：${effectiveKeywords.join(' / ')}`,
  ];

  if (s.protectedPaths.length > 0) {
    policyLines.push(
      `- 高危保护路径（Shell 删改重定向与文件写改删工具均硬拦截）：${s.protectedPaths.join(', ')}`
    );
  }
  if (enabledDenyCount > 0) {
    policyLines.push(`- 自定义高危命令黑名单：已启用 ${enabledDenyCount} 条正则规则`);
  }
  if (enabledCustomAudit.length > 0) {
    policyLines.push(
      `- 扩展审计清单（第 9+ 条，提交 six_step_receipt 时须同步填写 customAudit）：`
    );
    enabledCustomAudit.forEach((item, idx) => {
      const naNote = item.allowNA ? '可填 "n/a"' : '必须 true';
      policyLines.push(
        `  ${9 + idx}. [${item.id}] ${item.title}${item.description ? ` — ${item.description}` : ''}（${naNote}）`
      );
    });
  }

  const matchedKeywords = Array.isArray(turnMeta?.matchedSafetyKeywords)
    ? turnMeta.matchedSafetyKeywords
    : [];
  if (matchedKeywords.length > 0) {
    policyLines.push(
      `- ⚠️ 本轮安全关键词命中告警：用户输入命中 [${matchedKeywords.join(', ')}]，须按规则强制升级为复杂/标准路径（complexity.safetyKeyword=true, verdict="复杂"）。`
    );
  }

  if (workspaceMeta?.error) {
    policyLines.push(
      `- ⚠️ 项目级 .six-step.json 加载异常（已降级使用全局配置）：${workspaceMeta.error}`
    );
  } else if (workspaceMeta?.workspaceApplied) {
    policyLines.push(
      `- 项目级 .six-step.json 已生效（${workspaceMeta.configPath || workspaceMeta.workspaceDir}），覆盖项：${(workspaceMeta.appliedKeys || []).join(', ')}`
    );
  }

  if (Array.isArray(workspaceMeta?.blockedOverrides) && workspaceMeta.blockedOverrides.length > 0) {
    const summary = workspaceMeta.blockedOverrides
      .slice(0, 5)
      .map((b) => `${b.key}（${b.reason}）`)
      .join('；');
    policyLines.push(`- 项目级配置越权降级已拦截：${summary}`);
  }

  blocks.push(policyLines.join('\n'));
  return blocks.join('\n\n');
}
