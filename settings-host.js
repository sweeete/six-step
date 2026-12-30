// 六步思考 · Profile 顶层单例 Host 设置服务（v1.5.0）
// 仅在 webServer 可用时挂载精确路由 /six-step-settings-api（auth: 'required'），
// 绝不向普通会话注册任何工具、系统提示词或 Agent 钩子，保持非六步会话零干扰。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_PROFILES,
  DEFAULT_SAFETY_KEYWORDS,
  ROLE_GROUPS,
  ROLE_IDS,
  SIX_STEP_ROLES,
  SixStepSettingsStore,
  applyProfileToSettings,
  deleteUserProfile,
  getRoleModel,
  importSettingsPayload,
  normalizeSettings,
  saveUserProfile,
} from './settings-store.js';
import {
  SixStepDiagnosticsStore,
  defaultDiagnosticsPath,
} from './diagnostics-store.js';
import {
  WorkspaceConfigLoader,
  mergeWorkspaceSettings,
  validateAllCustomDenyPatterns,
} from './policy-engine.js';

export const name = 'six-step-settings-host';
export const inject = [];

export const API_PATH = '/six-step-settings-api';
export const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH_TEST_MODELS = 14;
const DEFAULT_TEST_TIMEOUT_MS = 8000;

const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    return String(pkg?.version || '1.5.0').trim() || '1.5.0';
  } catch {
    return '1.5.0';
  }
})();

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

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function normalizeReasoning(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.efforts)) return undefined;
  const efforts = [];
  const seen = new Set();
  for (const e of raw.efforts) {
    if (!e || typeof e !== 'object') continue;
    const id = typeof e.id === 'string' ? e.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof e.name === 'string' && e.name.trim() ? e.name.trim() : id;
    const desc = typeof e.description === 'string' && e.description.trim() ? e.description.trim() : undefined;
    efforts.push(desc ? { id, name: label, description: desc } : { id, name: label });
  }
  if (efforts.length === 0) return undefined;
  const defaultEffort =
    typeof raw.defaultEffort === 'string' && raw.defaultEffort.trim()
      ? raw.defaultEffort.trim()
      : undefined;
  return defaultEffort ? { efforts, defaultEffort } : { efforts };
}

function readGlobalSubagentInfo(ctx) {
  try {
    const svc = (typeof ctx?.get === 'function' ? ctx.get('subagentModelSelection') : undefined)
      ?? ctx?.subagentModelSelection;
    if (!svc || typeof svc.defaultRoute !== 'function') {
      return { defaultRoute: null };
    }
    const route = svc.defaultRoute();
    if (route && typeof route === 'object' && typeof route.provider === 'string' && typeof route.model === 'string') {
      const provider = route.provider.trim();
      const model = route.model.trim();
      if (provider && model) {
        return { defaultRoute: { provider, model } };
      }
    }
    return { defaultRoute: null };
  } catch {
    return { defaultRoute: null };
  }
}

/**
 * 枚举当前 Host LLM 服务中所有可用 Provider 与模型（含可选推理强度元数据），
 * 单 Provider / 单模型异常严格隔离到 failures，绝不拖垮全局目录。
 */
export async function collectAvailableModels(ctx, settings = null) {
  const groups = [];
  const models = [];
  const failures = [];
  const failedProviders = new Set();
  const availableKeys = new Set();

  const llm = (typeof ctx?.get === 'function' ? ctx.get('llm') : undefined) ?? ctx?.llm;
  if (llm && typeof llm.listProviders === 'function') {
    let rawProviders = [];
    try {
      const res = await llm.listProviders();
      if (Array.isArray(res)) rawProviders = res;
    } catch (error) {
      failures.push({
        provider: '*',
        message: error instanceof Error ? error.message : String(error),
      });
    }

    for (const entry of rawProviders) {
      const pid = typeof entry === 'string' ? entry.trim() : String(entry?.id ?? '').trim();
      if (!pid) continue;
      const pname =
        typeof entry === 'string'
          ? pid
          : String(entry?.name ?? pid).trim() || pid;

      let rawModels = [];
      try {
        if (typeof llm.listModels === 'function') {
          const listed = await llm.listModels(pid);
          if (Array.isArray(listed)) rawModels = listed;
        }
      } catch (error) {
        failedProviders.add(pid);
        failures.push({
          provider: pid,
          name: pname,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      const groupModels = [];
      const seenInProvider = new Set();

      for (const m of rawModels) {
        const mid =
          typeof m === 'string'
            ? m.trim()
            : String(m?.id ?? m?.model ?? '').trim();
        if (!mid || seenInProvider.has(mid)) continue;
        seenInProvider.add(mid);

        const mname =
          typeof m === 'string'
            ? mid
            : String(m?.name ?? mid).trim() || mid;
        const mdesc =
          typeof m === 'object' && m && typeof m.description === 'string' && m.description.trim()
            ? m.description.trim()
            : undefined;

        let reasoning = typeof m === 'object' && m ? normalizeReasoning(m.reasoning) : undefined;
        if (!reasoning && typeof llm.resolveModelInfo === 'function') {
          try {
            const resolved = await llm.resolveModelInfo(pid, mid);
            if (resolved && typeof resolved === 'object') {
              reasoning = normalizeReasoning(resolved.reasoning);
            }
          } catch {
            // 单模型 resolveModelInfo 失败不影响模型列表展示
          }
        }

        const item = {
          provider: pid,
          providerName: pname,
          id: mid,
          name: mname,
          ...(mdesc ? { description: mdesc } : {}),
          ...(reasoning ? { reasoning } : {}),
        };
        groupModels.push(item);
        models.push(item);
        availableKeys.add(`${pid}\0${mid}`);
      }

      if (groupModels.length > 0) {
        groups.push({ id: pid, name: pname, models: groupModels });
      }
    }
  }

  const normalizedSettings = settings ? normalizeSettings(settings) : null;
  const roleAvailability = {};
  if (normalizedSettings) {
    for (const role of ROLE_IDS) {
      const route = getRoleModel(normalizedSettings, role);
      if (!route) continue;
      const key = `${route.provider}\0${route.model}`;
      roleAvailability[role] = {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
        available: availableKeys.has(key),
        providerFailed: failedProviders.has(route.provider),
      };
    }
  }

  return {
    groups,
    models,
    failures,
    roleAvailability,
    availableCount: models.length,
  };
}

/**
 * 零 Token 消耗探测指定模型的可用性与调用配置（带 AbortController 超时保护）。
 */
export async function testModelAvailability(ctx, route, timeoutMs = DEFAULT_TEST_TIMEOUT_MS) {
  const start = Date.now();
  const provider = typeof route?.provider === 'string' ? route.provider.trim() : '';
  const model = typeof route?.model === 'string' ? route.model.trim() : '';
  const reasoningEffort =
    typeof route?.reasoningEffort === 'string' ? route.reasoningEffort.trim() : '';

  if (!provider || !model) {
    return {
      ok: false,
      status: 'error',
      provider,
      model,
      resolvedModel: null,
      reasoningEffort,
      inCatalog: false,
      efforts: [],
      defaultEffort: null,
      latencyMs: Date.now() - start,
      code: 'INVALID_PARAMS',
      message: 'provider 与 model 均为必填项',
    };
  }

  const llm = (typeof ctx?.get === 'function' ? ctx.get('llm') : undefined) ?? ctx?.llm;
  if (!llm) {
    return {
      ok: false,
      status: 'error',
      provider,
      model,
      resolvedModel: null,
      reasoningEffort,
      inCatalog: false,
      efforts: [],
      defaultEffort: null,
      latencyMs: Date.now() - start,
      code: 'NO_LLM_SERVICE',
      message: 'Host LLM 服务当前不可用',
    };
  }

  const safeTimeout =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(30000, Math.max(200, Math.trunc(Number(timeoutMs))))
      : DEFAULT_TEST_TIMEOUT_MS;

  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error('model availability check timed out'));
  }, safeTimeout);

  const raceWithTimeout = (promise) =>
    new Promise((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const err = new Error(`模型探测超时（>${safeTimeout}ms）`);
        err.code = 'TIMEOUT';
        rejectPromise(err);
      };
      if (ac.signal.aborted) {
        onAbort();
        return;
      }
      ac.signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (val) => {
          ac.signal.removeEventListener('abort', onAbort);
          resolvePromise(val);
        },
        (err) => {
          ac.signal.removeEventListener('abort', onAbort);
          rejectPromise(err);
        }
      );
    });

  try {
    let inCatalog = null;
    if (typeof llm.isModelInCatalog === 'function') {
      try {
        inCatalog = Boolean(await raceWithTimeout(llm.isModelInCatalog(provider, model)));
      } catch (err) {
        if (timedOut || err?.code === 'TIMEOUT') throw err;
        inCatalog = null;
      }
    }

    let efforts = [];
    let defaultEffort = null;
    let infoResolvedModel = null;
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        const info = await raceWithTimeout(llm.resolveModelInfo(provider, model, ac.signal));
        if (info && typeof info === 'object') {
          infoResolvedModel = typeof info.id === 'string' ? info.id : (typeof info.model === 'string' ? info.model : null);
          const norm = normalizeReasoning(info.reasoning);
          if (norm) {
            efforts = norm.efforts;
            defaultEffort = norm.defaultEffort || null;
          }
        }
      } catch (err) {
        if (timedOut || err?.code === 'TIMEOUT') throw err;
      }
    }

    let resolvedModel = infoResolvedModel || model;
    let callConfigOk = false;
    if (typeof llm.resolveCallConfig === 'function') {
      const callArgs = {
        provider,
        model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
      const cfg = await raceWithTimeout(llm.resolveCallConfig(callArgs, ac.signal));
      if (!cfg || typeof cfg !== 'object') {
        return {
          ok: false,
          status: 'error',
          provider,
          model,
          resolvedModel: null,
          reasoningEffort,
          inCatalog,
          efforts,
          defaultEffort,
          latencyMs: Date.now() - start,
          code: 'EMPTY_CALL_CONFIG',
          message: 'resolveCallConfig 返回空配置，模型当前不可调用',
        };
      }
      callConfigOk = true;
      if (typeof cfg.model === 'string' && cfg.model.trim()) {
        resolvedModel = cfg.model.trim();
      } else if (typeof cfg.modelId === 'string' && cfg.modelId.trim()) {
        resolvedModel = cfg.modelId.trim();
      }
    }

    // 如果既没有 resolveCallConfig 又不在目录里，查 listModels 兜底
    if (!callConfigOk && inCatalog === null && typeof llm.listModels === 'function') {
      try {
        const list = await raceWithTimeout(llm.listModels(provider));
        if (Array.isArray(list)) {
          inCatalog = list.some((m) => {
            const id = typeof m === 'string' ? m.trim() : String(m?.id ?? m?.model ?? '').trim();
            return id === model;
          });
        }
      } catch (err) {
        if (timedOut || err?.code === 'TIMEOUT') throw err;
        return {
          ok: false,
          status: 'error',
          provider,
          model,
          resolvedModel: null,
          reasoningEffort,
          inCatalog: false,
          efforts,
          defaultEffort,
          latencyMs: Date.now() - start,
          code: err?.code || 'PROVIDER_ERROR',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (!callConfigOk && inCatalog === false) {
      return {
        ok: false,
        status: 'error',
        provider,
        model,
        resolvedModel: null,
        reasoningEffort,
        inCatalog: false,
        efforts,
        defaultEffort,
        latencyMs: Date.now() - start,
        code: 'NOT_IN_CATALOG',
        message: `模型 ${provider}/${model} 不在当前可用目录中`,
      };
    }

    // 校验指定推理强度是否在声明列表中
    const effortMismatch =
      Boolean(reasoningEffort) &&
      efforts.length > 0 &&
      !efforts.some((e) => e.id === reasoningEffort);

    if (effortMismatch) {
      return {
        ok: true,
        status: 'warn',
        provider,
        model,
        resolvedModel,
        reasoningEffort,
        inCatalog,
        efforts,
        defaultEffort,
        latencyMs: Date.now() - start,
        code: 'EFFORT_UNLISTED',
        message: `模型可用，但指定推理强度 "${reasoningEffort}" 未在声明列表（${efforts.map((e) => e.id).join('/')}）中`,
      };
    }

    if (inCatalog === false) {
      return {
        ok: true,
        status: 'warn',
        provider,
        model,
        resolvedModel,
        reasoningEffort,
        inCatalog: false,
        efforts,
        defaultEffort,
        latencyMs: Date.now() - start,
        code: 'NOT_IN_CATALOG_BUT_RESOLVABLE',
        message: '调用配置可解析，但模型未出现在当前目录列表中（可能是自定义/隐藏模型）',
      };
    }

    return {
      ok: true,
      status: 'ok',
      provider,
      model,
      resolvedModel,
      reasoningEffort,
      inCatalog,
      efforts,
      defaultEffort,
      latencyMs: Date.now() - start,
      message: '模型可用（零 Token 配置探测通过）',
    };
  } catch (error) {
    const code = timedOut
      ? 'TIMEOUT'
      : (error && typeof error === 'object' && typeof error.code === 'string'
          ? error.code
          : 'RESOLVE_FAILED');
    return {
      ok: false,
      status: 'error',
      provider,
      model,
      resolvedModel: null,
      reasoningEffort,
      inCatalog: false,
      efforts: [],
      defaultEffort: null,
      latencyMs: Date.now() - start,
      code,
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 同源 Origin CSRF 校验：
 * - 若携带 `sec-fetch-site: cross-site`，直接拒绝；
 * - 若携带 `origin` 头，必须解析为合法 URL 且 host 与请求 `host` 头完全匹配（大小写不敏感）。
 */
export function isSameOriginRequest(req) {
  const headers = req?.headers || {};
  const secFetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const rawOrigin = headers.origin ?? headers.Origin;
  if (rawOrigin === undefined || rawOrigin === null || rawOrigin === '') {
    return true;
  }
  const originStr = String(Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin).trim();
  if (!originStr || originStr.toLowerCase() === 'null') return false;

  const rawHost = headers.host ?? headers.Host;
  const hostStr = String(Array.isArray(rawHost) ? rawHost[0] : rawHost || '').trim().toLowerCase();
  if (!hostStr) return false;

  try {
    const parsed = new URL(originStr);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host.toLowerCase() === hostStr;
  } catch {
    return false;
  }
}

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const contentLengthHeader = req?.headers?.['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        const err = new Error('payload too large');
        err.statusCode = 413;
        rejectBody(err);
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error('payload too large');
        err.statusCode = 413;
        finishError(err);
        try {
          req.resume();
        } catch {}
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (error) => {
      finishError(error);
    });
  });
}

function extractDenyPatternsForValidation(obj) {
  if (!isPlainObject(obj)) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'customDenyPatterns')) {
    return obj.customDenyPatterns;
  }
  return undefined;
}

export function createSettingsApiHandler(ctx, store, diagStore = null) {
  const diagnosticsStore =
    diagStore || new SixStepDiagnosticsStore(defaultDiagnosticsPath(store?.path));
  const workspaceLoader = new WorkspaceConfigLoader();

  async function buildSnapshot(settings, extra = {}) {
    const catalog = await collectAvailableModels(ctx, settings);
    return {
      ok: true,
      ...extra,
      settings,
      roles: SIX_STEP_ROLES,
      roleGroups: ROLE_GROUPS,
      builtinProfiles: BUILTIN_PROFILES,
      defaultSafetyKeywords: DEFAULT_SAFETY_KEYWORDS,
      catalog,
      diagnostics: diagnosticsStore.read(),
      globalSubagent: readGlobalSubagentInfo(ctx),
      settingsPath: store.path,
      diagnosticsPath: diagnosticsStore.path,
      version: PLUGIN_VERSION,
    };
  }

  return async function handleSixStepSettingsApi(req, res) {
    const method = String(req?.method || 'GET').toUpperCase();

    if (method === 'GET' || method === 'HEAD') {
      const settings = store.read();
      if (method === 'HEAD') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      const payload = await buildSnapshot(settings);
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'POST') {
      if (!isSameOriginRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden: cross-origin request rejected' });
        return;
      }

      let rawText;
      try {
        rawText = await readRequestBody(req, MAX_BODY_BYTES);
      } catch (error) {
        if (error && error.statusCode === 413) {
          sendJson(res, 413, { ok: false, error: 'payload too large (max 256 KiB)' });
          return;
        }
        sendJson(res, 400, { ok: false, error: 'failed to read request body' });
        return;
      }

      let body;
      try {
        body = JSON.parse(rawText);
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
        return;
      }

      if (!isPlainObject(body)) {
        sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' });
        return;
      }

      const op = typeof body.op === 'string' ? body.op.trim().toLowerCase() : '';

      // 1. save
      if (op === 'save') {
        const candidate = Object.prototype.hasOwnProperty.call(body, 'settings')
          ? body.settings
          : body;
        if (!isPlainObject(candidate)) {
          sendJson(res, 400, { ok: false, error: 'settings must be a JSON object' });
          return;
        }
        if (
          Object.prototype.hasOwnProperty.call(candidate, 'roleModels') &&
          candidate.roleModels !== undefined &&
          !isPlainObject(candidate.roleModels)
        ) {
          sendJson(res, 400, { ok: false, error: 'roleModels must be a JSON object' });
          return;
        }
        const patternsCheck = validateAllCustomDenyPatterns(
          extractDenyPatternsForValidation(candidate)
        );
        if (!patternsCheck.ok) {
          sendJson(res, 400, {
            ok: false,
            error: '自定义黑名单正则校验失败：' + patternsCheck.errors.join('；'),
            validationErrors: patternsCheck.errors,
          });
          return;
        }
        try {
          const saved = store.write(candidate);
          sendJson(res, 200, await buildSnapshot(saved, { op: 'save' }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          try {
            ctx.logger?.warn?.('[six-step-settings-host] write settings failed: ' + msg);
          } catch {}
          sendJson(res, 500, { ok: false, error: 'failed to persist settings: ' + msg });
        }
        return;
      }

      // 2. reset
      if (op === 'reset') {
        try {
          const saved = store.reset();
          sendJson(res, 200, await buildSnapshot(saved, { op: 'reset' }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, 500, { ok: false, error: 'failed to reset settings: ' + msg });
        }
        return;
      }

      // 3. test_model
      if (op === 'test_model') {
        const target = isPlainObject(body.route) ? body.route : body;
        const provider = typeof target.provider === 'string' ? target.provider.trim() : '';
        const model = typeof target.model === 'string' ? target.model.trim() : '';
        if (!provider || !model) {
          sendJson(res, 400, { ok: false, error: 'test_model requires non-empty provider and model' });
          return;
        }
        const result = await testModelAvailability(ctx, {
          provider,
          model,
          reasoningEffort: typeof target.reasoningEffort === 'string' ? target.reasoningEffort : '',
        });
        sendJson(res, 200, { ok: true, op: 'test_model', result });
        return;
      }

      // 4. test_models (batch <= 14)
      if (op === 'test_models') {
        let items = [];
        if (Object.prototype.hasOwnProperty.call(body, 'items')) {
          if (!Array.isArray(body.items)) {
            sendJson(res, 400, { ok: false, error: 'items must be an array' });
            return;
          }
          if (body.items.length > MAX_BATCH_TEST_MODELS) {
            sendJson(res, 400, {
              ok: false,
              error: `test_models supports at most ${MAX_BATCH_TEST_MODELS} items per call`,
            });
            return;
          }
          items = body.items;
        } else {
          const current = store.read();
          for (const role of ROLE_IDS) {
            const route = getRoleModel(current, role);
            if (route) {
              items.push({ role, ...route });
            }
          }
        }

        const results = await Promise.all(
          items.map(async (item) => {
            const r = await testModelAvailability(ctx, item || {});
            return item && typeof item.role === 'string' ? { role: item.role, ...r } : r;
          })
        );
        sendJson(res, 200, { ok: true, op: 'test_models', results });
        return;
      }

      // 5. clear_diagnostics
      if (op === 'clear_diagnostics') {
        diagnosticsStore.clear();
        sendJson(res, 200, {
          ok: true,
          op: 'clear_diagnostics',
          diagnostics: diagnosticsStore.read(),
        });
        return;
      }

      // 6. profile_save
      if (op === 'profile_save') {
        const profileInput = isPlainObject(body.profile) ? body.profile : body;
        if (isPlainObject(profileInput.config)) {
          const patternsCheck = validateAllCustomDenyPatterns(
            extractDenyPatternsForValidation(profileInput.config)
          );
          if (!patternsCheck.ok) {
            sendJson(res, 400, {
              ok: false,
              error: '情景内自定义黑名单正则非法：' + patternsCheck.errors.join('；'),
              validationErrors: patternsCheck.errors,
            });
            return;
          }
        }
        try {
          const current = store.read();
          const { settings: nextSettings, profile } = saveUserProfile(current, {
            id: profileInput.id,
            name: profileInput.name,
            description: profileInput.description,
            config: isPlainObject(profileInput.config) ? profileInput.config : current,
          });
          const saved = store.write(nextSettings);
          sendJson(res, 200, await buildSnapshot(saved, { op: 'profile_save', profile }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, 400, { ok: false, error: msg, code: error?.code });
        }
        return;
      }

      // 7. profile_apply
      if (op === 'profile_apply') {
        const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
        if (!profileId) {
          sendJson(res, 400, { ok: false, error: 'profileId is required' });
          return;
        }
        try {
          const current = store.read();
          const nextSettings = applyProfileToSettings(current, profileId, {
            preserveRoleModels: body.preserveRoleModels !== false,
          });
          const saved = store.write(nextSettings);
          sendJson(res, 200, await buildSnapshot(saved, { op: 'profile_apply', profileId }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, 400, { ok: false, error: msg, code: error?.code });
        }
        return;
      }

      // 8. profile_delete
      if (op === 'profile_delete') {
        const profileId = typeof body.profileId === 'string' ? body.profileId.trim() : '';
        if (!profileId) {
          sendJson(res, 400, { ok: false, error: 'profileId is required' });
          return;
        }
        try {
          const current = store.read();
          const nextSettings = deleteUserProfile(current, profileId);
          const saved = store.write(nextSettings);
          sendJson(res, 200, await buildSnapshot(saved, { op: 'profile_delete', profileId }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, 400, { ok: false, error: msg, code: error?.code });
        }
        return;
      }

      // 9. import
      if (op === 'import') {
        const mode = body.mode === 'policy-only' ? 'policy-only' : 'replace';
        let rawPayload = Object.prototype.hasOwnProperty.call(body, 'payload')
          ? body.payload
          : body.data;
        if (typeof rawPayload === 'string') {
          try {
            rawPayload = JSON.parse(rawPayload);
          } catch {
            sendJson(res, 400, { ok: false, error: '导入内容不是合法 JSON' });
            return;
          }
        }
        if (!isPlainObject(rawPayload)) {
          sendJson(res, 400, { ok: false, error: 'import payload must be a JSON object' });
          return;
        }
        const inspectObj = isPlainObject(rawPayload.settings) ? rawPayload.settings : rawPayload;
        const patternsCheck = validateAllCustomDenyPatterns(
          extractDenyPatternsForValidation(inspectObj)
        );
        if (!patternsCheck.ok) {
          sendJson(res, 400, {
            ok: false,
            error: '导入配置中的自定义黑名单正则非法：' + patternsCheck.errors.join('；'),
            validationErrors: patternsCheck.errors,
          });
          return;
        }
        // 同时校验导入包里自定义情景的 customDenyPatterns
        if (mode === 'replace' && Array.isArray(inspectObj.profiles)) {
          for (const prof of inspectObj.profiles) {
            if (isPlainObject(prof) && isPlainObject(prof.config)) {
              const pCheck = validateAllCustomDenyPatterns(
                extractDenyPatternsForValidation(prof.config)
              );
              if (!pCheck.ok) {
                sendJson(res, 400, {
                  ok: false,
                  error: `导入情景 "${prof.name || prof.id || '?'}" 中自定义黑名单正则非法：` + pCheck.errors.join('；'),
                  validationErrors: pCheck.errors,
                });
                return;
              }
            }
          }
        }
        try {
          const current = store.read();
          const nextSettings = importSettingsPayload(current, rawPayload, { mode });
          const saved = store.write(nextSettings);
          sendJson(res, 200, await buildSnapshot(saved, { op: 'import', mode }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sendJson(res, 400, { ok: false, error: msg, code: error?.code });
        }
        return;
      }

      // 10. preview_workspace (read-only)
      if (op === 'preview_workspace') {
        const workspaceDir = typeof body.workspaceDir === 'string' ? body.workspaceDir.trim() : '';
        if (!isAbsoluteAnyPlatform(workspaceDir)) {
          sendJson(res, 400, { ok: false, error: 'workspaceDir 必须是合法的绝对路径' });
          return;
        }
        const globalSettings = store.read();
        const loaded = workspaceLoader.load(workspaceDir);
        const merged = mergeWorkspaceSettings(globalSettings, loaded.overlay, loaded);
        sendJson(res, 200, {
          ok: true,
          op: 'preview_workspace',
          preview: {
            workspaceDir: loaded.workspaceDir || workspaceDir,
            configPath: loaded.configPath,
            exists: loaded.exists,
            loaded: loaded.loaded,
            error: loaded.error,
            workspaceApplied: merged.workspaceApplied,
            appliedKeys: merged.appliedKeys,
            blockedOverrides: merged.blockedOverrides,
            effectiveSettings: merged.settings,
          },
        });
        return;
      }

      sendJson(res, 400, {
        ok: false,
        error:
          'unsupported op (expected save, reset, test_model, test_models, clear_diagnostics, profile_save, profile_apply, profile_delete, import, preview_workspace)',
      });
      return;
    }

    sendJson(res, 405, { ok: false, error: 'method not allowed' }, { Allow: 'GET, HEAD, POST' });
  };
}

export function apply(ctx, config = {}) {
  const store = new SixStepSettingsStore(config?.settingsPath);
  const diagStore = new SixStepDiagnosticsStore(
    config?.diagnosticsPath || defaultDiagnosticsPath(store.path)
  );
  const registerOn = (targetCtx) => {
    const webServer =
      (typeof targetCtx?.get === 'function' ? targetCtx.get('webServer') : undefined)
      ?? targetCtx?.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;

    const handler = createSettingsApiHandler(targetCtx, store, diagStore);
    const registerRoute = () => {
      try {
        return webServer.register({
          kind: 'exact',
          path: API_PATH,
          auth: 'required',
          handler,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/duplicate exact route/i.test(msg)) {
          try {
            targetCtx?.logger?.warn?.(
              '[six-step-settings-host] route ' + API_PATH + ' already registered; skipping duplicate mount: ' + msg
            );
          } catch {}
          return () => {};
        }
        throw error;
      }
    };

    if (typeof targetCtx.effect === 'function') {
      targetCtx.effect(registerRoute, 'six-step-settings-host: /six-step-settings-api');
    } else {
      registerRoute();
    }
  };

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (wctx) => {
      registerOn(wctx);
    });
  } else {
    registerOn(ctx);
  }
}
