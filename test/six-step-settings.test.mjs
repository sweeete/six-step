import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  ROLE_IDS,
  SIX_STEP_ROLES,
  SixStepSettingsStore,
  defaultSettingsPath,
  formatRoleModelPromptSummary,
  getRoleModel,
  normalizeSettings,
  resolveSixStepRole,
} from '../settings-store.js';
import {
  API_PATH,
  MAX_BODY_BYTES,
  apply as applySettingsHost,
  collectAvailableModels,
  isSameOriginRequest,
  testModelAvailability,
} from '../settings-host.js';
import { SixStepDiagnosticsStore, defaultDiagnosticsPath } from '../diagnostics-store.js';
import {
  apply as applyGuard,
  checkCommandSafety,
  missing,
} from '../guard.js';

const PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'six-step-test-'));
}

function makeMockHttpReq({ method = 'GET', headers = {}, body = '' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;
  req.resume = () => {};
  queueMicrotask(() => {
    if (body) {
      req.emit('data', Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
    }
    req.emit('end');
  });
  return req;
}

function makeMockHttpRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headers = { ...headers };
    },
    end(chunk = '') {
      if (chunk) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.writableEnded = true;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
  return res;
}

function createMockGuardCtx({
  subagents = null,
  subagentModelSelection = null,
  systemPrompt = null,
  agentTeams = null,
} = {}) {
  const tools = new Map();
  const listeners = new Map();
  const warnings = [];
  const services = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    subagents,
    subagentModelSelection,
    systemPrompt,
    agentTeams,
  };

  const ctx = {
    tools: services.tools,
    subagents,
    subagentModelSelection,
    systemPrompt,
    agentTeams,
    logger: {
      warn(msg) {
        warnings.push(String(msg));
      },
    },
    get(key) {
      return services[key] ?? undefined;
    },
    on(event, fn) {
      const list = listeners.get(event) || [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
  };

  async function runWaterfall(event, arg, terminal) {
    const list = listeners.get(event) || [];
    let i = 0;
    const next = () => {
      if (i < list.length) {
        const fn = list[i++];
        return fn(arg, next);
      }
      return terminal();
    };
    return await next();
  }

  function emitSync(event, ...args) {
    const list = listeners.get(event) || [];
    for (const fn of list) {
      fn(...args);
    }
  }

  return { ctx, tools, listeners, warnings, runWaterfall, emitSync };
}

function validReceipt(overrides = {}) {
  return {
    complexity: { triggered: [], safetyKeyword: false, verdict: '简单' },
    path: 'light',
    steps: {
      what: 'done',
      why: 'done',
      how: 'done',
      divide: 'done',
      execute: 'done',
      audit: 'done',
      answer: 'done',
    },
    subtasks: [
      {
        task: 'T1 检查测试配置',
        result: '已完成检查并输出结论',
        audit: '已逐行核对配置字段并运行 node --test 全部通过',
        passed: true,
      },
    ],
    audit: [true, true, true, true, true, true, true, true],
    concluded: true,
    ...overrides,
  };
}

// =============================================================================
// 1. settings-store.js 测试
// =============================================================================
test('settings-store: 7 类角色元数据完整且识别精确（含轮次后缀、路径末段与防误伤）', () => {
  assert.deepEqual(ROLE_IDS, ['plan', 'what', 'why', 'how', 'divide', 'execute', 'audit']);
  assert.equal(SIX_STEP_ROLES.length, 7);

  // P1: 标准 six-<role> 与轮次后缀与嵌套路径
  for (const r of ROLE_IDS) {
    assert.equal(resolveSixStepRole({ name: `six-${r}` }), r);
    assert.equal(resolveSixStepRole({ name: `six-${r}-r2` }), r);
    assert.equal(resolveSixStepRole({ name: `six-${r}_v3` }), r);
    assert.equal(resolveSixStepRole({ name: `lead/six-${r}-r2` }), r);
    assert.equal(resolveSixStepRole({ name: r }), r);
    assert.equal(resolveSixStepRole({ name: `${r}-r2` }), r);
    assert.equal(resolveSixStepRole({ name: `${r}_agent` }), r);
  }
  assert.equal(resolveSixStepRole({ to: 'lead/six-audit-r2' }), 'audit');
  assert.equal(resolveSixStepRole({ target: 'lead/six-plan/six-execute-2' }), 'execute');

  // 严防误伤相似词
  for (const bad of ['six-planner', 'six-auditor', 'six-executor', 'planner', 'audit-log', 'helper-1', '']) {
    assert.equal(resolveSixStepRole({ name: bad }), null, `不应误判 ${bad}`);
  }
  assert.equal(resolveSixStepRole(null), null);
  assert.equal(resolveSixStepRole({}), null);

  // P2: prompt 显式注释 / 方括号 / 前 400 字唯一反引号
  assert.equal(
    resolveSixStepRole({ prompt: '<!-- six-step-teammate-id: six-execute -->\n请执行任务' }),
    'execute'
  );
  assert.equal(
    resolveSixStepRole({ prompt: '[six-step-audit] 请审计本轮改动' }),
    'audit'
  );
  assert.equal(
    resolveSixStepRole({ prompt: '你是 `six-divide-r2` 专员，负责拆分任务' }),
    'divide'
  );
  // 前 400 字出现两个不同角色反引号时不得猜测
  assert.equal(
    resolveSixStepRole({ prompt: '先交由 `six-plan` 规划，再交由 `six-execute` 执行' }),
    null
  );
  // 超过前 400 字符的反引号不触发
  assert.equal(
    resolveSixStepRole({ prompt: 'a'.repeat(420) + ' `six-how`' }),
    null
  );

  // P3: description 前缀
  assert.equal(resolveSixStepRole({ description: 'six-audit: 审计全部子任务' }), 'audit');
  assert.equal(resolveSixStepRole({ description: 'six-plan：第一步到第四步规划' }), 'plan');
  assert.equal(resolveSixStepRole({ description: 'six-why (分析真实意图)' }), 'why');
  assert.equal(resolveSixStepRole({ description: 'six-planner: 第三方规划器' }), null);
});

test('settings-store: normalizeSettings 默认全空、原型污染防护与超长字段过滤', () => {
  const def = normalizeSettings(null);
  assert.equal(def.version, 1);
  assert.equal(def.fallbackToLead, true);
  assert.equal(def.updatedAt, null);
  for (const r of ROLE_IDS) {
    assert.equal(def.roleModels[r], null);
  }

  const malicious = JSON.parse(
    '{"fallbackToLead":false,"roleModels":{"__proto__":{"provider":"evil","model":"x"},"constructor":{"provider":"a","model":"b"},"prototype":{"provider":"a","model":"b"},"plan":{"provider":"openai","model":"gpt-5","reasoningEffort":"high"},"what":{"provider":"bad\\u0000","model":"m"},"why":{"provider":"p","model":"' +
      'x'.repeat(250) +
      '"},"how":{"provider":"only-provider"},"audit":{"provider":"deepseek","model":"deepseek-reasoner"}}}'
  );
  const norm = normalizeSettings(malicious);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.provider, undefined);
  assert.equal(norm.fallbackToLead, false);
  assert.deepEqual(norm.roleModels.plan, {
    provider: 'openai',
    model: 'gpt-5',
    reasoningEffort: 'high',
  });
  assert.equal(norm.roleModels.what, null);
  assert.equal(norm.roleModels.why, null);
  assert.equal(norm.roleModels.how, null);
  assert.deepEqual(norm.roleModels.audit, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
  });
  assert.equal(getRoleModel(norm, '__proto__'), null);
  assert.equal(getRoleModel(norm, 'unknown'), null);
  assert.deepEqual(getRoleModel(norm, 'audit'), {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
  });
});

test('settings-store: 原子写盘、缓存与 100ms racy-stat 保护、env 路径优先级', () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'nested', 'six-step-settings.json');
    const store = new SixStepSettingsStore(settingsPath);

    // 文件不存在返回默认全空
    const initial = store.read();
    assert.equal(initial.roleModels.plan, null);
    assert.equal(initial.fallbackToLead, true);

    // 原子写盘且不遗留 .tmp 文件
    const written = store.write({
      fallbackToLead: false,
      roleModels: {
        plan: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
      },
    });
    assert.equal(written.fallbackToLead, false);
    assert.deepEqual(written.roleModels.plan, {
      provider: 'anthropic',
      model: 'claude-opus',
      reasoningEffort: 'high',
    });
    assert.ok(typeof written.updatedAt === 'string' && written.updatedAt.length > 0);
    const files = readdirSync(join(dir, 'nested'));
    assert.deepEqual(files, ['six-step-settings.json']);

    // racy-stat 保护：同字节长度 + 同近期 mtime 覆盖文件时不得命中陈旧缓存
    const payloadA = JSON.stringify({
      version: 1,
      fallbackToLead: true,
      roleModels: {
        plan: { provider: 'provA', model: 'modAAA' },
        what: null,
        why: null,
        how: null,
        divide: null,
        execute: null,
        audit: null,
      },
      updatedAt: null,
    });
    const payloadB = JSON.stringify({
      version: 1,
      fallbackToLead: true,
      roleModels: {
        plan: { provider: 'provB', model: 'modBBB' },
        what: null,
        why: null,
        how: null,
        divide: null,
        execute: null,
        audit: null,
      },
      updatedAt: null,
    });
    assert.equal(Buffer.byteLength(payloadA), Buffer.byteLength(payloadB));
    const recentDate = new Date();
    writeFileSync(settingsPath, payloadA, 'utf8');
    utimesSync(settingsPath, recentDate, recentDate);
    assert.equal(store.read().roleModels.plan.model, 'modAAA');

    writeFileSync(settingsPath, payloadB, 'utf8');
    utimesSync(settingsPath, recentDate, recentDate);
    assert.equal(store.read().roleModels.plan.model, 'modBBB');

    // 超过 100ms 的旧文件可安全命中缓存
    const oldDate = new Date(Date.now() - 5000);
    utimesSync(settingsPath, oldDate, oldDate);
    const readOld1 = store.read();
    const readOld2 = store.read();
    assert.deepEqual(readOld1, readOld2);

    // reset 清空所有配置
    const reset = store.reset();
    assert.equal(reset.fallbackToLead, true);
    assert.equal(reset.roleModels.plan, null);

    // Prompt 摘要验证
    const defaultSummary = formatRoleModelPromptSummary(reset);
    assert.match(defaultSummary, /跟随主会话（Lead）/);
    const customSummary = formatRoleModelPromptSummary({
      fallbackToLead: true,
      roleModels: { audit: { provider: 'openai', model: 'o3', reasoningEffort: 'high' } },
    });
    assert.match(customSummary, /six-audit/);
    assert.match(customSummary, /openai\/o3/);
    assert.match(customSummary, /high/);

    // defaultSettingsPath 环境变量优先级
    const origExplicit = process.env.SIX_STEP_SETTINGS_PATH;
    const origDshHome = process.env.DSH_HOME;
    try {
      process.env.SIX_STEP_SETTINGS_PATH = join(dir, 'custom.json');
      process.env.DSH_HOME = join(dir, 'dsh-home');
      assert.equal(defaultSettingsPath(), join(dir, 'custom.json'));

      delete process.env.SIX_STEP_SETTINGS_PATH;
      assert.equal(defaultSettingsPath(), join(dir, 'dsh-home', 'six-step-settings.json'));
    } finally {
      if (origExplicit === undefined) delete process.env.SIX_STEP_SETTINGS_PATH;
      else process.env.SIX_STEP_SETTINGS_PATH = origExplicit;
      if (origDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = origDshHome;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. settings-host.js 测试
// =============================================================================
test('settings-host: 路由注册/卸载、GET 模型聚合与单 Provider 异常隔离、POST 校验与 CSRF 防护', async () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'settings.json');
    const routes = new Map();
    const disposers = [];
    const registeredTools = [];

    const mockLlm = {
      listProviders() {
        return [
          { id: 'deepseek', name: 'DeepSeek' },
          { id: 'broken-provider', name: 'Broken' },
          { id: 'openai', name: 'OpenAI' },
        ];
      },
      async listModels(pid) {
        if (pid === 'broken-provider') throw new Error('upstream 503');
        if (pid === 'deepseek') {
          return [{ provider: 'deepseek', id: 'deepseek-reasoner', name: 'DeepSeek R1', description: '强推理' }];
        }
        return [{ provider: 'openai', id: 'gpt-5', name: 'GPT-5' }];
      },
      async resolveModelInfo(pid, mid) {
        if (pid === 'openai' && mid === 'gpt-5') {
          return {
            provider: pid,
            id: mid,
            name: 'GPT-5',
            reasoning: {
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'high', name: 'High' },
              ],
              defaultEffort: 'low',
            },
          };
        }
        return { provider: pid, id: mid, name: mid };
      },
    };

    const webServer = {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    };

    const services = {
      webServer,
      llm: mockLlm,
      subagentModelSelection: {
        defaultRoute: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
      tools: {
        register(t) {
          registeredTools.push(t);
        },
      },
    };

    const hostCtx = {
      get(key) {
        return services[key];
      },
      inject(deps, cb) {
        assert.deepEqual(deps, ['webServer']);
        cb(hostCtx);
      },
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
        return d;
      },
      logger: { warn() {} },
    };

    applySettingsHost(hostCtx, { settingsPath });

    // 验证只注册精确路由，不向普通会话注册工具
    assert.equal(registeredTools.length, 0);
    assert.ok(routes.has(API_PATH));
    const route = routes.get(API_PATH);
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'required');

    // 先检查 collectAvailableModels 异常隔离
    const directCatalog = await collectAvailableModels(hostCtx, {
      roleModels: {
        plan: { provider: 'openai', model: 'gpt-5' },
        audit: { provider: 'gone', model: 'old-model' },
      },
    });
    assert.equal(directCatalog.groups.length, 2);
    assert.equal(directCatalog.failures.length, 1);
    assert.equal(directCatalog.failures[0].provider, 'broken-provider');
    assert.equal(directCatalog.roleAvailability.plan.available, true);
    assert.equal(directCatalog.roleAvailability.audit.available, false);
    const gpt5 = directCatalog.models.find((m) => m.id === 'gpt-5');
    assert.deepEqual(gpt5.reasoning.efforts.map((e) => e.id), ['low', 'high']);
    assert.equal(gpt5.reasoning.defaultEffort, 'low');

    // GET /six-step-settings-api
    const getRes = makeMockHttpRes();
    await route.handler(makeMockHttpReq({ method: 'GET' }), getRes);
    assert.equal(getRes.statusCode, 200);
    const getBody = getRes.json();
    assert.equal(getBody.ok, true);
    assert.equal(getBody.roles.length, 7);
    assert.equal(getBody.catalog.models.length, 2);
    assert.equal(getBody.catalog.failures.length, 1);
    assert.deepEqual(getBody.globalSubagent.defaultRoute, {
      provider: 'deepseek',
      model: 'deepseek-chat',
    });

    // POST save（同源成功）
    const saveRes = makeMockHttpRes();
    await route.handler(
      makeMockHttpReq({
        method: 'POST',
        headers: {
          host: '127.0.0.1:3080',
          origin: 'http://127.0.0.1:3080',
        },
        body: JSON.stringify({
          op: 'save',
          settings: {
            fallbackToLead: false,
            roleModels: {
              audit: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
            },
          },
        }),
      }),
      saveRes
    );
    assert.equal(saveRes.statusCode, 200);
    const saveBody = saveRes.json();
    assert.equal(saveBody.ok, true);
    assert.equal(saveBody.settings.fallbackToLead, false);
    assert.deepEqual(saveBody.settings.roleModels.audit, {
      provider: 'openai',
      model: 'gpt-5',
      reasoningEffort: 'high',
    });
    assert.equal(saveBody.catalog.roleAvailability.audit.available, true);

    // POST reset
    const resetRes = makeMockHttpRes();
    await route.handler(
      makeMockHttpReq({
        method: 'POST',
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
        body: JSON.stringify({ op: 'reset' }),
      }),
      resetRes
    );
    assert.equal(resetRes.statusCode, 200);
    assert.equal(resetRes.json().settings.roleModels.audit, null);
    assert.equal(resetRes.json().settings.fallbackToLead, true);

    // 跨站 Origin 拦截 403
    assert.equal(
      isSameOriginRequest({ headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' } }),
      false
    );
    assert.equal(
      isSameOriginRequest({ headers: { host: '127.0.0.1:3080', origin: 'null' } }),
      false
    );
    assert.equal(
      isSameOriginRequest({ headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' } }),
      false
    );
    const csrfRes = makeMockHttpRes();
    await route.handler(
      makeMockHttpReq({
        method: 'POST',
        headers: { host: '127.0.0.1:3080', origin: 'https://evil.example' },
        body: JSON.stringify({ op: 'reset' }),
      }),
      csrfRes
    );
    assert.equal(csrfRes.statusCode, 403);

    // 超 64 KiB 拦截 413
    const hugeRes = makeMockHttpRes();
    await route.handler(
      makeMockHttpReq({
        method: 'POST',
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
        body: 'x'.repeat(MAX_BODY_BYTES + 10),
      }),
      hugeRes
    );
    assert.equal(hugeRes.statusCode, 413);

    // 非法 JSON 拦截 400
    const badJsonRes = makeMockHttpRes();
    await route.handler(
      makeMockHttpReq({
        method: 'POST',
        headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
        body: '{bad json',
      }),
      badJsonRes
    );
    assert.equal(badJsonRes.statusCode, 400);

    // 非法 method 405 且 Allow 包含 GET, HEAD, POST
    const badMethodRes = makeMockHttpRes();
    await route.handler(makeMockHttpReq({ method: 'DELETE' }), badMethodRes);
    assert.equal(badMethodRes.statusCode, 405);
    assert.equal(badMethodRes.headers.Allow, 'GET, HEAD, POST');

    // 卸载自动释放路由
    for (const d of disposers) d();
    assert.equal(routes.has(API_PATH), false);

    // P1-3: duplicate exact route 容错 warn 不拖垮启动，非重复异常照常抛出
    const dupWarnings = [];
    const dupHostCtx = {
      get(key) {
        if (key === 'webServer') {
          return {
            register() {
              throw new Error('webserver: duplicate exact route "/six-step-settings-api"');
            },
          };
        }
        return services[key];
      },
      inject(deps, cb) {
        assert.deepEqual(deps, ['webServer']);
        cb(dupHostCtx);
      },
      effect(fn) {
        return fn();
      },
      logger: {
        warn(msg) {
          dupWarnings.push(String(msg));
        },
      },
    };
    assert.doesNotThrow(() => applySettingsHost(dupHostCtx, { settingsPath }));
    assert.equal(dupWarnings.length, 1);
    assert.match(dupWarnings[0], /already registered|duplicate/i);

    const fatalHostCtx = {
      ...dupHostCtx,
      inject(deps, cb) {
        assert.deepEqual(deps, ['webServer']);
        cb(fatalHostCtx);
      },
      get(key) {
        if (key === 'webServer') {
          return {
            register() {
              throw new Error('unexpected webserver failure');
            },
          };
        }
        return services[key];
      },
    };
    assert.throws(() => applySettingsHost(fatalHostCtx, { settingsPath }), /unexpected webserver failure/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 3. guard.js 角色模型路由、上下文注入与 v1.4.x 全量回归测试
// =============================================================================
test('guard: 角色模型路由、保卫跟随 Lead、自动回退/严格报错、系统错误透传、send_message 同步与 systemPrompt.context', async () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'settings.json');
    const store = new SixStepSettingsStore(settingsPath);
    store.write({
      fallbackToLead: true,
      roleModels: {
        plan: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        audit: { provider: 'openai', model: 'o3' },
      },
    });

    const activationCalls = [];
    const selectModelCalls = [];
    let activationBehavior = async (spec) => ({ name: spec.name || 'agent-1', childId: 'child-sess-1' });
    let globalDefault = null;
    const promptContexts = [];

    const leadAgent = {
      id: 'lead-session-id',
      session: { header: { id: 'lead-session-id', origin: 'user' } },
      model: {
        current: () => ({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' }),
      },
      steer() {},
    };

    const childAgent = {
      id: 'child-session-id',
      session: { header: { id: 'child-session-id', origin: 'subagent', parentSession: 'lead-session-id' } },
      steer() {},
    };

    const subagents = {
      rootOf: (a) => (a === childAgent ? leadAgent : a),
      resolveMaxDepth: () => 2,
      async startActivation(spec) {
        activationCalls.push(spec);
        return await activationBehavior(spec);
      },
      async resolveName(_caller, targetName) {
        return `sess:${targetName}`;
      },
      async selectModel(childId, selection, authority, signal) {
        selectModelCalls.push({ childId, selection, authority, signal });
        return selection;
      },
    };

    const { ctx, runWaterfall, warnings } = createMockGuardCtx({
      subagents,
      subagentModelSelection: {
        defaultRoute: () => globalDefault,
      },
      systemPrompt: {
        context(entry) {
          promptContexts.push(entry);
        },
      },
    });

    applyGuard(ctx, { settingsPath });

    // (a) systemPrompt.context 仅对 Lead 注入
    assert.equal(promptContexts.length, 1);
    assert.equal(promptContexts[0].name, 'six-step:role-models');
    assert.equal(promptContexts[0].order, 121);
    const leadSummary = promptContexts[0].text({ agent: leadAgent });
    assert.match(leadSummary, /six-plan/);
    assert.match(leadSummary, /anthropic\/claude-opus/);
    assert.match(leadSummary, /six-audit/);
    assert.equal(promptContexts[0].text({ agent: childAgent }), '');
    assert.equal(promptContexts[0].text({}), '');

    // (b) 已配置角色（six-plan）直接走 startActivation 注入 agentOptions
    let nextCalled = false;
    const ac = new AbortController();
    const resPlan = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: {
          name: 'six-plan',
          description: '规划方案',
          prompt: '请规划实现路径',
        },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { kind: 'activation', name: 'next' }, content: [] };
      }
    );
    assert.equal(nextCalled, false);
    assert.equal(resPlan.isError, false);
    assert.deepEqual(resPlan.value, { kind: 'activation', name: 'six-plan' });
    assert.equal(activationCalls.length, 1);
    assert.equal(activationCalls[0].provider, 'spawn');
    assert.equal(activationCalls[0].maxDepth, 2);
    assert.equal(activationCalls[0].delivery, 'parent');
    assert.deepEqual(activationCalls[0].agentOptions, {
      provider: 'anthropic',
      model: 'claude-opus',
      reasoningEffort: 'high',
    });

    // (c) subagent_fork 使用 provider: 'fork'，且未配 reasoningEffort 时显式传递 reasoningEffort: undefined
    activationCalls.length = 0;
    const resFork = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent_fork',
        agent: leadAgent,
        signal: ac.signal,
        arguments: {
          name: 'six-audit-r2',
          description: '独立审计',
          prompt: '核验执行结果',
        },
      },
      async () => ({ isError: false, value: { kind: 'activation', name: 'next' }, content: [] })
    );
    assert.equal(resFork.isError, false);
    assert.equal(activationCalls[0].provider, 'fork');
    assert.deepEqual(activationCalls[0].agentOptions, {
      provider: 'openai',
      model: 'o3',
      reasoningEffort: undefined,
    });
    assert.equal(Object.hasOwn(activationCalls[0].agentOptions, 'reasoningEffort'), true);
    assert.equal(activationCalls[0].agentOptions.reasoningEffort, undefined);

    // (c2) P1-1: 角色已配置模型但 Lead 显式传入 provider/model（主人当轮临时指定）时，必须放行 next() 不覆盖
    nextCalled = false;
    activationCalls.length = 0;
    const resExplicitOverride = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: {
          name: 'six-plan',
          description: '临时指定模型规划',
          prompt: '按主人临时指定模型规划',
          provider: 'deepseek',
          model: 'deepseek-chat',
        },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { kind: 'activation', name: 'six-plan-explicit' }, content: [] };
      }
    );
    assert.equal(nextCalled, true);
    assert.equal(activationCalls.length, 0);
    assert.equal(resExplicitOverride.value.name, 'six-plan-explicit');

    // (c3) P1-2b: 同模型场景下（与 Lead 同 provider/model，但角色未配 reasoningEffort）显式传 reasoningEffort: undefined 防止泄漏父级 effort
    store.write({
      fallbackToLead: true,
      roleModels: {
        plan: { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
        audit: { provider: 'openai', model: 'o3' },
        what: { provider: 'deepseek', model: 'deepseek-reasoner' },
      },
    });
    activationCalls.length = 0;
    await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'six-what', description: '拆解输入', prompt: '逐字拆解' },
      },
      async () => ({ isError: false, value: { kind: 'activation', name: 'next' }, content: [] })
    );
    assert.equal(activationCalls.length, 1);
    assert.equal(activationCalls[0].agentOptions.provider, 'deepseek');
    assert.equal(activationCalls[0].agentOptions.model, 'deepseek-reasoner');
    assert.equal(Object.hasOwn(activationCalls[0].agentOptions, 'reasoningEffort'), true);
    assert.equal(activationCalls[0].agentOptions.reasoningEffort, undefined);

    // (d) 未配置角色（six-execute）且无全局 defaultModel -> 走 next()
    nextCalled = false;
    await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'six-execute', description: '执行', prompt: '动手实施' },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { kind: 'activation', name: 'six-execute' }, content: [] };
      }
    );
    assert.equal(nextCalled, true);

    // (e) 未配置角色（six-execute）但全局设置了 defaultRoute -> 直调 startActivation（省略 agentOptions）保卫跟随 Lead！
    globalDefault = { provider: 'cheap', model: 'fast-mini' };
    nextCalled = false;
    activationCalls.length = 0;
    const resProtected = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'six-execute', description: '执行', prompt: '动手实施' },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { kind: 'activation', name: 'next' }, content: [] };
      }
    );
    assert.equal(nextCalled, false);
    assert.equal(resProtected.isError, false);
    assert.equal(activationCalls.length, 1);
    assert.equal('agentOptions' in activationCalls[0], false);
    globalDefault = null;

    // (f) 非六步子智能体完全放行 next()
    nextCalled = false;
    await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'custom-helper', description: '普通助手', prompt: '帮我查一下' },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { kind: 'activation', name: 'custom-helper' }, content: [] };
      }
    );
    assert.equal(nextCalled, true);

    // (g) 模型路由失败 + fallbackToLead=true -> warn + 自动回退 Lead + additionalContexts 提示
    activationCalls.length = 0;
    warnings.length = 0;
    let firstAttempt = true;
    activationBehavior = async (spec) => {
      if (firstAttempt) {
        firstAttempt = false;
        const err = new Error('provider anthropic not found');
        err.code = 'NO_ADAPTER';
        throw err;
      }
      return { name: spec.name || 'six-plan', childId: 'child-fb' };
    };
    const resFallback = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'six-plan', description: '规划', prompt: '规划' },
      },
      async () => {
        throw new Error('should not call next');
      }
    );
    assert.equal(resFallback.isError, false);
    assert.equal(activationCalls.length, 2);
    assert.ok(activationCalls[0].agentOptions);
    assert.equal('agentOptions' in activationCalls[1], false);
    assert.ok(Array.isArray(resFallback.additionalContexts) && resFallback.additionalContexts.length === 1);
    assert.match(resFallback.additionalContexts[0].content[0].text, /自动回退至主会话（Lead）/);
    assert.ok(warnings.some((w) => w.includes('自动回退')));

    // (h) 模型路由失败 + fallbackToLead=false -> 返回明确错误引导去「设置 → 六步思考」，不重试
    store.write({
      fallbackToLead: false,
      roleModels: {
        plan: { provider: 'missing', model: 'bad-model' },
      },
    });
    activationCalls.length = 0;
    activationBehavior = async () => {
      const err = new Error('model unavailable');
      err.code = 'MODEL_UNAVAILABLE';
      throw err;
    };
    const resNoFallback = await runWaterfall(
      'tools/execute',
      {
        name: 'subagent',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { name: 'six-plan', description: '规划', prompt: '规划' },
      },
      async () => {
        throw new Error('should not call next');
      }
    );
    assert.equal(resNoFallback.isError, true);
    assert.equal(activationCalls.length, 1);
    assert.match(resNoFallback.error.message, /设置 → 六步思考/);
    assert.equal(resNoFallback.error.info.code, 'MODEL_UNAVAILABLE');

    // (i) 系统/控制错误原样透传，严禁吞错或回退（即使 fallbackToLead=true）
    store.write({
      fallbackToLead: true,
      roleModels: { plan: { provider: 'openai', model: 'gpt-5' } },
    });
    for (const code of ['DEPTH_EXCEEDED', 'DUPLICATE_NAME', 'DUPLICATE_AGENT_NAME', 'UNAUTHORIZED', 'PROVIDER_CHANGED']) {
      activationCalls.length = 0;
      activationBehavior = async () => {
        const err = new Error(`system err ${code}`);
        err.code = code;
        throw err;
      };
      await assert.rejects(
        () =>
          runWaterfall(
            'tools/execute',
            {
              name: 'subagent',
              agent: leadAgent,
              signal: ac.signal,
              arguments: { name: 'six-plan', description: '规划', prompt: '规划' },
            },
            async () => ({})
          ),
        (err) => err.code === code
      );
      assert.equal(activationCalls.length, 1, `系统错误 ${code} 不得触发回退重试`);
    }

    // AbortError 透传
    activationCalls.length = 0;
    activationBehavior = async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };
    await assert.rejects(
      () =>
        runWaterfall(
          'tools/execute',
          {
            name: 'subagent',
            agent: leadAgent,
            signal: ac.signal,
            arguments: { name: 'six-plan', description: '规划', prompt: '规划' },
          },
          async () => ({})
        ),
      (err) => err.name === 'AbortError'
    );
    assert.equal(activationCalls.length, 1);

    // (j) send_message 复用同步模型（已配置角色 vs 跟随 Lead 角色 + 异常不阻断）
    selectModelCalls.length = 0;
    nextCalled = false;
    await runWaterfall(
      'tools/execute',
      {
        name: 'send_message',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { to: 'lead/six-plan', message: '继续优化方案' },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { ok: true }, content: [] };
      }
    );
    assert.equal(nextCalled, true);
    assert.equal(selectModelCalls.length, 1);
    assert.equal(selectModelCalls[0].childId, 'sess:lead/six-plan');
    assert.deepEqual(selectModelCalls[0].selection, { provider: 'openai', model: 'gpt-5' });
    assert.deepEqual(selectModelCalls[0].authority, { kind: 'ancestor', agent: leadAgent });

    // 未配置角色（six-execute）同步 Lead 当前模型
    selectModelCalls.length = 0;
    await runWaterfall(
      'tools/execute',
      {
        name: 'send_message',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { to: 'six-execute', message: '执行 T2' },
      },
      async () => ({ isError: false, value: { ok: true }, content: [] })
    );
    assert.equal(selectModelCalls.length, 1);
    assert.deepEqual(selectModelCalls[0].selection, {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'medium',
    });

    // selectModel 抛出异常时绝不阻断 send_message
    subagents.selectModel = async () => {
      throw new Error('child offline');
    };
    nextCalled = false;
    await runWaterfall(
      'tools/execute',
      {
        name: 'send_message',
        agent: leadAgent,
        signal: ac.signal,
        arguments: { to: 'six-plan', message: '继续' },
      },
      async () => {
        nextCalled = true;
        return { isError: false, value: { ok: true }, content: [] };
      }
    );
    assert.equal(nextCalled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: 原有六步凭证、真审计门禁、PS 陷阱、删除双闸与 3 轮软熔断全部回归通过', async () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'settings.json');
    const steered = [];
    const leadAgent = {
      id: 'lead-1',
      session: { header: { id: 'lead-1', origin: 'user' } },
      steer(msg) {
        steered.push(msg);
      },
    };
    const teammateAgent = {
      id: 'sub-1',
      session: { header: { id: 'sub-1', origin: 'subagent', parentSession: 'lead-1' } },
      steer(msg) {
        steered.push(msg);
      },
    };

    const { ctx, tools, runWaterfall, emitSync } = createMockGuardCtx();
    applyGuard(ctx, { settingsPath, maxRetries: 3 });

    // (1) PowerShell 陷阱与删除双闸
    assert.equal(checkCommandSafety('$rest = $a[1..($a.Count-1)]').kind, 'deny');
    assert.equal(
      checkCommandSafety('if($a.Count -gt 1){ $a[1..($a.Count-1)] } else { @() }').kind,
      'allow'
    );
    assert.equal(checkCommandSafety('$pid = 1234').kind, 'deny');
    assert.equal(checkCommandSafety('if($x){ 1 }; elseif($y){ 2 }').kind, 'deny');
    assert.equal(checkCommandSafety('Remove-Item foo.txt').kind, 'ask');
    assert.equal(checkCommandSafety('git rm old.js').kind, 'ask');
    assert.equal(checkCommandSafety('node -e "fs.rmSync(\'x\')"').kind, 'ask');
    assert.equal(checkCommandSafety('Get-ChildItem .').kind, 'allow');

    const preDeny = await runWaterfall(
      'tools/pre-execute',
      { name: 'pwsh', arguments: { command: '$pid = 99' } },
      () => ({ kind: 'allow' })
    );
    assert.equal(preDeny.kind, 'deny');

    const preAsk = await runWaterfall(
      'tools/pre-execute',
      { name: 'pwsh', arguments: { command: 'rm -r temp' } },
      () => ({ kind: 'allow' })
    );
    assert.equal(preAsk.kind, 'ask');

    // (2) missing() 校验：audit[7]='n/a' 合法，空泛 audit 被拒
    assert.deepEqual(missing(validReceipt({ audit: [true, true, true, true, true, true, true, 'n/a'] })), []);
    assert.ok(
      missing(validReceipt({ subtasks: [{ task: 't', result: 'r', audit: '通过', passed: true }] })).length > 0
    );

    // (3) 真审计门禁
    const receiptExec = tools.get('six_step_receipt').execute;
    const complexReceipt = validReceipt({
      complexity: { triggered: ['①', '②'], safetyKeyword: false, verdict: '复杂' },
      path: 'standard',
      team: { mode: 'team-3' },
    });
    const rejNoTeam = await receiptExec(complexReceipt, { agent: leadAgent });
    assert.equal(rejNoTeam.accepted, false);

    // 只派生 six-execute 未派生 six-audit 仍被拒
    emitSync(
      'tools/result',
      { name: 'subagent', agent: leadAgent, arguments: { name: 'six-execute', description: '执行', prompt: '执行' } },
      { isError: false }
    );
    const rejNoAudit = await receiptExec(complexReceipt, { agent: leadAgent });
    assert.equal(rejNoAudit.accepted, false);

    // 派生 six-audit 后通过
    emitSync(
      'tools/result',
      { name: 'subagent', agent: leadAgent, arguments: { name: 'six-audit', description: '审计', prompt: '审计' } },
      { isError: false }
    );
    const okWithAudit = await receiptExec(complexReceipt, { agent: leadAgent });
    assert.equal(okWithAudit.accepted, true);

    // 凭证通过后 turn-stopping 放行
    emitSync('agent/turn-stopping', { agent: leadAgent });
    assert.equal(steered.length, 0);

    // (4) teammate 自动放行
    emitSync('agent/turn-stopping', { agent: teammateAgent });
    assert.equal(steered.length, 0);

    // (5) 3 轮软熔断：第 1、2 次拦回重做，第 3 次触发软熔断，第 4 次放行收工
    emitSync('agent/turn-stopping', { agent: leadAgent });
    emitSync('agent/turn-stopping', { agent: leadAgent });
    emitSync('agent/turn-stopping', { agent: leadAgent });
    assert.equal(steered.length, 3);
    assert.match(steered[2].content[0].text, /软熔断触发/);
    emitSync('agent/turn-stopping', { agent: leadAgent });
    assert.equal(steered.length, 3);

    // (6) 新用户输入触发 agent/pre-step 重置轮次状态
    await runWaterfall(
      'agent/pre-step',
      { agent: leadAgent, messages: [{ source: { kind: 'user' } }] },
      () => undefined
    );
    emitSync('agent/turn-stopping', { agent: leadAgent });
    assert.equal(steered.length, 4);
    assert.match(steered[3].content[0].text, /第 1 \/ 3 次拦截/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guard: P1-2a 通过 ctx.inject(["systemPrompt"], ...) 异步延迟注册动态上下文消除竞态', () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'settings.json');
    const deferredInjects = [];
    const registeredContexts = [];
    const { ctx } = createMockGuardCtx({ systemPrompt: null });

    // 模拟 Cordis ctx.inject：applyGuard 时 systemPrompt 尚未就绪，稍后异步到达
    ctx.inject = (deps, cb) => {
      deferredInjects.push({ deps, cb });
    };

    applyGuard(ctx, { settingsPath });
    assert.equal(deferredInjects.length, 1);
    assert.deepEqual(deferredInjects[0].deps, ['systemPrompt']);
    assert.equal(registeredContexts.length, 0);

    // 模拟 systemPrompt 服务就绪后回调
    const lateSystemPrompt = {
      context(entry) {
        registeredContexts.push(entry);
      },
    };
    const spCtx = {
      get(key) {
        return key === 'systemPrompt' ? lateSystemPrompt : undefined;
      },
    };
    deferredInjects[0].cb(spCtx);

    assert.equal(registeredContexts.length, 1);
    assert.equal(registeredContexts[0].name, 'six-step:role-models');
    assert.equal(registeredContexts[0].order, 121);
    assert.equal(registeredContexts[0].interpolate, false);

    const lead = { id: 'lead', session: { header: { id: 'lead', origin: 'user' } } };
    const sub = { id: 'sub', session: { header: { id: 'sub', origin: 'subagent', parentSession: 'lead' } } };
    assert.match(registeredContexts[0].text({ agent: lead }), /跟随主会话（Lead）/);
    assert.equal(registeredContexts[0].text({ agent: sub }), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 4. client.js 语法、包名/exactPackageSpecifier 一致性、Slot 注册与模拟 React 渲染测试
// =============================================================================
test('client.js: 模块 ID、exactPackageSpecifier 包根契约、防重表达式对齐，注册 3 个 Slot 且渲染无报错', async () => {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
  const patchYml = readFileSync(join(PKG_DIR, 'cordis.patch.yml'), 'utf8');
  const clientCode = readFileSync(join(PKG_DIR, 'client.js'), 'utf8');

  // P0-1 & P2-1: 校验 package.json 入口、exports 与 dsh.client.inject
  assert.equal(pkg.version, '1.5.0');
  assert.equal(pkg.main, './settings-host.js');
  assert.equal(pkg.exports?.['.'], './settings-host.js');
  assert.equal(pkg.exports?.['./guard'], './guard.js');
  assert.equal(pkg.exports?.['./guard.js'], './guard.js');
  assert.equal(pkg.exports?.['./host'], './settings-host.js');
  assert.equal(pkg.exports?.['./policy-engine.js'], './policy-engine.js');
  assert.equal(pkg.exports?.['./diagnostics-store.js'], './diagnostics-store.js');
  assert.equal(pkg.exports?.['./client'], './client.js');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('policy-engine.js'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('diagnostics-store.js'));
  assert.equal(pkg.dsh?.manifestVersion, 1);
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.ok(
    Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'),
    'dsh.client.inject 必须包含 @deepseek-ai/dsh-api-remotes'
  );

  // P0-1: 校验 DSH exactPackageSpecifier（顶层 six-step-settings-host 必须是无子路径的裸包名，preset 内 guard 必须是 <pkg>/guard）
  const barePackageSpecifierRe = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
  const hostRowMatch = patchYml.match(/- id:\s*six-step-settings-host\r?\n\s+name:\s*'([^']+)'/);
  assert.ok(hostRowMatch, 'cordis.patch.yml 必须声明顶层 six-step-settings-host 行');
  assert.equal(hostRowMatch[1], pkg.name, '顶层 six-step-settings-host name 必须严格等于裸包名 pkg.name');
  assert.match(hostRowMatch[1], barePackageSpecifierRe, '顶层 name 必须满足无子路径 exactPackageSpecifier 规则');

  const guardRowMatch = patchYml.match(/- id:\s*six-step-guard\r?\n\s+name:\s*'([^']+)'/);
  assert.ok(guardRowMatch, 'cordis.patch.yml 必须声明 preset 内 six-step-guard 行');
  assert.equal(guardRowMatch[1], `${pkg.name}/guard`, 'preset 内 six-step-guard name 必须等于 <pkg>/guard');

  // P1-3: 校验顶层 disabled: !!js 表达式在单装、双包同 id 同装、聚合包异 id 场景下的精确求值
  const disabledMatch = patchYml.match(
    /- id:\s*six-step-settings-host[\s\S]*?disabled:\s*!!js\s+"([^"]+)"/
  );
  assert.ok(disabledMatch, 'six-step-settings-host 必须包含 disabled: !!js 防重表达式');
  const evalDisabled = new Function('ctx', `return (${disabledMatch[1]})`);
  const otherPkgName = pkg.name === 'dsh-six-step' ? '@local/dsh-six-step-preset' : 'dsh-six-step';

  // 单装场景：仅自身 -> false（正常启用）
  assert.equal(
    evalDisabled({
      loader: {
        entries: () => [{ options: { id: 'six-step-settings-host', name: pkg.name }, disabled: false }],
      },
    }),
    false
  );
  // 双包同 id 同装场景：存在另一包名的同名 id 且已启用 -> true（退让防重）
  assert.equal(
    evalDisabled({
      loader: {
        entries: () => [
          { options: { id: 'six-step-settings-host', name: otherPkgName }, disabled: false },
          { options: { id: 'six-step-settings-host', name: pkg.name }, disabled: false },
        ],
      },
    }),
    true
  );
  // 聚合包异 id 挂载同包名 -> true（退让防重）
  assert.equal(
    evalDisabled({
      loader: {
        entries: () => [
          { options: { id: 'agg-six-step', name: pkg.name }, disabled: false },
          { options: { id: 'six-step-settings-host', name: pkg.name }, disabled: false },
        ],
      },
    }),
    true
  );
  // 无 loader 时安全返回 false
  assert.equal(evalDisabled({}), false);

  // P1-4: 真实动态 get disabled() getter 双包互查防无限递归测试（偏序前缀 all.slice(0, idx)）
  const evalOtherDisabled = new Function(
    'ctx',
    `return (${disabledMatch[1].replace(`name === '${pkg.name}'`, `name === '${otherPkgName}'`)})`
  );
  const dynamicEntries = [];
  const dynamicCtx = {
    loader: {
      entries: () => dynamicEntries,
    },
  };
  const firstEntry = {
    options: { id: 'six-step-settings-host', name: otherPkgName },
    get disabled() {
      return evalOtherDisabled(dynamicCtx);
    },
  };
  const secondEntry = {
    options: { id: 'six-step-settings-host', name: pkg.name },
    get disabled() {
      return evalDisabled(dynamicCtx);
    },
  };
  dynamicEntries.push(firstEntry, secondEntry);

  // 先入表项返回 false（正常启用），后入表项返回 true（退让），且零递归溢出
  assert.equal(firstEntry.disabled, false);
  assert.equal(secondEntry.disabled, true);

  // 若先入表项被手动 disabled: true，后入表项自动接管返回 false
  const manualDisabledCtx = {
    loader: {
      entries: () => [
        { options: { id: 'six-step-settings-host', name: otherPkgName }, disabled: true },
        secondEntry,
      ],
    },
  };
  assert.equal(evalDisabled(manualDisabledCtx), false);

  // 若本项尚未入表（idx === -1）且表中已存在更早启用项 -> 返回 true（退让）
  const beforeInsertCtx = {
    loader: {
      entries: () => [
        { options: { id: 'six-step-settings-host', name: otherPkgName }, disabled: false },
      ],
    },
  };
  assert.equal(evalDisabled(beforeInsertCtx), true);

  // 在 vm 沙箱中执行 client.js，模拟 DSH __ModuleLoader__ 与 React
  let loadedDescriptor = null;
  const mockReact = {
    createElement(type, props, ...children) {
      return { $$typeof: 'mock-react-el', type, props: props || {}, children };
    },
    useState(init) {
      const val = typeof init === 'function' ? init() : init;
      return [val, () => {}];
    },
    useEffect() {},
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useRef(init) {
      return { current: init };
    },
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(desc) {
          loadedDescriptor = desc;
        },
      },
    },
    URL,
    Promise,
    console,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  };

  vm.runInNewContext(clientCode, sandbox, { filename: 'client.js' });

  assert.ok(loadedDescriptor, 'client.js 必须调用 window.__ModuleLoader__.load');
  assert.equal(
    loadedDescriptor.id,
    pkg.name,
    `client.js 顶层 id (${loadedDescriptor.id}) 必须严格等于 package.json name (${pkg.name})`
  );
  assert.equal(typeof loadedDescriptor.factory, 'function');

  const mod = loadedDescriptor.factory((id) => {
    if (id === 'react') return mockReact;
    throw new Error('unexpected require: ' + id);
  });
  assert.equal(typeof mod.apply, 'function');
  assert.equal(mod.PACKAGE_NAME, pkg.name);

  // 模拟 slots & remote 服务并运行 apply(ctx)
  const registered = [];
  const slots = {
    inject(slotName, fn) {
      fn();
    },
    register(meta, renderer) {
      registered.push({ meta, renderer });
      return () => {};
    },
  };
  const remote = {
    $on() {
      return () => {};
    },
    models: {
      catalog: async () => ({ ok: true, value: { groups: [] } }),
    },
  };
  const clientCtx = {
    inject(deps, cb) {
      assert.deepEqual(Array.from(deps), ['slots']);
      cb(clientCtx);
    },
    get(key) {
      if (key === 'slots') return slots;
      if (key === 'remote') return remote;
      return undefined;
    },
  };

  mod.apply(clientCtx);

  const section = registered.find((r) => r.meta.name === 'settings.section');
  const icon = registered.find((r) => r.meta.name === 'settings.section.icon');
  const bundleConfig = registered.find((r) => r.meta.name === 'plugins.bundle.config');

  assert.ok(section, '必须注册 settings.section');
  assert.equal(section.meta.id, 'six-step');
  assert.equal(section.meta.order, 28);
  assert.equal(section.meta.label(), '六步思考');

  assert.ok(icon, '必须注册 settings.section.icon');
  assert.equal(icon.meta.id, 'six-step');

  assert.ok(bundleConfig, '必须注册 plugins.bundle.config');
  assert.equal(bundleConfig.meta.key, pkg.name);

  // 实测三个渲染函数及组件函数体均可无错执行
  const iconEl = icon.renderer({ size: 16, active: true });
  assert.equal(iconEl.type, mod.SixStepNavIcon);
  const svgTree = mod.SixStepNavIcon(iconEl.props);
  assert.equal(svgTree.type, 'svg');

  const sectionEl = section.renderer({ close: () => {} });
  assert.equal(sectionEl.type, mod.SixStepSettingsPanel);
  const panelTree = mod.SixStepSettingsPanel(sectionEl.props);
  assert.equal(panelTree.type, 'div');

  const bundleEl = bundleConfig.renderer({ view: 'page' });
  assert.equal(bundleEl.type, mod.SixStepSettingsPanel);
  const bundleTree = mod.SixStepSettingsPanel(bundleEl.props);
  assert.equal(bundleTree.type, 'div');

  // 校验 5 分页签全部在仅含 6 个基础 API 的 mockReact 下无错渲染
  assert.equal(Array.isArray(mod.TABS) && mod.TABS.length, 5);
  for (const tab of mod.TABS) {
    const tabTree = mod.SixStepSettingsPanel({ ctx: clientCtx, initialTab: tab.id });
    assert.equal(tabTree.type, 'div', `Tab "${tab.id}" 必须正常渲染`);
  }

  // P1-4, P1-5, P2-5: 交互级 mock React（支持 useState 真实重渲染）验证 Tab 1/2/4/5 全部修复项
  const walkTree = (node, visitor) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walkTree(item, visitor);
      return;
    }
    visitor(node);
    if (Array.isArray(node.children)) {
      for (const c of node.children) walkTree(c, visitor);
    }
  };
  const collectText = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (!node || typeof node !== 'object') return '';
    if (Array.isArray(node)) return node.map(collectText).join('');
    return Array.isArray(node.children) ? node.children.map(collectText).join('') : '';
  };

  let stateSlots = [];
  let hookIdx = 0;
  let refSlots = [];
  let refIdx = 0;
  let lastFetchPayload = null;
  let mockFetchHandler = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, settings: {} }),
  });

  const statefulReact = {
    createElement(type, props, ...children) {
      return { $$typeof: 'mock-react-el', type, props: props || {}, children };
    },
    useState(init) {
      const idx = hookIdx++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (updater) => {
        stateSlots[idx] = typeof updater === 'function' ? updater(stateSlots[idx]) : updater;
      };
      return [stateSlots[idx], setState];
    },
    useEffect() {},
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useRef(init) {
      const idx = refIdx++;
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: init };
      }
      return refSlots[idx];
    },
  };

  let interactiveMod = null;
  const interactiveSandbox = {
    window: {
      __ModuleLoader__: {
        load(desc) {
          interactiveMod = desc.factory((id) => {
            if (id === 'react') return statefulReact;
            throw new Error('unexpected require: ' + id);
          });
        },
      },
    },
    URL,
    Promise,
    console,
    fetch: async (url, init) => {
      lastFetchPayload = init && init.body ? JSON.parse(init.body) : null;
      return await mockFetchHandler(url, init);
    },
  };
  vm.runInNewContext(clientCode, interactiveSandbox, { filename: 'client-interactive.js' });

  const renderPanel = (extraProps = {}) => {
    hookIdx = 0;
    refIdx = 0;
    return interactiveMod.SixStepSettingsPanel({ ctx: clientCtx, ...extraProps });
  };

  // (a) P1-4: Tab 2 maxRetries 为 <select>，minAuditLength 支持自由键入两位数（"1" -> "16"）且失焦 clamp
  stateSlots = [];
  refSlots = [];
  let wfTree = renderPanel({ initialTab: 'workflow' });
  let maxRetriesEl = null;
  let minAuditEl = null;
  walkTree(wfTree, (n) => {
    if (n.type === 'select' && n.props['aria-label'] === '软熔断拦截轮次') maxRetriesEl = n;
    if (n.type === 'input' && n.props['aria-label'] === '子任务审计实证最低字数') minAuditEl = n;
  });
  assert.ok(maxRetriesEl, 'maxRetries 必须为 select 元素');
  assert.ok(minAuditEl, 'minAuditLength 必须为受控 input 元素');
  assert.equal(minAuditEl.props.type, 'text');
  assert.equal(minAuditEl.props.value, '8');

  // 键入 "1"（中间态不得强 clamp 回 4）
  minAuditEl.props.onChange({ target: { value: '1' } });
  wfTree = renderPanel({ initialTab: 'workflow' });
  walkTree(wfTree, (n) => {
    if (n.type === 'input' && n.props['aria-label'] === '子任务审计实证最低字数') minAuditEl = n;
  });
  assert.equal(minAuditEl.props.value, '1');

  // 继续键入 "16" -> 实时更新
  minAuditEl.props.onChange({ target: { value: '16' } });
  wfTree = renderPanel({ initialTab: 'workflow' });
  walkTree(wfTree, (n) => {
    if (n.type === 'input' && n.props['aria-label'] === '子任务审计实证最低字数') minAuditEl = n;
  });
  assert.equal(minAuditEl.props.value, '16');

  // 键入 "99" 后失焦 -> 自动 clamp 到 "30"
  minAuditEl.props.onChange({ target: { value: '99' } });
  wfTree = renderPanel({ initialTab: 'workflow' });
  walkTree(wfTree, (n) => {
    if (n.type === 'input' && n.props['aria-label'] === '子任务审计实证最低字数') minAuditEl = n;
  });
  minAuditEl.props.onBlur();
  wfTree = renderPanel({ initialTab: 'workflow' });
  walkTree(wfTree, (n) => {
    if (n.type === 'input' && n.props['aria-label'] === '子任务审计实证最低字数') minAuditEl = n;
  });
  assert.equal(minAuditEl.props.value, '30');

  // (b) P1-5: Tab 4 渲染批量模型探测结果列表
  stateSlots = [];
  refSlots = [];
  const diagTree = renderPanel({
    initialTab: 'diagnostics',
    initialProbeResults: {
      plan: { status: 'ok', provider: 'openai', model: 'gpt-5', latencyMs: 42, message: '模型可用' },
      audit: { status: 'error', provider: 'bad', model: 'x', latencyMs: 11, message: 'provider 不可用' },
    },
  });
  let probeSummaryEl = null;
  walkTree(diagTree, (n) => {
    if (n.props && n.props['data-testid'] === 'probe-results-summary') probeSummaryEl = n;
  });
  assert.ok(probeSummaryEl, 'Tab 4 有 probeResults 时必须渲染批量探测结果列表');
  const summaryText = collectText(probeSummaryEl);
  assert.match(summaryText, /six-plan/);
  assert.match(summaryText, /openai\/gpt-5/);
  assert.match(summaryText, /42ms/);
  assert.match(summaryText, /six-audit/);
  assert.match(summaryText, /provider 不可用/);

  // (c) P2-5: Tab 1 切换角色模型下拉框清除该角色旧 probeResults
  stateSlots = [];
  refSlots = [];
  let modelsTree = renderPanel({
    initialTab: 'models',
    initialProbeResults: {
      plan: { status: 'error', provider: 'old', model: 'm', latencyMs: 5, message: '旧报错' },
    },
  });
  assert.match(collectText(modelsTree), /旧报错/);
  let planSelect = null;
  walkTree(modelsTree, (n) => {
    if (n.type === 'select' && /规划分析/.test(String(n.props['aria-label'] || ''))) planSelect = n;
  });
  assert.ok(planSelect);
  planSelect.props.onChange({ target: { value: '' } });
  modelsTree = renderPanel({ initialTab: 'models' });
  assert.doesNotMatch(collectText(modelsTree), /旧报错/, '切换模型后必须清除该角色的旧探测结果');

  // (d) P1-5 & P2-5: Tab 5 在有未保存草稿时保存自定义情景不得丢弃草稿 + 纯文本 503 清晰提示
  stateSlots = [];
  refSlots = [];
  let tabTree = renderPanel({ initialTab: 'workflow' });
  // 修改草稿中的 maxRetries 为 5（制造 dirty=true）
  let mrSel = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'select' && n.props['aria-label'] === '软熔断拦截轮次') mrSel = n;
  });
  mrSel.props.onChange({ target: { value: '5' } });
  tabTree = renderPanel({ initialTab: 'workflow' });

  // 切换到 profiles Tab，输入名称并保存情景（模拟服务端返回仅带新 profiles 的旧默认 maxRetries=3）
  let profilesTabBtn = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'button' && n.props.role === 'tab' && collectText(n) === '情景与导入导出') {
      profilesTabBtn = n;
    }
  });
  profilesTabBtn.props.onClick();
  tabTree = renderPanel();
  let nameInput = null;
  let saveProfBtn = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'input' && /新情景名称/.test(String(n.props.placeholder || ''))) nameInput = n;
    if (n.type === 'button' && collectText(n) === '另存当前配置为情景') saveProfBtn = n;
  });
  nameInput.props.onChange({ target: { value: '草稿测试情景' } });
  tabTree = renderPanel();
  walkTree(tabTree, (n) => {
    if (n.type === 'button' && collectText(n) === '另存当前配置为情景') saveProfBtn = n;
  });
  mockFetchHandler = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        settings: {
          maxRetries: 3, // 服务端全局值仍为 3
          activeProfileId: 'builtin:balanced',
          profiles: [{ id: 'user:test-1', name: '草稿测试情景', description: '', config: { maxRetries: 5 } }],
        },
      }),
  });
  saveProfBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lastFetchPayload.op, 'profile_save');
  tabTree = renderPanel();
  assert.match(collectText(tabTree), /草稿测试情景/);
  // 切回 workflow Tab 核验未保存的 maxRetries=5 完好保留
  let wfTabBtn = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'button' && n.props.role === 'tab' && collectText(n) === '流程与审计') wfTabBtn = n;
  });
  wfTabBtn.props.onClick();
  tabTree = renderPanel();
  walkTree(tabTree, (n) => {
    if (n.type === 'select' && n.props['aria-label'] === '软熔断拦截轮次') mrSel = n;
  });
  assert.equal(mrSel.props.value, '5', '保存情景后未保存的草稿编辑绝不能被静默丢弃');

  // 验证纯文本 503 非 JSON 响应返回清晰 HTTP 503 提示而非 SyntaxError（先通过刷新结束 loading 状态再触发保存）
  mockFetchHandler = async () => ({
    ok: false,
    status: 503,
    text: async () => 'Service Unavailable upstream',
  });
  let refreshBtn = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'button' && /加载中|刷新数据/.test(collectText(n))) refreshBtn = n;
  });
  assert.ok(refreshBtn);
  refreshBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tabTree = renderPanel();
  const statusTextAfter503 = collectText(tabTree);
  assert.match(statusTextAfter503, /HTTP 503/);
  assert.match(statusTextAfter503, /Service Unavailable/);
  assert.doesNotMatch(statusTextAfter503, /Unexpected token/i);

  // loading 已置为 false，再验证 POST save 返回纯文本 401 时同样给出清晰 HTTP 401 错误
  mockFetchHandler = async () => ({
    ok: false,
    status: 401,
    text: async () => 'Unauthorized session',
  });
  let saveGlobalBtn = null;
  walkTree(tabTree, (n) => {
    if (n.type === 'button' && collectText(n) === '保存配置') saveGlobalBtn = n;
  });
  assert.ok(saveGlobalBtn);
  saveGlobalBtn.props.onClick();
  await new Promise((r) => setTimeout(r, 15));
  tabTree = renderPanel();
  const statusTextAfter401 = collectText(tabTree);
  assert.match(statusTextAfter401, /HTTP 401/);
  assert.match(statusTextAfter401, /Unauthorized session/);
  assert.doesNotMatch(statusTextAfter401, /Unexpected token/i);
});

test('settings-host: 10 种 POST op（模型零Token探测/情景管理/导入导出/诊断清理/工作区预览/非法正则400）全量覆盖', async () => {
  const dir = makeTempDir();
  try {
    const settingsPath = join(dir, 'settings.json');
    const diagPath = defaultDiagnosticsPath(settingsPath);
    const diagStore = new SixStepDiagnosticsStore(diagPath);
    diagStore.append({ kind: 'route', role: 'plan', outcome: 'routed', detail: 'seed entry' });

    const wsDir = join(dir, 'workspace-proj');
    writeFileSync(
      join(dir, 'dummy.txt'),
      'ok',
      'utf8'
    );
    const { mkdirSync } = await import('node:fs');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(wsDir, '.six-step.json'),
      JSON.stringify({
        defaultTeamMode: 'team-6',
        deleteGuardMode: 'off', // 尝试降级：应被安全单调性拦截
        protectedPaths: ['prisma/migrations'],
        ignoredSafetyKeywords: ['root'], // 禁止忽略：应被拦截
      }),
      'utf8'
    );

    const routes = new Map();
    const mockLlm = {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      listModels: async () => [{ id: 'gpt-5', name: 'GPT-5' }],
      isModelInCatalog: (pid, mid) => pid === 'openai' && mid === 'gpt-5',
      resolveModelInfo: async (pid, mid) => ({
        provider: pid,
        id: mid,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
      }),
      resolveCallConfig: async ({ provider, model }, signal) => {
        if (model === 'slow-model') {
          return await new Promise((_res, rej) => {
            signal?.addEventListener('abort', () => rej(new Error('aborted')));
          });
        }
        if (provider === 'bad') {
          const err = new Error('provider not configured');
          err.code = 'NO_ADAPTER';
          throw err;
        }
        return { provider, model };
      },
    };

    const services = {
      webServer: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
      llm: mockLlm,
    };

    const hostCtx = {
      get: (k) => services[k],
      inject: (_deps, cb) => cb(hostCtx),
      effect: (fn) => fn(),
      logger: { warn() {} },
    };

    applySettingsHost(hostCtx, { settingsPath, diagnosticsPath: diagPath });
    const handler = routes.get(API_PATH).handler;
    const sameOriginHeaders = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' };

    const callPost = async (bodyObj) => {
      const res = makeMockHttpRes();
      await handler(
        makeMockHttpReq({ method: 'POST', headers: sameOriginHeaders, body: JSON.stringify(bodyObj) }),
        res
      );
      return res;
    };

    // GET 快照含全部新字段
    const getRes = makeMockHttpRes();
    await handler(makeMockHttpReq({ method: 'GET' }), getRes);
    assert.equal(getRes.statusCode, 200);
    const snap = getRes.json();
    assert.equal(snap.version, '1.5.0');
    assert.equal(snap.builtinProfiles.length, 3);
    assert.equal(snap.defaultSafetyKeywords.length, 18);
    assert.equal(snap.diagnostics.length, 1);
    assert.equal(snap.diagnosticsPath, diagPath);

    // save 拦截非法 ReDoS 正则返回 400
    const badRegexRes = await callPost({
      op: 'save',
      settings: {
        customDenyPatterns: [{ id: 'evil', pattern: '(a+)+$', flags: 'i', reason: 'redos' }],
      },
    });
    assert.equal(badRegexRes.statusCode, 400);
    assert.match(badRegexRes.json().error, /ReDoS|嵌套量词/);

    // test_model: ok / warn (unlisted effort) / error / timeout
    const probeOk = await callPost({ op: 'test_model', provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' });
    assert.equal(probeOk.statusCode, 200);
    assert.equal(probeOk.json().result.status, 'ok');
    assert.equal(probeOk.json().result.inCatalog, true);

    const probeWarn = await callPost({ op: 'test_model', provider: 'openai', model: 'gpt-5', reasoningEffort: 'ultra' });
    assert.equal(probeWarn.statusCode, 200);
    assert.equal(probeWarn.json().result.status, 'warn');

    const probeErr = await callPost({ op: 'test_model', provider: 'bad', model: 'missing' });
    assert.equal(probeErr.statusCode, 200);
    assert.equal(probeErr.json().result.ok, false);
    assert.equal(probeErr.json().result.status, 'error');

    const probeTimeout = await testModelAvailability(hostCtx, { provider: 'openai', model: 'slow-model' }, 220);
    assert.equal(probeTimeout.ok, false);
    assert.equal(probeTimeout.code, 'TIMEOUT');

    // test_models: 批量校验 + 超 14 条返回 400
    const batchRes = await callPost({
      op: 'test_models',
      items: [
        { role: 'plan', provider: 'openai', model: 'gpt-5' },
        { role: 'audit', provider: 'bad', model: 'x' },
      ],
    });
    assert.equal(batchRes.statusCode, 200);
    assert.equal(batchRes.json().results.length, 2);
    assert.equal(batchRes.json().results[0].status, 'ok');
    assert.equal(batchRes.json().results[1].status, 'error');

    const tooManyRes = await callPost({
      op: 'test_models',
      items: Array.from({ length: 15 }, () => ({ provider: 'openai', model: 'gpt-5' })),
    });
    assert.equal(tooManyRes.statusCode, 400);

    // clear_diagnostics
    const clearDiagRes = await callPost({ op: 'clear_diagnostics' });
    assert.equal(clearDiagRes.statusCode, 200);
    assert.equal(clearDiagRes.json().diagnostics.length, 0);

    // save 角色模型后测试 profile_apply(preserveRoleModels=true/false) + profile_save + profile_delete
    await callPost({
      op: 'save',
      settings: {
        roleModels: { plan: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
        protectedPaths: ['.env'],
      },
    });

    const applyKeepRes = await callPost({
      op: 'profile_apply',
      profileId: 'builtin:strict-prod',
      preserveRoleModels: true,
    });
    assert.equal(applyKeepRes.statusCode, 200);
    assert.equal(applyKeepRes.json().settings.deleteGuardMode, 'deny');
    assert.equal(applyKeepRes.json().settings.minAuditLength, 16);
    assert.deepEqual(applyKeepRes.json().settings.roleModels.plan, {
      provider: 'openai',
      model: 'gpt-5',
      reasoningEffort: 'high',
    });

    const profSaveRes = await callPost({
      op: 'profile_save',
      profile: { name: '我的生产情景', description: '自定义测试' },
    });
    assert.equal(profSaveRes.statusCode, 200);
    const savedProfId = profSaveRes.json().profile.id;
    assert.ok(savedProfId.startsWith('user:'));

    // 禁止删除内置情景
    const delBuiltinRes = await callPost({ op: 'profile_delete', profileId: 'builtin:balanced' });
    assert.equal(delBuiltinRes.statusCode, 400);

    // 删除自定义情景成功
    const delUserRes = await callPost({ op: 'profile_delete', profileId: savedProfId });
    assert.equal(delUserRes.statusCode, 200);
    assert.equal(delUserRes.json().settings.profiles.length, 0);

    // import: policy-only 保留现有 roleModels
    const importPolicyRes = await callPost({
      op: 'import',
      mode: 'policy-only',
      payload: {
        format: 'six-step-settings-export',
        version: 1,
        settings: {
          defaultTeamMode: 'auto',
          maxRetries: 5,
          roleModels: { plan: null },
        },
      },
    });
    assert.equal(importPolicyRes.statusCode, 200);
    assert.equal(importPolicyRes.json().settings.defaultTeamMode, 'auto');
    assert.equal(importPolicyRes.json().settings.maxRetries, 5);
    assert.equal(importPolicyRes.json().settings.roleModels.plan.model, 'gpt-5');

    // import: replace 覆盖 roleModels
    const importReplaceRes = await callPost({
      op: 'import',
      mode: 'replace',
      payload: {
        defaultTeamMode: 'team-3',
        deleteGuardMode: 'ask',
        protectedPaths: ['.git'],
        roleModels: { plan: null },
      },
    });
    assert.equal(importReplaceRes.statusCode, 200);
    assert.equal(importReplaceRes.json().settings.roleModels.plan, null);

    // preview_workspace: 只读合并并报告越权降级，相对路径返 400
    const badWsRes = await callPost({ op: 'preview_workspace', workspaceDir: 'relative/dir' });
    assert.equal(badWsRes.statusCode, 400);

    const prevWsRes = await callPost({ op: 'preview_workspace', workspaceDir: wsDir });
    assert.equal(prevWsRes.statusCode, 200);
    const preview = prevWsRes.json().preview;
    assert.equal(preview.exists, true);
    assert.equal(preview.workspaceApplied, true);
    assert.equal(preview.effectiveSettings.defaultTeamMode, 'team-6');
    assert.equal(preview.effectiveSettings.deleteGuardMode, 'ask'); // 未被降级为 off
    assert.ok(preview.effectiveSettings.protectedPaths.includes('.git'));
    assert.ok(preview.effectiveSettings.protectedPaths.includes('prisma/migrations'));
    assert.ok(preview.blockedOverrides.some((b) => b.key === 'deleteGuardMode'));
    assert.ok(preview.blockedOverrides.some((b) => b.key === 'ignoredSafetyKeywords'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
