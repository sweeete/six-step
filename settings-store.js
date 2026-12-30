// 六步思考 · 子智能体模型路由与全策略配置存储（v1.5.0）
// 纯 Node 内置模块（零外部 npm 依赖），供 settings-host.js、policy-engine.js 与 guard.js 共享。
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const SETTINGS_VERSION = 1;

const MAX_ID_LEN = 200;
const MAX_EFFORT_LEN = 64;
const MAX_EXTRA_PROMPT_LEN = 2000;
const MAX_KEYWORDS = 100;
const MAX_KEYWORD_LEN = 64;
const MAX_PROTECTED_PATHS = 100;
const MAX_PROTECTED_PATH_LEN = 512;
const MAX_DENY_PATTERNS = 50;
const MAX_DENY_PATTERN_LEN = 300;
const MAX_DENY_REASON_LEN = 240;
const MAX_CUSTOM_AUDIT_ITEMS = 20;
const MAX_AUDIT_ID_LEN = 48;
const MAX_AUDIT_TITLE_LEN = 80;
const MAX_AUDIT_DESC_LEN = 400;
const MAX_PROFILES = 20;
const MAX_PROFILE_ID_LEN = 80;
const MAX_PROFILE_NAME_LEN = 80;
const MAX_PROFILE_DESC_LEN = 240;

const RACY_STAT_MS = 100;
const RENAME_MAX_ATTEMPTS = 5;

const ROLE_GROUP_META = Object.freeze({
  'team-3': Object.freeze({
    id: 'team-3',
    title: 'team-3 精简团队 · 规划阶段',
    description: '默认 3 阶段团队（six-plan → six-execute → six-audit）中负责步骤 1–4 规划分析的角色。',
  }),
  'team-6': Object.freeze({
    id: 'team-6',
    title: 'team-6 满编团队 · 分步角色',
    description: '6 角色满编团队中分别负责步骤 1–4 的四个独立角色。',
  }),
  shared: Object.freeze({
    id: 'shared',
    title: '通用角色 · 执行与独立审计',
    description: 'team-3 与 team-6 共用的执行专员与独立审计员。',
  }),
});

export const SIX_STEP_ROLES = Object.freeze([
  Object.freeze({
    id: 'plan',
    group: 'team-3',
    prefix: 'six-plan',
    title: '规划分析（步骤 1–4）',
    shortTitle: '规划分析',
    description: 'team-3 模式下连贯完成【WHAT】/【WHY】/【HOW】/【DIVIDE】四步分析与原子任务拆分（规划者不动手）。',
    matchExamples: Object.freeze(['six-plan', 'six-plan-r2']),
  }),
  Object.freeze({
    id: 'what',
    group: 'team-6',
    prefix: 'six-what',
    title: '第 1 步 · 是什么（WHAT）',
    shortTitle: '是什么',
    description: 'team-6 模式下逐字全量拆解用户输入、字面事实与潜台词。',
    matchExamples: Object.freeze(['six-what', 'six-what-r2']),
  }),
  Object.freeze({
    id: 'why',
    group: 'team-6',
    prefix: 'six-why',
    title: '第 2 步 · 为什么（WHY）',
    shortTitle: '为什么',
    description: 'team-6 模式下研判用户动机、背景与真实意图判据。',
    matchExamples: Object.freeze(['six-why', 'six-why-r2']),
  }),
  Object.freeze({
    id: 'how',
    group: 'team-6',
    prefix: 'six-how',
    title: '第 3 步 · 怎么做（HOW）',
    shortTitle: '怎么做',
    description: 'team-6 模式下制定最优执行方案、完成标准与防误删设计。',
    matchExamples: Object.freeze(['six-how', 'six-how-r2']),
  }),
  Object.freeze({
    id: 'divide',
    group: 'team-6',
    prefix: 'six-divide',
    title: '第 4 步 · 任务划分（DIVIDE）',
    shortTitle: '任务划分',
    description: 'team-6 模式下将方案拆解为极细原子子任务与依赖清单。',
    matchExamples: Object.freeze(['six-divide', 'six-divide-r2']),
  }),
  Object.freeze({
    id: 'execute',
    group: 'shared',
    prefix: 'six-execute',
    title: '第 5 步 · 执行（EXECUTE）',
    shortTitle: '执行',
    description: 'team-3 / team-6 通用：严格按【DIVIDE】子任务清单逐项动手实施与验证。',
    matchExamples: Object.freeze(['six-execute', 'six-execute-r2']),
  }),
  Object.freeze({
    id: 'audit',
    group: 'shared',
    prefix: 'six-audit',
    title: '第 6 步 · 独立审计（AUDIT）',
    shortTitle: '独立审计',
    description: 'team-3 / team-6 通用：按 8 条清单逐项核验实证并把关收工质量。',
    matchExamples: Object.freeze(['six-audit', 'six-audit-r2']),
  }),
]);

export const ROLE_IDS = Object.freeze(SIX_STEP_ROLES.map((r) => r.id));
export const ROLE_GROUPS = ROLE_GROUP_META;

// 与 cordis.patch.yml 严格对齐的 18 个默认安全关键词
export const DEFAULT_SAFETY_KEYWORDS = Object.freeze([
  'permission',
  'config',
  'agent',
  'password',
  'token',
  'secret',
  'key',
  'certificate',
  'root',
  'sudo',
  'admin',
  'firewall',
  'network',
  'database',
  '权限',
  '配置',
  '密钥',
  '证书',
]);

// 全部策略字段白名单（用于情景快照提取与导入导出）
export const POLICY_KEYS = Object.freeze([
  'fallbackToLead',
  'roleModels',
  'defaultTeamMode',
  'roleExtraPrompts',
  'maxRetries',
  'complexityThreshold',
  'extraSafetyKeywords',
  'ignoredSafetyKeywords',
  'auditGateMode',
  'minAuditLength',
  'deleteGuardMode',
  'protectedPaths',
  'customDenyPatterns',
  'customAuditItems',
  'allowWorkspaceOverride',
]);

const ROLE_SET = new Set(ROLE_IDS);
const ROLE_BY_ID = new Map(SIX_STEP_ROLES.map((r) => [r.id, r]));

const VALID_TEAM_MODES = new Set(['team-3', 'team-6', 'auto']);
const VALID_AUDIT_GATE_MODES = new Set(['strict', 'warn']);
const VALID_DELETE_GUARD_MODES = new Set(['ask', 'deny', 'off']);
const ALLOWED_REGEX_FLAGS = ['i', 'm', 'u'];

const ROLE_PATTERN = 'plan|what|why|how|divide|execute|audit';
const STRICT_SIX_NAME_RE = new RegExp(`^six-(${ROLE_PATTERN})(?:$|[-_].+)$`);
const BARE_ROLE_NAME_RE = new RegExp(
  `^(${ROLE_PATTERN})(?:$|[-_](?:r?\\d+|agent|step|worker|v\\d+).*)$`
);
const PROMPT_COMMENT_RE = new RegExp(
  `<!--\\s*six-step-teammate-id:\\s*six-(${ROLE_PATTERN})\\b`,
  'i'
);
const PROMPT_BRACKET_RE = new RegExp(`\\[six-step-(${ROLE_PATTERN})\\]`, 'i');
const PROMPT_BACKTICK_RE = new RegExp(
  `\`six-(${ROLE_PATTERN})(?:[-_][a-z0-9_-]+)?\``,
  'gi'
);
const DESCRIPTION_PREFIX_RE = new RegExp(
  `^six-(${ROLE_PATTERN})(?:$|[\\s\\-_:\\uFF1A(（])`,
  'i'
);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// 多行提示词允许 \n (0x0a) 与 \t (0x09)，仅剥离 NUL 与其他危险控制字符
const MULTILINE_STRIP_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) {
      deepFreeze(v);
    }
  }
  return obj;
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function cleanStringField(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  if (CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

function cleanSoftString(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function cleanMultilinePrompt(raw, maxLen = MAX_EXTRA_PROMPT_LEN) {
  if (typeof raw !== 'string') return '';
  const normalizedNewlines = raw.replace(/\r\n?/g, '\n');
  const stripped = normalizedNewlines.replace(MULTILINE_STRIP_RE, '');
  const trimmed = stripped.trim();
  if (!trimmed) return '';
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function clampInt(raw, min, max, fallback) {
  let num = Number.NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    num = Math.trunc(raw);
  } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    num = Number.parseInt(raw.trim(), 10);
  }
  if (!Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function extractLastSegment(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/^@+/, '').toLowerCase();
  if (!trimmed) return '';
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length === 0) return '';
  return parts[parts.length - 1];
}

function matchNameSegment(raw) {
  const seg = extractLastSegment(raw);
  if (!seg) return null;
  const strict = STRICT_SIX_NAME_RE.exec(seg);
  if (strict) return strict[1];
  const bare = BARE_ROLE_NAME_RE.exec(seg);
  if (bare) return bare[1];
  return null;
}

/**
 * 识别子智能体所属的六步角色类（返回 ROLE_IDS 之一或 null）。
 * 优先级：
 *   P1: name / 目标末段（支持 lead/six-audit-r2、six-plan-r2 等；严防误判 six-planner）
 *   P2: prompt 显式标记（<!-- six-step-teammate-id: six-xxx --> / [six-step-xxx]）或前 400 字符唯一反引号 `six-xxx`
 *   P3: description 前缀（six-xxx 后接结束或空白/连接符/冒号/括号）
 */
export function resolveSixStepRole(args) {
  if (typeof args === 'string') {
    return matchNameSegment(args);
  }
  if (!args || typeof args !== 'object') return null;

  // P1: name 或 send_message 常见目标字段
  const nameCandidates = [args.name, args.to, args.target, args.agent];
  for (const candidate of nameCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const matched = matchNameSegment(candidate);
      if (matched) return matched;
    }
  }

  // P2: prompt 显式标记或前 400 字符唯一反引号标识
  if (typeof args.prompt === 'string' && args.prompt.length > 0) {
    const prompt = args.prompt;
    const commentMatch = PROMPT_COMMENT_RE.exec(prompt);
    if (commentMatch) return commentMatch[1].toLowerCase();

    const bracketMatch = PROMPT_BRACKET_RE.exec(prompt);
    if (bracketMatch) return bracketMatch[1].toLowerCase();

    const head = prompt.slice(0, 400);
    const seen = new Set();
    PROMPT_BACKTICK_RE.lastIndex = 0;
    let m;
    while ((m = PROMPT_BACKTICK_RE.exec(head)) !== null) {
      seen.add(m[1].toLowerCase());
      if (seen.size > 1) break;
    }
    if (seen.size === 1) {
      return seen.values().next().value;
    }
  }

  // P3: description 前缀
  if (typeof args.description === 'string' && args.description.trim()) {
    const descMatch = DESCRIPTION_PREFIX_RE.exec(args.description.trim());
    if (descMatch) return descMatch[1].toLowerCase();
  }

  return null;
}

function normalizeRoute(entry) {
  if (!isPlainObject(entry)) return null;
  const provider = cleanStringField(entry.provider, MAX_ID_LEN);
  const model = cleanStringField(entry.model, MAX_ID_LEN);
  if (!provider || !model) return null;
  const reasoningEffort = cleanStringField(entry.reasoningEffort, MAX_EFFORT_LEN);
  return reasoningEffort
    ? { provider, model, reasoningEffort }
    : { provider, model };
}

function emptyRoleModels() {
  const out = {};
  for (const role of ROLE_IDS) {
    out[role] = null;
  }
  return out;
}

function emptyRoleExtraPrompts() {
  const out = {};
  for (const role of ROLE_IDS) {
    out[role] = '';
  }
  return out;
}

function normalizeKeywordList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= MAX_KEYWORDS) break;
    const kw = cleanStringField(item, MAX_KEYWORD_LEN);
    if (!kw) continue;
    const lower = kw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(kw);
  }
  return out;
}

function normalizeProtectedPaths(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= MAX_PROTECTED_PATHS) break;
    const p = cleanStringField(item, MAX_PROTECTED_PATH_LEN);
    if (!p) continue;
    const key = p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function normalizeFlags(raw) {
  if (raw === undefined || raw === null) return 'i';
  if (typeof raw !== 'string') return 'i';
  const present = new Set();
  for (const ch of raw) {
    if (ALLOWED_REGEX_FLAGS.includes(ch)) {
      present.add(ch);
    }
  }
  return ALLOWED_REGEX_FLAGS.filter((ch) => present.has(ch)).join('');
}

function normalizeCustomDenyPatterns(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_DENY_PATTERNS; i++) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const pattern = typeof entry.pattern === 'string' ? entry.pattern.trim() : '';
    if (!pattern || pattern.length > MAX_DENY_PATTERN_LEN || CONTROL_CHAR_RE.test(pattern)) {
      continue;
    }
    let id = cleanStringField(entry.id, 64);
    if (!id || UNSAFE_KEYS.has(id)) {
      id = `deny-${out.length + 1}`;
    }
    if (seenIds.has(id)) {
      let suffix = 2;
      while (seenIds.has(`${id}-${suffix}`)) suffix++;
      id = `${id}-${suffix}`.slice(0, 64);
    }
    seenIds.add(id);
    const flags = normalizeFlags(entry.flags);
    const reason = cleanSoftString(entry.reason, MAX_DENY_REASON_LEN);
    const enabled = entry.enabled === false ? false : true;
    out.push({ id, pattern, flags, reason, enabled });
  }
  return out;
}

function normalizeCustomAuditItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_CUSTOM_AUDIT_ITEMS; i++) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const id = cleanStringField(entry.id, MAX_AUDIT_ID_LEN);
    const title = cleanSoftString(entry.title, MAX_AUDIT_TITLE_LEN);
    if (!id || !title || UNSAFE_KEYS.has(id)) continue;
    const lowerId = id.toLowerCase();
    if (seenIds.has(lowerId)) continue;
    seenIds.add(lowerId);
    const description = cleanSoftString(entry.description, MAX_AUDIT_DESC_LEN);
    const enabled = entry.enabled === false ? false : true;
    const allowNA = entry.allowNA === true;
    out.push({ id, title, description, enabled, allowNA });
  }
  return out;
}

function normalizePolicyFields(raw) {
  const src = isPlainObject(raw) ? raw : {};

  const fallbackToLead = src.fallbackToLead === false ? false : true;

  const roleModels = emptyRoleModels();
  if (isPlainObject(src.roleModels)) {
    for (const role of ROLE_IDS) {
      if (UNSAFE_KEYS.has(role)) continue;
      if (!Object.prototype.hasOwnProperty.call(src.roleModels, role)) continue;
      roleModels[role] = normalizeRoute(src.roleModels[role]);
    }
  }

  const defaultTeamMode =
    typeof src.defaultTeamMode === 'string' && VALID_TEAM_MODES.has(src.defaultTeamMode.trim())
      ? src.defaultTeamMode.trim()
      : 'team-3';

  const roleExtraPrompts = emptyRoleExtraPrompts();
  if (isPlainObject(src.roleExtraPrompts)) {
    for (const role of ROLE_IDS) {
      if (UNSAFE_KEYS.has(role)) continue;
      if (!Object.prototype.hasOwnProperty.call(src.roleExtraPrompts, role)) continue;
      roleExtraPrompts[role] = cleanMultilinePrompt(src.roleExtraPrompts[role], MAX_EXTRA_PROMPT_LEN);
    }
  }

  const maxRetries = clampInt(src.maxRetries, 1, 5, 3);
  const complexityThreshold = clampInt(src.complexityThreshold, 1, 3, 2);
  const extraSafetyKeywords = normalizeKeywordList(src.extraSafetyKeywords);
  const ignoredSafetyKeywords = normalizeKeywordList(src.ignoredSafetyKeywords);

  const auditGateMode =
    typeof src.auditGateMode === 'string' && VALID_AUDIT_GATE_MODES.has(src.auditGateMode.trim())
      ? src.auditGateMode.trim()
      : 'strict';

  const minAuditLength = clampInt(src.minAuditLength, 4, 30, 8);

  const deleteGuardMode =
    typeof src.deleteGuardMode === 'string' && VALID_DELETE_GUARD_MODES.has(src.deleteGuardMode.trim())
      ? src.deleteGuardMode.trim()
      : 'ask';

  const protectedPaths = normalizeProtectedPaths(src.protectedPaths);
  const customDenyPatterns = normalizeCustomDenyPatterns(src.customDenyPatterns);
  const customAuditItems = normalizeCustomAuditItems(src.customAuditItems);
  const allowWorkspaceOverride = src.allowWorkspaceOverride === false ? false : true;

  return {
    fallbackToLead,
    roleModels,
    defaultTeamMode,
    roleExtraPrompts,
    maxRetries,
    complexityThreshold,
    extraSafetyKeywords,
    ignoredSafetyKeywords,
    auditGateMode,
    minAuditLength,
    deleteGuardMode,
    protectedPaths,
    customDenyPatterns,
    customAuditItems,
    allowWorkspaceOverride,
  };
}

function normalizeTimestamp(raw) {
  if (typeof raw !== 'string') return null;
  const ts = raw.trim();
  if (ts.length > 0 && ts.length <= 64 && !Number.isNaN(Date.parse(ts))) {
    return ts;
  }
  return null;
}

function normalizeUserProfiles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < raw.length && out.length < MAX_PROFILES; i++) {
    const entry = raw[i];
    if (!isPlainObject(entry)) continue;
    const id = cleanStringField(entry.id, MAX_PROFILE_ID_LEN);
    const name = cleanSoftString(entry.name, MAX_PROFILE_NAME_LEN);
    if (!id || !name || UNSAFE_KEYS.has(id) || id.toLowerCase().startsWith('builtin:')) {
      continue;
    }
    const lowerId = id.toLowerCase();
    if (seenIds.has(lowerId)) continue;
    seenIds.add(lowerId);
    const description = cleanSoftString(entry.description, MAX_PROFILE_DESC_LEN);
    const updatedAt = normalizeTimestamp(entry.updatedAt);
    const config = normalizePolicyFields(isPlainObject(entry.config) ? entry.config : {});
    out.push({ id, name, description, updatedAt, config });
  }
  return out;
}

// 3 套只读内置情景模板
export const BUILTIN_PROFILES = deepFreeze([
  {
    id: 'builtin:balanced',
    builtin: true,
    name: '标准平衡·默认',
    description: '默认推荐配置：team-3 三权分立、复杂度阈值 2 条、严格独立审计（≥8 字）、删除双闸 ask 确认、允许项目级 .six-step.json 安全覆写。',
    config: normalizePolicyFields({
      fallbackToLead: true,
      defaultTeamMode: 'team-3',
      maxRetries: 3,
      complexityThreshold: 2,
      auditGateMode: 'strict',
      minAuditLength: 8,
      deleteGuardMode: 'ask',
      allowWorkspaceOverride: true,
    }),
  },
  {
    id: 'builtin:strict-prod',
    builtin: true,
    name: '高安生产守护',
    description: '高风险生产与核心仓库专用：team-6 满编、阈值 1 条即升级、删除操作一律硬拦截（deny）、保护 .git/.env/锁文件、要求 ≥16 字实证并附加回滚核验审计项。',
    config: normalizePolicyFields({
      fallbackToLead: false,
      defaultTeamMode: 'team-6',
      maxRetries: 4,
      complexityThreshold: 1,
      extraSafetyKeywords: ['deploy', 'production', 'prod', 'drop', 'migrate', '发布', '生产'],
      ignoredSafetyKeywords: [],
      auditGateMode: 'strict',
      minAuditLength: 16,
      deleteGuardMode: 'deny',
      protectedPaths: ['.git', '.env', 'package-lock.json', 'pnpm-lock.yaml'],
      customDenyPatterns: [],
      customAuditItems: [
        {
          id: 'rollback-plan',
          title: '回滚与变更影响核验',
          description: '核验高危或生产相关变更是否已具备可验证的回滚方案与影响面检查。',
          enabled: true,
          allowNA: true,
        },
      ],
      allowWorkspaceOverride: true,
    }),
  },
  {
    id: 'builtin:fast-dev',
    builtin: true,
    name: '轻量极速开发',
    description: '高频本地原型与探索场景：team-3 团队、复杂度阈值 3 条、2 轮快速熔断、审计门禁 warn 告警放行（≥4 字）、保护 .git 目录。',
    config: normalizePolicyFields({
      fallbackToLead: true,
      defaultTeamMode: 'team-3',
      maxRetries: 2,
      complexityThreshold: 3,
      extraSafetyKeywords: [],
      ignoredSafetyKeywords: [],
      auditGateMode: 'warn',
      minAuditLength: 4,
      deleteGuardMode: 'ask',
      protectedPaths: ['.git'],
      customDenyPatterns: [],
      customAuditItems: [],
      allowWorkspaceOverride: true,
    }),
  },
]);

const BUILTIN_PROFILE_BY_ID = new Map(BUILTIN_PROFILES.map((p) => [p.id, p]));

/**
 * 归一化配置对象，确保结构稳定、无原型污染、无超长/非法字段，同时 100% 向后兼容旧配置。
 */
export function normalizeSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const policy = normalizePolicyFields(src);
  const profiles = normalizeUserProfiles(src.profiles);
  const activeCandidate = cleanStringField(src.activeProfileId, MAX_PROFILE_ID_LEN);
  const activeProfileId =
    activeCandidate && !UNSAFE_KEYS.has(activeCandidate)
      ? activeCandidate
      : 'builtin:balanced';
  const updatedAt = normalizeTimestamp(src.updatedAt);

  return {
    version: SETTINGS_VERSION,
    ...policy,
    activeProfileId,
    profiles,
    updatedAt,
  };
}

function clonePolicy(p) {
  const roleModels = {};
  const roleExtraPrompts = {};
  for (const role of ROLE_IDS) {
    const route = p.roleModels[role];
    roleModels[role] = route ? { ...route } : null;
    roleExtraPrompts[role] = String(p.roleExtraPrompts[role] || '');
  }
  return {
    fallbackToLead: Boolean(p.fallbackToLead),
    roleModels,
    defaultTeamMode: p.defaultTeamMode,
    roleExtraPrompts,
    maxRetries: p.maxRetries,
    complexityThreshold: p.complexityThreshold,
    extraSafetyKeywords: [...p.extraSafetyKeywords],
    ignoredSafetyKeywords: [...p.ignoredSafetyKeywords],
    auditGateMode: p.auditGateMode,
    minAuditLength: p.minAuditLength,
    deleteGuardMode: p.deleteGuardMode,
    protectedPaths: [...p.protectedPaths],
    customDenyPatterns: p.customDenyPatterns.map((x) => ({ ...x })),
    customAuditItems: p.customAuditItems.map((x) => ({ ...x })),
    allowWorkspaceOverride: Boolean(p.allowWorkspaceOverride),
  };
}

function cloneSettings(s) {
  return {
    version: s.version,
    ...clonePolicy(s),
    activeProfileId: s.activeProfileId,
    profiles: (s.profiles || []).map((prof) => ({
      id: prof.id,
      name: prof.name,
      description: prof.description,
      updatedAt: prof.updatedAt,
      config: clonePolicy(prof.config),
    })),
    updatedAt: s.updatedAt,
  };
}

/**
 * 提取全部策略字段（深拷贝），供情景保存或导入导出使用。
 */
export function extractPolicyConfig(settings) {
  const normalized = normalizeSettings(settings);
  return clonePolicy(normalized);
}

/**
 * 套用内置或自定义情景到当前配置。
 * @param {object} settings 当前配置
 * @param {string} profileId 目标情景 ID
 * @param {{ preserveRoleModels?: boolean }} [options]
 */
export function applyProfileToSettings(settings, profileId, options = {}) {
  const current = normalizeSettings(settings);
  const pid = cleanStringField(profileId, MAX_PROFILE_ID_LEN);
  if (!pid) {
    const err = new Error('profileId 不能为空');
    err.code = 'INVALID_PROFILE_ID';
    throw err;
  }

  let target = BUILTIN_PROFILE_BY_ID.get(pid) || null;
  if (!target) {
    target = current.profiles.find((p) => p.id === pid) || null;
  }
  if (!target) {
    const err = new Error(`未找到情景模板: ${pid}`);
    err.code = 'PROFILE_NOT_FOUND';
    throw err;
  }

  const preserveRoleModels = options?.preserveRoleModels !== false;
  const nextPolicy = clonePolicy(target.config);
  if (preserveRoleModels) {
    nextPolicy.roleModels = clonePolicy(current).roleModels;
  }

  return normalizeSettings({
    ...current,
    ...nextPolicy,
    activeProfileId: target.id,
    profiles: current.profiles,
  });
}

function makeProfileSlug(name) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const rand = randomBytes(3).toString('hex');
  return `user:${ascii || 'profile'}-${rand}`;
}

/**
 * 新建或覆盖保存用户自定义情景。
 */
export function saveUserProfile(settings, profileInput) {
  const current = normalizeSettings(settings);
  if (!isPlainObject(profileInput)) {
    const err = new Error('profile 参数必须是对象');
    err.code = 'INVALID_PROFILE';
    throw err;
  }

  const name = cleanSoftString(profileInput.name, MAX_PROFILE_NAME_LEN);
  if (!name) {
    const err = new Error('情景名称不能为空');
    err.code = 'INVALID_PROFILE_NAME';
    throw err;
  }

  let id = cleanStringField(profileInput.id, MAX_PROFILE_ID_LEN);
  if (id && id.toLowerCase().startsWith('builtin:')) {
    const err = new Error('不允许覆盖或冒用 builtin: 内置情景 ID');
    err.code = 'BUILTIN_PROFILE_READONLY';
    throw err;
  }
  if (id && UNSAFE_KEYS.has(id)) {
    const err = new Error('非法情景 ID');
    err.code = 'INVALID_PROFILE_ID';
    throw err;
  }
  if (!id) {
    id = makeProfileSlug(name);
  }

  const description = cleanSoftString(profileInput.description, MAX_PROFILE_DESC_LEN);
  const config = normalizePolicyFields(
    isPlainObject(profileInput.config) ? profileInput.config : current
  );
  const profile = {
    id,
    name,
    description,
    updatedAt: new Date().toISOString(),
    config,
  };

  const nextProfiles = current.profiles.map((p) => ({
    ...p,
    config: clonePolicy(p.config),
  }));
  const existingIdx = nextProfiles.findIndex((p) => p.id === id);
  if (existingIdx >= 0) {
    nextProfiles[existingIdx] = profile;
  } else {
    if (nextProfiles.length >= MAX_PROFILES) {
      const err = new Error(`自定义情景已达上限（最多 ${MAX_PROFILES} 套）`);
      err.code = 'PROFILE_LIMIT';
      throw err;
    }
    nextProfiles.push(profile);
  }

  const updatedSettings = normalizeSettings({
    ...current,
    profiles: nextProfiles,
  });
  return {
    settings: updatedSettings,
    profile: updatedSettings.profiles.find((p) => p.id === id),
  };
}

/**
 * 删除用户自定义情景（严禁删除内置模板）。
 */
export function deleteUserProfile(settings, profileId) {
  const current = normalizeSettings(settings);
  const pid = cleanStringField(profileId, MAX_PROFILE_ID_LEN);
  if (!pid) {
    const err = new Error('profileId 不能为空');
    err.code = 'INVALID_PROFILE_ID';
    throw err;
  }
  if (pid.toLowerCase().startsWith('builtin:') || BUILTIN_PROFILE_BY_ID.has(pid)) {
    const err = new Error('内置情景模板为只读项，不可删除');
    err.code = 'BUILTIN_PROFILE_READONLY';
    throw err;
  }
  const exists = current.profiles.some((p) => p.id === pid);
  if (!exists) {
    const err = new Error(`未找到可删除的自定义情景: ${pid}`);
    err.code = 'PROFILE_NOT_FOUND';
    throw err;
  }
  const remaining = current.profiles.filter((p) => p.id !== pid);
  const nextActive = current.activeProfileId === pid ? 'builtin:balanced' : current.activeProfileId;
  return normalizeSettings({
    ...current,
    activeProfileId: nextActive,
    profiles: remaining,
  });
}

/**
 * 导出当前完整设置 JSON 载荷。
 */
export function exportSettingsPayload(settings) {
  return {
    format: 'six-step-settings-export',
    version: SETTINGS_VERSION,
    exportedAt: new Date().toISOString(),
    settings: normalizeSettings(settings),
  };
}

/**
 * 导入 JSON 载荷到当前设置（支持 replace 完整替换 / policy-only 仅导入策略保留现有角色模型与情景）。
 */
export function importSettingsPayload(currentSettings, payload, options = {}) {
  const current = normalizeSettings(currentSettings);
  const mode = options?.mode === 'policy-only' ? 'policy-only' : 'replace';

  let parsed = payload;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      const err = new Error('导入内容不是合法 JSON');
      err.code = 'INVALID_JSON';
      throw err;
    }
  }
  if (!isPlainObject(parsed)) {
    const err = new Error('导入数据必须是 JSON 对象');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }

  let candidate = parsed;
  if (parsed.format === 'six-step-settings-export' || isPlainObject(parsed.settings)) {
    if (!isPlainObject(parsed.settings)) {
      const err = new Error('导出包缺少有效的 settings 对象');
      err.code = 'INVALID_PAYLOAD';
      throw err;
    }
    candidate = parsed.settings;
  }

  const hasKnownKey =
    POLICY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(candidate, k)) ||
    Object.prototype.hasOwnProperty.call(candidate, 'profiles') ||
    Object.prototype.hasOwnProperty.call(candidate, 'activeProfileId');
  if (!hasKnownKey) {
    const err = new Error('导入对象中未发现任何受支持的六步思考配置字段');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }

  if (mode === 'replace') {
    return normalizeSettings(candidate);
  }

  // policy-only：仅导入策略字段，保留现有 roleModels、profiles 与 activeProfileId
  const incomingPolicy = normalizePolicyFields(candidate);
  const merged = {
    ...current,
    ...incomingPolicy,
    roleModels: clonePolicy(current).roleModels,
    profiles: current.profiles,
    activeProfileId: current.activeProfileId,
  };
  return normalizeSettings(merged);
}

/**
 * 查询某角色的已配置模型路由；未配置（默认跟随 Lead）返回 null。
 */
export function getRoleModel(settings, role) {
  if (typeof role !== 'string' || !ROLE_SET.has(role) || UNSAFE_KEYS.has(role)) {
    return null;
  }
  const map = settings && typeof settings === 'object' ? settings.roleModels : null;
  if (!map || typeof map !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(map, role)) return null;
  return normalizeRoute(map[role]);
}

/**
 * 生成面向顶层 Lead 的角色模型路由运行时摘要（供 systemPrompt.context 注入）。
 */
export function formatRoleModelPromptSummary(settings) {
  const normalized = normalizeSettings(settings);
  const configuredLines = [];
  for (const role of ROLE_IDS) {
    const route = normalized.roleModels[role];
    if (!route) continue;
    const meta = ROLE_BY_ID.get(role);
    const effortPart = route.reasoningEffort ? `（推理强度: ${route.reasoningEffort}）` : '';
    configuredLines.push(
      `- ${meta.prefix}（${meta.shortTitle}）：${route.provider}/${route.model}${effortPart}`
    );
  }

  const fallbackNote = normalized.fallbackToLead
    ? '所选模型不可用时自动回退至主会话（Lead）模型'
    : '所选模型不可用时严格报错提示（不自动回退）';

  if (configuredLines.length === 0) {
    return [
      '【六步思考 · 子智能体模型路由（实时生效）】',
      '当前所有 7 类六步角色均配置为「跟随主会话（Lead）模型」。',
      '派发 subagent / subagent_fork 时请直接省略 provider / model / reasoning_effort（除非主人明确临时指定），由 six-step-guard 在运行时自动保证跟随 Lead 主会话模型；切勿自行切换至其他快模型。',
    ].join('\n');
  }

  return [
    '【六步思考 · 子智能体模型路由（实时生效）】',
    '以下六步角色已在「设置 → 六步思考」指定专用模型，由 six-step-guard 在运行时自动落地（其余未列出角色默认跟随 Lead 主会话模型）：',
    ...configuredLines,
    `回退策略：${fallbackNote}。`,
    '派发 subagent / subagent_fork 时请直接省略 provider / model / reasoning_effort，无需手动覆盖，也不要擅自切换快模型。',
  ].join('\n');
}

/**
 * 默认配置文件路径：
 *   1. SIX_STEP_SETTINGS_PATH
 *   2. join(DSH_HOME, 'six-step-settings.json')
 *   3. join(homedir(), '.dsh', 'six-step-settings.json')
 */
export function defaultSettingsPath() {
  const explicit = cleanStringField(process.env.SIX_STEP_SETTINGS_PATH, 1024);
  if (explicit) return resolve(explicit);
  const dshHome = cleanStringField(process.env.DSH_HOME, 1024);
  if (dshHome) return join(resolve(dshHome), 'six-step-settings.json');
  return join(homedir(), '.dsh', 'six-step-settings.json');
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // fallback busy wait for tiny backoff (< 50ms)
    }
  }
}

function renameWithRetry(src, dest) {
  let lastError;
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt++) {
    try {
      renameSync(src, dest);
      return;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || attempt === RENAME_MAX_ATTEMPTS - 1) {
        throw error;
      }
      sleepSync(15 * (attempt + 1));
    }
  }
  throw lastError;
}

export class SixStepSettingsStore {
  constructor(filePath) {
    this.path = resolve(filePath || defaultSettingsPath());
    this._cache = null;
    this._explicitKeys = new Set();
    this._mtimeMs = -1;
    this._size = -1;
    this._lastReadAt = 0;
  }

  invalidate() {
    this._cache = null;
    this._explicitKeys = new Set();
    this._mtimeMs = -1;
    this._size = -1;
    this._lastReadAt = 0;
  }

  hasExplicitKey(key) {
    this.read();
    return this._explicitKeys.has(key);
  }

  read() {
    let st;
    try {
      st = statSync(this.path);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        const defaults = normalizeSettings(null);
        this._cache = defaults;
        this._explicitKeys = new Set();
        this._mtimeMs = -1;
        this._size = -1;
        this._lastReadAt = Date.now();
        return cloneSettings(defaults);
      }
      return normalizeSettings(null);
    }

    const now = Date.now();
    const racy =
      Math.abs(now - st.mtimeMs) <= RACY_STAT_MS ||
      Math.abs(this._lastReadAt - st.mtimeMs) <= RACY_STAT_MS;

    if (
      this._cache !== null &&
      !racy &&
      st.mtimeMs === this._mtimeMs &&
      st.size === this._size
    ) {
      return cloneSettings(this._cache);
    }

    try {
      const text = readFileSync(this.path, 'utf8');
      const parsed = JSON.parse(text);
      const explicitKeys = new Set();
      if (isPlainObject(parsed)) {
        for (const k of Object.keys(parsed)) {
          if (!UNSAFE_KEYS.has(k)) explicitKeys.add(k);
        }
      }
      const normalized = normalizeSettings(parsed);
      this._cache = normalized;
      this._explicitKeys = explicitKeys;
      this._mtimeMs = st.mtimeMs;
      this._size = st.size;
      this._lastReadAt = Date.now();
      return cloneSettings(normalized);
    } catch {
      this._explicitKeys = new Set();
      return normalizeSettings(null);
    }
  }

  write(nextRaw) {
    const base = isPlainObject(nextRaw) ? nextRaw : {};
    const normalized = normalizeSettings({
      ...base,
      updatedAt: new Date().toISOString(),
    });
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const tmpName = `.${basename(this.path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = join(dir, tmpName);
    const payload = JSON.stringify(normalized, null, 2) + '\n';

    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      renameWithRetry(tmpPath, this.path);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw error;
    }

    try {
      const st = statSync(this.path);
      this._cache = normalized;
      this._explicitKeys = new Set(Object.keys(normalized));
      this._mtimeMs = st.mtimeMs;
      this._size = st.size;
      this._lastReadAt = Date.now();
    } catch {
      this.invalidate();
    }

    return cloneSettings(normalized);
  }

  reset() {
    return this.write(normalizeSettings(null));
  }
}
