// 六步思考 · 路由与守卫诊断环形日志存储（v1.5.0）
// 纯 Node 内置模块（零外部 npm 依赖）；仅记录脱敏后的结构化诊断事件，严禁保存 prompt 正文或密钥。
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { defaultSettingsPath } from './settings-store.js';

export const MAX_DIAGNOSTIC_ENTRIES = 50;

const DIAGNOSTICS_VERSION = 1;
const RACY_STAT_MS = 100;
const RENAME_MAX_ATTEMPTS = 5;

const ALLOWED_KINDS = new Set(['route', 'guard', 'audit', 'workspace', 'system']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AKIA)[-_A-Za-z0-9]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi,
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|token)\s*[:=]\s*(['"]?)[^\s'",;]{4,}\2/gi,
];

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function cleanSingleLine(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function redactDetail(raw, maxLen = 240) {
  let text = cleanSingleLine(raw, maxLen * 2);
  if (!text) return '';
  for (const re of SECRET_PATTERNS) {
    text = text.replace(re, (match, keyName) => {
      if (keyName) return `${keyName}=[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function normalizeTs(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 64 && !Number.isNaN(Date.parse(trimmed))) {
      return trimmed;
    }
  }
  return new Date().toISOString();
}

/**
 * 严格白名单清洗诊断条目，确保不落盘 prompt 正文、密钥或未知字段。
 */
export function sanitizeDiagnosticEntry(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const id = cleanSingleLine(src.id, 64) || randomBytes(6).toString('hex');
  const ts = normalizeTs(src.ts);
  const rawKind = cleanSingleLine(src.kind, 32).toLowerCase();
  const kind = ALLOWED_KINDS.has(rawKind) ? rawKind : 'system';

  return {
    id,
    ts,
    kind,
    tool: cleanSingleLine(src.tool, 64),
    role: cleanSingleLine(src.role, 32),
    subagentName: cleanSingleLine(src.subagentName, 120),
    outcome: cleanSingleLine(src.outcome, 64),
    source: cleanSingleLine(src.source, 64),
    provider: cleanSingleLine(src.provider, 120),
    model: cleanSingleLine(src.model, 120),
    reasoningEffort: cleanSingleLine(src.reasoningEffort, 64),
    fallback: Boolean(src.fallback),
    injectedPrompt: Boolean(src.injectedPrompt),
    workspaceApplied: Boolean(src.workspaceApplied),
    detail: redactDetail(src.detail, 240),
  };
}

/**
 * 默认诊断日志路径：
 *   1. SIX_STEP_DIAGNOSTICS_PATH
 *   2. 与 settingsPath 同目录下的 six-step-diagnostics.json
 */
export function defaultDiagnosticsPath(settingsPath) {
  const explicit = cleanSingleLine(process.env.SIX_STEP_DIAGNOSTICS_PATH, 1024);
  if (explicit) return resolve(explicit);
  const baseSettings =
    typeof settingsPath === 'string' && settingsPath.trim()
      ? resolve(settingsPath.trim())
      : defaultSettingsPath();
  return join(dirname(baseSettings), 'six-step-diagnostics.json');
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // tiny backoff fallback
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

function cloneEntries(entries) {
  return entries.map((e) => ({ ...e }));
}

export class SixStepDiagnosticsStore {
  constructor(filePath) {
    this.path = resolve(filePath || defaultDiagnosticsPath());
    this._cache = null;
    this._mtimeMs = -1;
    this._size = -1;
    this._lastReadAt = 0;
  }

  invalidate() {
    this._cache = null;
    this._mtimeMs = -1;
    this._size = -1;
    this._lastReadAt = 0;
  }

  read() {
    let st;
    try {
      st = statSync(this.path);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this._cache = [];
        this._mtimeMs = -1;
        this._size = -1;
        this._lastReadAt = Date.now();
        return [];
      }
      return [];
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
      return cloneEntries(this._cache);
    }

    try {
      const text = readFileSync(this.path, 'utf8');
      const parsed = JSON.parse(text);
      const rawList = Array.isArray(parsed)
        ? parsed
        : (isPlainObject(parsed) && Array.isArray(parsed.entries) ? parsed.entries : []);
      const cleaned = rawList
        .slice(-MAX_DIAGNOSTIC_ENTRIES)
        .map((item) => sanitizeDiagnosticEntry(item));
      this._cache = cleaned;
      this._mtimeMs = st.mtimeMs;
      this._size = st.size;
      this._lastReadAt = Date.now();
      return cloneEntries(cleaned);
    } catch {
      return [];
    }
  }

  _writeAtomic(entries) {
    const trimmed = entries.slice(-MAX_DIAGNOSTIC_ENTRIES);
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true });
    const tmpName = `.${basename(this.path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = join(dir, tmpName);
    const payload =
      JSON.stringify({ version: DIAGNOSTICS_VERSION, entries: trimmed }, null, 2) + '\n';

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
      this._cache = trimmed;
      this._mtimeMs = st.mtimeMs;
      this._size = st.size;
      this._lastReadAt = Date.now();
    } catch {
      this.invalidate();
    }
  }

  append(entry) {
    const sanitized = sanitizeDiagnosticEntry(entry);
    try {
      const current = this.read();
      current.push(sanitized);
      const trimmed = current.slice(-MAX_DIAGNOSTIC_ENTRIES);
      this._writeAtomic(trimmed);
      return { ...sanitized };
    } catch {
      // 诊断写入失败静默容错，绝不拖垮主执行链路
      return null;
    }
  }

  clear() {
    try {
      this._writeAtomic([]);
      return true;
    } catch {
      return false;
    }
  }
}
