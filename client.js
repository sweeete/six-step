/**
 * dsh-six-step — Client 插件（v1.5.0）：
 *   在 DSH 设置侧边栏注册「六步思考」5 分页签可视化操作面板（settings.section / settings.section.icon）
 *   及插件详情配置页（plugins.bundle.config）：
 *     1. 模型与角色（7 类角色模型与推理强度、单条/批量零 Token 探测、每角色补充指令、回退策略）
 *     2. 流程与审计（团队模式、复杂度阈值、熔断轮次、审计门禁模式、实证字数、第 9+ 条扩展审计清单）
 *     3. 安全守卫（删除守卫模式、18 词开关与自定义安全词、高危保护路径、自定义黑名单正则实时校验、.six-step.json 覆盖与只读合并预览）
 *     4. 路由诊断（一键批量校验 + 最近 50 条脱敏路由/守卫命中记录表）
 *     5. 情景与导入导出（3 套内置模板、自定义情景管理、JSON 导出下载/复制与文件/粘贴导入）
 * 纯手写零构建 JS，仅使用宿主 React 的 6 个基础 API（createElement/useState/useEffect/useCallback/useMemo/useRef）。
 */
window.__ModuleLoader__.load({ id: 'dsh-six-step', factory: (() => {
  var __SIX_STEP_BOOT__ = {
    scriptSrc: (typeof document !== 'undefined' && document && document.currentScript && document.currentScript.src) || '',
    baseURI: (typeof document !== 'undefined' && document && document.baseURI) || '',
    href: (typeof location !== 'undefined' && location && location.href) || '',
  };

  return (require) => {
    var React = require('react');
    var PACKAGE_NAME = 'dsh-six-step';
    var API_ROUTE = '/six-step-settings-api';
    var inject = [];

    var TABS = [
      { id: 'models', label: '模型与角色' },
      { id: 'workflow', label: '流程与审计' },
      { id: 'safety', label: '安全守卫' },
      { id: 'diagnostics', label: '路由诊断' },
      { id: 'profiles', label: '情景与导入导出' },
    ];

    var DEFAULT_SAFETY_KEYWORDS = [
      'permission', 'config', 'agent', 'password', 'token', 'secret', 'key', 'certificate',
      'root', 'sudo', 'admin', 'firewall', 'network', 'database',
      '权限', '配置', '密钥', '证书',
    ];

    var DEFAULT_ROLES = [
      {
        id: 'plan',
        group: 'team-3',
        prefix: 'six-plan',
        title: '规划分析（步骤 1–4）',
        shortTitle: '规划分析',
        description: 'team-3 模式下连贯完成【WHAT】/【WHY】/【HOW】/【DIVIDE】四步分析与原子任务拆分（规划者不动手）。',
      },
      {
        id: 'what',
        group: 'team-6',
        prefix: 'six-what',
        title: '第 1 步 · 是什么（WHAT）',
        shortTitle: '是什么',
        description: 'team-6 模式下逐字全量拆解用户输入、字面事实与潜台词。',
      },
      {
        id: 'why',
        group: 'team-6',
        prefix: 'six-why',
        title: '第 2 步 · 为什么（WHY）',
        shortTitle: '为什么',
        description: 'team-6 模式下研判用户动机、背景与真实意图判据。',
      },
      {
        id: 'how',
        group: 'team-6',
        prefix: 'six-how',
        title: '第 3 步 · 怎么做（HOW）',
        shortTitle: '怎么做',
        description: 'team-6 模式下制定最优执行方案、完成标准与防误删设计。',
      },
      {
        id: 'divide',
        group: 'team-6',
        prefix: 'six-divide',
        title: '第 4 步 · 任务划分（DIVIDE）',
        shortTitle: '任务划分',
        description: 'team-6 模式下将方案拆解为极细原子子任务与依赖清单。',
      },
      {
        id: 'execute',
        group: 'shared',
        prefix: 'six-execute',
        title: '第 5 步 · 执行（EXECUTE）',
        shortTitle: '执行',
        description: 'team-3 / team-6 通用：严格按【DIVIDE】子任务清单逐项动手实施与验证。',
      },
      {
        id: 'audit',
        group: 'shared',
        prefix: 'six-audit',
        title: '第 6 步 · 独立审计（AUDIT）',
        shortTitle: '独立审计',
        description: 'team-3 / team-6 通用：按 8 条清单逐项核验实证并把关收工质量。',
      },
    ];

    var ROLE_IDS = ['plan', 'what', 'why', 'how', 'divide', 'execute', 'audit'];
    var GROUP_ORDER = ['team-3', 'team-6', 'shared'];
    var DEFAULT_GROUP_META = {
      'team-3': {
        id: 'team-3',
        title: 'team-3 精简团队 · 规划阶段',
        description: '默认 3 阶段团队（six-plan → six-execute → six-audit）中负责步骤 1–4 规划分析的角色。',
      },
      'team-6': {
        id: 'team-6',
        title: 'team-6 满编团队 · 分步角色',
        description: '6 角色满编团队中分别负责步骤 1–4 的四个独立角色。',
      },
      shared: {
        id: 'shared',
        title: '通用角色 · 执行与独立审计',
        description: 'team-3 与 team-6 共用的执行专员与独立审计员。',
      },
    };

    var DEFAULT_BUILTIN_PROFILES = [
      {
        id: 'builtin:balanced',
        builtin: true,
        name: '标准平衡·默认',
        description: '默认推荐：team-3、复杂度阈值 2、严格独立审计（≥8 字）、删除 ask 确认。',
      },
      {
        id: 'builtin:strict-prod',
        builtin: true,
        name: '高安生产守护',
        description: '高危仓库专用：team-6、阈值 1、删除 deny、保护 .git/.env/锁文件、≥16 字实证 + 回滚核验。',
      },
      {
        id: 'builtin:fast-dev',
        builtin: true,
        name: '轻量极速开发',
        description: '本地原型探索：team-3、阈值 3、2 轮快熔断、审计 warn（≥4 字）、保护 .git。',
      },
    ];

    var THEME = {
      surface: 'var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.05))',
      card: 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.08))',
      inputBg: 'var(--dsw-alias-bg-layer-1, transparent)',
      border: 'var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))',
      borderSubtle: 'var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.16))',
      text: 'var(--dsw-alias-label-primary, inherit)',
      secondary: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.9))',
      muted: 'var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.78))',
      accent: 'var(--dsw-alias-button-primary-fill, #4f7cff)',
      accentText: 'var(--dsw-alias-button-primary-label, #ffffff)',
      badgeBg: 'var(--dsw-alias-bg-layer-3, rgba(79, 124, 255, 0.14))',
      warnBg: 'rgba(234, 179, 8, 0.14)',
      warnBorder: 'rgba(234, 179, 8, 0.45)',
      warnText: '#b45309',
      errorBg: 'rgba(239, 68, 68, 0.12)',
      errorBorder: 'rgba(239, 68, 68, 0.42)',
      errorText: '#dc2626',
      okBg: 'rgba(34, 197, 94, 0.12)',
      okBorder: 'rgba(34, 197, 94, 0.40)',
      okText: '#15803d',
    };

    function detectAppBase() {
      var strip = function (p) { return String(p || '').replace(/\/+$/, ''); };
      var fromPath = function (p) {
        var m = /^(.*?)\/plugins\//.exec(String(p || ''));
        return m ? strip(m[1]) : null;
      };
      try {
        if (__SIX_STEP_BOOT__.scriptSrc) {
          var base = fromPath(new URL(__SIX_STEP_BOOT__.scriptSrc, __SIX_STEP_BOOT__.baseURI || __SIX_STEP_BOOT__.href || 'http://localhost/').pathname);
          if (base !== null) return base;
        }
      } catch (e) {}
      try {
        if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
          var list = document.querySelectorAll('script[src]');
          for (var i = 0; i < list.length; i++) {
            var src = list[i] && list[i].src;
            if (!src) continue;
            var b = fromPath(new URL(src, document.baseURI || __SIX_STEP_BOOT__.href || 'http://localhost/').pathname);
            if (b !== null) return b;
          }
        }
      } catch (e) {}
      return '';
    }

    var APP_BASE = detectAppBase();

    function absAppPath(path) {
      var s = String(path || '');
      if (!s || s[0] !== '/' || s[1] === '/') return s;
      if (!APP_BASE || s === APP_BASE || s.indexOf(APP_BASE + '/') === 0) return s;
      return APP_BASE + s;
    }

    function routeKey(provider, model) {
      if (!provider || !model) return '';
      return provider + '\0' + model;
    }

    function parseRouteKey(key) {
      if (!key || typeof key !== 'string') return null;
      var idx = key.indexOf('\0');
      if (idx <= 0 || idx === key.length - 1) return null;
      return { provider: key.slice(0, idx), model: key.slice(idx + 1) };
    }

    function emptySettings() {
      return {
        version: 1,
        fallbackToLead: true,
        roleModels: {
          plan: null, what: null, why: null, how: null, divide: null, execute: null, audit: null,
        },
        defaultTeamMode: 'team-3',
        roleExtraPrompts: {
          plan: '', what: '', why: '', how: '', divide: '', execute: '', audit: '',
        },
        maxRetries: 3,
        complexityThreshold: 2,
        extraSafetyKeywords: [],
        ignoredSafetyKeywords: [],
        auditGateMode: 'strict',
        minAuditLength: 8,
        deleteGuardMode: 'ask',
        protectedPaths: [],
        customDenyPatterns: [],
        customAuditItems: [],
        allowWorkspaceOverride: true,
        activeProfileId: 'builtin:balanced',
        profiles: [],
        updatedAt: null,
      };
    }

    function cloneSettings(src) {
      var base = emptySettings();
      if (!src || typeof src !== 'object') return base;
      base.fallbackToLead = src.fallbackToLead !== false;
      base.defaultTeamMode =
        src.defaultTeamMode === 'team-6' || src.defaultTeamMode === 'auto'
          ? src.defaultTeamMode
          : 'team-3';
      base.maxRetries = typeof src.maxRetries === 'number' ? src.maxRetries : 3;
      base.complexityThreshold = typeof src.complexityThreshold === 'number' ? src.complexityThreshold : 2;
      base.auditGateMode = src.auditGateMode === 'warn' ? 'warn' : 'strict';
      base.minAuditLength = typeof src.minAuditLength === 'number' ? src.minAuditLength : 8;
      base.deleteGuardMode =
        src.deleteGuardMode === 'deny' || src.deleteGuardMode === 'off'
          ? src.deleteGuardMode
          : 'ask';
      base.allowWorkspaceOverride = src.allowWorkspaceOverride !== false;
      base.activeProfileId = typeof src.activeProfileId === 'string' && src.activeProfileId
        ? src.activeProfileId
        : 'builtin:balanced';
      base.updatedAt = typeof src.updatedAt === 'string' ? src.updatedAt : null;

      var rm = src.roleModels && typeof src.roleModels === 'object' ? src.roleModels : {};
      var rep = src.roleExtraPrompts && typeof src.roleExtraPrompts === 'object' ? src.roleExtraPrompts : {};
      for (var i = 0; i < ROLE_IDS.length; i++) {
        var r = ROLE_IDS[i];
        var item = rm[r];
        if (item && typeof item === 'object' && item.provider && item.model) {
          base.roleModels[r] = item.reasoningEffort
            ? { provider: String(item.provider), model: String(item.model), reasoningEffort: String(item.reasoningEffort) }
            : { provider: String(item.provider), model: String(item.model) };
        } else {
          base.roleModels[r] = null;
        }
        base.roleExtraPrompts[r] = typeof rep[r] === 'string' ? rep[r] : '';
      }

      if (Array.isArray(src.extraSafetyKeywords)) {
        base.extraSafetyKeywords = src.extraSafetyKeywords.map(String);
      }
      if (Array.isArray(src.ignoredSafetyKeywords)) {
        base.ignoredSafetyKeywords = src.ignoredSafetyKeywords.map(String);
      }
      if (Array.isArray(src.protectedPaths)) {
        base.protectedPaths = src.protectedPaths.map(String);
      }
      if (Array.isArray(src.customDenyPatterns)) {
        base.customDenyPatterns = src.customDenyPatterns.map(function (p) {
          return {
            id: String((p && p.id) || ''),
            pattern: String((p && p.pattern) || ''),
            flags: typeof (p && p.flags) === 'string' ? p.flags : 'i',
            reason: String((p && p.reason) || ''),
            enabled: p && p.enabled === false ? false : true,
          };
        });
      }
      if (Array.isArray(src.customAuditItems)) {
        base.customAuditItems = src.customAuditItems.map(function (a) {
          return {
            id: String((a && a.id) || ''),
            title: String((a && a.title) || ''),
            description: String((a && a.description) || ''),
            enabled: a && a.enabled === false ? false : true,
            allowNA: Boolean(a && a.allowNA),
          };
        });
      }
      if (Array.isArray(src.profiles)) {
        base.profiles = src.profiles.map(function (prof) {
          return {
            id: String((prof && prof.id) || ''),
            name: String((prof && prof.name) || ''),
            description: String((prof && prof.description) || ''),
            updatedAt: prof && prof.updatedAt ? String(prof.updatedAt) : null,
            config: prof && prof.config ? prof.config : {},
          };
        });
      }
      return base;
    }

    function stableComparable(s) {
      var c = cloneSettings(s);
      c.updatedAt = null;
      return JSON.stringify(c);
    }

    function settingsEqual(a, b) {
      if (!a || !b) return false;
      return stableComparable(a) === stableComparable(b);
    }

    // 前端实时正则语法与简易嵌套量词 ReDoS 检查
    function checkClientRegex(pattern, flags) {
      var p = String(pattern || '').trim();
      if (!p) return '正则不能为空';
      if (p.length > 300) return '正则长度超过 300 字符上限';
      var f = typeof flags === 'string' ? flags : 'i';
      for (var i = 0; i < f.length; i++) {
        if (f[i] !== 'i' && f[i] !== 'm' && f[i] !== 'u') {
          return '非法标志 "' + f[i] + '"（仅允许 i/m/u）';
        }
      }
      if (/\\[1-9]|\\k</.test(p)) {
        return '禁止使用反向引用（ReDoS 风险）';
      }
      if (/\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\d+,\d*\})/.test(p)) {
        return '检测到嵌套量词（如 (a+)+），存在 ReDoS 风险';
      }
      try {
        new RegExp(p, f);
      } catch (e) {
        return '语法错误：' + (e && e.message ? e.message : String(e));
      }
      return '';
    }

    function normalizeRemoteCatalogGroups(raw) {
      var groups = [];
      var source = raw && raw.ok && raw.value && Array.isArray(raw.value.groups)
        ? raw.value.groups
        : (raw && Array.isArray(raw.groups) ? raw.groups : []);
      for (var i = 0; i < source.length; i++) {
        var g = source[i];
        if (!g || !g.id || !Array.isArray(g.models)) continue;
        var models = [];
        for (var j = 0; j < g.models.length; j++) {
          var m = g.models[j];
          if (!m || !m.id) continue;
          models.push({
            provider: String(g.id),
            providerName: String(g.name || g.id),
            id: String(m.id),
            name: String(m.name || m.id),
            description: typeof m.description === 'string' ? m.description : undefined,
            reasoning: m.reasoning && Array.isArray(m.reasoning.efforts) && m.reasoning.efforts.length > 0
              ? m.reasoning
              : undefined,
          });
        }
        if (models.length > 0) {
          groups.push({ id: String(g.id), name: String(g.name || g.id), models: models });
        }
      }
      return groups;
    }

    function buildModelIndex(groups) {
      var map = {};
      var count = 0;
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        var list = g && Array.isArray(g.models) ? g.models : [];
        for (var j = 0; j < list.length; j++) {
          var m = list[j];
          if (!m || !m.id) continue;
          var pid = m.provider || g.id;
          map[routeKey(pid, m.id)] = m;
          count++;
        }
      }
      return { map: map, count: count };
    }

    function formatModelLabel(m) {
      if (!m) return '';
      if (!m.name || m.name === m.id) return m.id;
      return m.name + ' (' + m.id + ')';
    }

    function formatShortTime(ts) {
      if (!ts) return '-';
      try {
        var d = new Date(ts);
        if (isNaN(d.getTime())) return String(ts);
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      } catch (e) {
        return String(ts);
      }
    }

    function parseJsonResponse(res) {
      if (!res) return Promise.reject(new Error('空响应'));
      if (typeof res.text === 'function') {
        return res.text().then(function (rawText) {
          var text = typeof rawText === 'string' ? rawText : '';
          var trimmed = text.trim();
          var data = null;
          if (trimmed) {
            try {
              data = JSON.parse(trimmed);
            } catch (e) {
              var snippet = trimmed.replace(/\s+/g, ' ').slice(0, 160);
              throw new Error('HTTP ' + (res.status || 0) + (snippet ? ': ' + snippet : ': 响应不是合法 JSON'));
            }
          }
          if (!res.ok) {
            var errMsg = (data && data.error) ? data.error : ('HTTP ' + (res.status || 0) + (trimmed ? ': ' + trimmed.slice(0, 120) : ''));
            throw new Error(errMsg);
          }
          return data;
        });
      }
      if (!res.ok) return Promise.reject(new Error('HTTP ' + (res.status || 0)));
      return res.json();
    }

    function SixStepNavIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 16;
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          xmlns: 'http://www.w3.org/2000/svg',
          'aria-hidden': 'true',
          style: { display: 'block', flexShrink: 0 },
        },
        React.createElement('polygon', {
          points: '8,1.25 13.85,4.62 13.85,11.38 8,14.75 2.15,11.38 2.15,4.62',
          stroke: 'currentColor',
          strokeWidth: '1.35',
          strokeLinejoin: 'round',
          fill: 'none',
        }),
        React.createElement('circle', { cx: '8', cy: '4.3', r: '1.05', fill: 'currentColor' }),
        React.createElement('circle', { cx: '11.2', cy: '6.15', r: '1.05', fill: 'currentColor' }),
        React.createElement('circle', { cx: '11.2', cy: '9.85', r: '1.05', fill: 'currentColor' }),
        React.createElement('circle', { cx: '8', cy: '11.7', r: '1.05', fill: 'currentColor' }),
        React.createElement('circle', { cx: '4.8', cy: '9.85', r: '1.05', fill: 'currentColor' }),
        React.createElement('circle', { cx: '4.8', cy: '6.15', r: '1.05', fill: 'currentColor' })
      );
    }

    function SixStepSettingsPanel(props) {
      var ctx = props && props.ctx;
      var initialTab = (props && typeof props.initialTab === 'string') ? props.initialTab : 'models';

      var activeTabState = React.useState(initialTab);
      var activeTab = activeTabState[0];
      var setActiveTab = activeTabState[1];

      var loadingState = React.useState(true);
      var loading = loadingState[0];
      var setLoading = loadingState[1];

      var savingState = React.useState(false);
      var saving = savingState[0];
      var setSaving = savingState[1];

      var savedState = React.useState(emptySettings);
      var saved = savedState[0];
      var setSaved = savedState[1];

      var draftState = React.useState(emptySettings);
      var draft = draftState[0];
      var setDraft = draftState[1];

      var rolesState = React.useState(DEFAULT_ROLES);
      var roles = rolesState[0];
      var setRoles = rolesState[1];

      var groupMetaState = React.useState(DEFAULT_GROUP_META);
      var groupMeta = groupMetaState[0];
      var setGroupMeta = groupMetaState[1];

      var builtinProfilesState = React.useState(DEFAULT_BUILTIN_PROFILES);
      var builtinProfiles = builtinProfilesState[0];
      var setBuiltinProfiles = builtinProfilesState[1];

      var defaultKeywordsState = React.useState(DEFAULT_SAFETY_KEYWORDS);
      var defaultKeywords = defaultKeywordsState[0];
      var setDefaultKeywords = defaultKeywordsState[1];

      var catalogState = React.useState({ groups: [], failures: [], roleAvailability: {} });
      var catalog = catalogState[0];
      var setCatalog = catalogState[1];

      var diagnosticsState = React.useState([]);
      var diagnostics = diagnosticsState[0];
      var setDiagnostics = diagnosticsState[1];

      var globalSubagentState = React.useState({ defaultRoute: null });
      var globalSubagent = globalSubagentState[0];
      var setGlobalSubagent = globalSubagentState[1];

      var metaState = React.useState({ settingsPath: '', diagnosticsPath: '', version: '1.5.0' });
      var meta = metaState[0];
      var setMeta = metaState[1];

      var statusState = React.useState({ kind: 'idle', text: '' });
      var status = statusState[0];
      var setStatus = statusState[1];

      // Tab 1 / Tab 4 局部状态：模型探测结果与角色指令展开态
      var probeResultsState = React.useState(function () {
        return (props && props.initialProbeResults && typeof props.initialProbeResults === 'object')
          ? Object.assign({}, props.initialProbeResults)
          : {};
      });
      var probeResults = probeResultsState[0];
      var setProbeResults = probeResultsState[1];

      var probingAllState = React.useState(false);
      var probingAll = probingAllState[0];
      var setProbingAll = probingAllState[1];

      var expandedPromptState = React.useState({});
      var expandedPrompts = expandedPromptState[0];
      var setExpandedPrompts = expandedPromptState[1];

      // Tab 2 局部状态：minAuditLength 受控字符串编辑态 + 新增扩展审计项草稿
      var minAuditTextState = React.useState(String(emptySettings().minAuditLength));
      var minAuditText = minAuditTextState[0];
      var setMinAuditText = minAuditTextState[1];

      var newAuditState = React.useState({ id: '', title: '', description: '', allowNA: false });
      var newAudit = newAuditState[0];
      var setNewAudit = newAuditState[1];

      // Tab 3 局部状态：安全词/保护路径/黑名单正则输入与工作区预览
      var newKwState = React.useState('');
      var newKw = newKwState[0];
      var setNewKw = newKwState[1];

      var newPathState = React.useState('');
      var newPath = newPathState[0];
      var setNewPath = newPathState[1];

      var newDenyState = React.useState({ id: '', pattern: '', flags: 'i', reason: '' });
      var newDeny = newDenyState[0];
      var setNewDeny = newDenyState[1];

      var previewDirState = React.useState('');
      var previewDir = previewDirState[0];
      var setPreviewDir = previewDirState[1];

      var previewLoadingState = React.useState(false);
      var previewLoading = previewLoadingState[0];
      var setPreviewLoading = previewLoadingState[1];

      var previewResultState = React.useState(null);
      var previewResult = previewResultState[0];
      var setPreviewResult = previewResultState[1];

      // Tab 4 局部状态：诊断类型筛选
      var diagFilterState = React.useState('all');
      var diagFilter = diagFilterState[0];
      var setDiagFilter = diagFilterState[1];

      // Tab 5 局部状态：情景与导入导出
      var preserveModelsState = React.useState(true);
      var preserveModels = preserveModelsState[0];
      var setPreserveModels = preserveModelsState[1];

      var newProfileState = React.useState({ name: '', description: '' });
      var newProfile = newProfileState[0];
      var setNewProfile = newProfileState[1];

      var importModeState = React.useState('replace');
      var importMode = importModeState[0];
      var setImportMode = importModeState[1];

      var importTextState = React.useState('');
      var importText = importTextState[0];
      var setImportText = importTextState[1];

      var dirty = !settingsEqual(saved, draft);
      var dirtyRef = React.useRef(dirty);
      dirtyRef.current = dirty;
      var generationRef = React.useRef(0);

      var applySnapshotFromResponse = React.useCallback(function (data, keepDraft) {
        if (!data || typeof data !== 'object') return;
        var nextSettings = cloneSettings(data.settings);
        if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles);
        if (data.roleGroups && typeof data.roleGroups === 'object') setGroupMeta(data.roleGroups);
        if (Array.isArray(data.builtinProfiles) && data.builtinProfiles.length > 0) {
          setBuiltinProfiles(data.builtinProfiles);
        }
        if (Array.isArray(data.defaultSafetyKeywords) && data.defaultSafetyKeywords.length > 0) {
          setDefaultKeywords(data.defaultSafetyKeywords);
        }
        if (Array.isArray(data.diagnostics)) {
          setDiagnostics(data.diagnostics);
        }
        if (data.catalog) {
          setCatalog({
            groups: Array.isArray(data.catalog.groups) ? data.catalog.groups : [],
            failures: Array.isArray(data.catalog.failures) ? data.catalog.failures : [],
            roleAvailability: data.catalog.roleAvailability || {},
          });
        }
        if (data.globalSubagent) setGlobalSubagent(data.globalSubagent);
        setMeta({
          settingsPath: String(data.settingsPath || ''),
          diagnosticsPath: String(data.diagnosticsPath || ''),
          version: String(data.version || '1.5.0'),
        });
        setSaved(nextSettings);
        if (!keepDraft) {
          setDraft(cloneSettings(nextSettings));
          setMinAuditText(String(nextSettings.minAuditLength));
        }
      }, []);

      var postApi = React.useCallback(function (payload) {
        var fetchFn = typeof fetch === 'function' ? fetch : null;
        if (!fetchFn) {
          return Promise.reject(new Error('当前环境不支持 fetch'));
        }
        return fetchFn(absAppPath(API_ROUTE), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (res) {
          return parseJsonResponse(res).then(function (data) {
            if (!data || data.ok !== true) {
              throw new Error((data && data.error) || ('HTTP ' + res.status));
            }
            return data;
          });
        });
      }, []);

      var loadData = React.useCallback(function (opts) {
        var keepDraftIfDirty = Boolean(opts && opts.keepDraftIfDirty);
        var gen = ++generationRef.current;
        setLoading(true);

        var fetchFn = typeof fetch === 'function' ? fetch : null;
        if (!fetchFn) {
          setLoading(false);
          setStatus({ kind: 'error', text: '当前运行环境不支持 fetch，无法读取六步配置。' });
          return Promise.resolve();
        }

        return fetchFn(absAppPath(API_ROUTE), {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        })
          .then(parseJsonResponse)
          .then(function (data) {
            if (gen !== generationRef.current) return null;
            if (!data || data.ok !== true) {
              throw new Error((data && data.error) || '接口返回异常');
            }
            var nextGroups = (data.catalog && Array.isArray(data.catalog.groups)) ? data.catalog.groups : [];
            var finish = function (groups) {
              if (gen !== generationRef.current) return;
              var merged = Object.assign({}, data, {
                catalog: Object.assign({}, data.catalog || {}, { groups: groups }),
              });
              applySnapshotFromResponse(merged, keepDraftIfDirty && dirtyRef.current);
              setLoading(false);
              if (opts && opts.manualRefresh) {
                setStatus({ kind: 'ok', text: '已刷新可用模型目录、当前配置与诊断记录。' });
              }
            };

            if (nextGroups.length === 0) {
              var remote = ctx && (typeof ctx.get === 'function' ? ctx.get('remote') : ctx.remote);
              if (remote && remote.models && typeof remote.models.catalog === 'function') {
                return Promise.resolve(remote.models.catalog())
                  .then(function (remoteRes) {
                    var fallbackGroups = normalizeRemoteCatalogGroups(remoteRes);
                    finish(fallbackGroups.length > 0 ? fallbackGroups : nextGroups);
                  })
                  .catch(function () { finish(nextGroups); });
              }
            }
            finish(nextGroups);
            return null;
          })
          .catch(function (err) {
            if (gen !== generationRef.current) return;
            setLoading(false);
            setStatus({
              kind: 'error',
              text: '加载配置失败：' + (err && err.message ? err.message : String(err)) + '（请确认 Host 侧 six-step-settings-host 已挂载）',
            });
          });
      }, [ctx, applySnapshotFromResponse]);

      React.useEffect(function () {
        loadData({ keepDraftIfDirty: false });
        var unsubs = [];
        try {
          var remote = ctx && (typeof ctx.get === 'function' ? ctx.get('remote') : ctx.remote);
          if (remote && typeof remote.$on === 'function') {
            var events = ['llm/adapters-updated', 'llm/models-updated', 'settings/document-updated'];
            for (var i = 0; i < events.length; i++) {
              var off = remote.$on(events[i], function () {
                loadData({ keepDraftIfDirty: true });
              });
              if (typeof off === 'function') unsubs.push(off);
            }
          }
        } catch (e) {}
        return function () {
          generationRef.current += 1;
          for (var j = 0; j < unsubs.length; j++) {
            try { unsubs[j](); } catch (e) {}
          }
        };
      }, [ctx, loadData]);

      var modelIndex = React.useMemo(function () {
        return buildModelIndex(catalog.groups || []);
      }, [catalog.groups]);

      // 更新草稿辅助
      var updateDraft = function (mutator) {
        setStatus({ kind: 'idle', text: '' });
        setDraft(function (prev) {
          var next = cloneSettings(prev);
          mutator(next);
          return next;
        });
      };

      // --- 通用底部保存/放弃 ---
      var handleDiscard = function () {
        setDraft(cloneSettings(saved));
        setMinAuditText(String(saved.minAuditLength));
        setStatus({ kind: 'idle', text: '已放弃未保存的修改。' });
      };

      var handleSave = function () {
        if (saving || loading || !dirty) return;
        // 保存前先做前端自定义正则校验提示
        for (var i = 0; i < draft.customDenyPatterns.length; i++) {
          var dp = draft.customDenyPatterns[i];
          var errMsg = checkClientRegex(dp.pattern, dp.flags);
          if (errMsg) {
            setStatus({ kind: 'error', text: '自定义黑名单规则 "' + (dp.id || '#' + (i + 1)) + '" 校验未通过：' + errMsg });
            return;
          }
        }
        setSaving(true);
        setStatus({ kind: 'idle', text: '正在保存配置…' });
        postApi({ op: 'save', settings: draft })
          .then(function (data) {
            applySnapshotFromResponse(data, false);
            setSaving(false);
            setStatus({ kind: 'ok', text: '配置已保存并立即生效（无需重启会话）。' });
          })
          .catch(function (err) {
            setSaving(false);
            setStatus({ kind: 'error', text: '保存失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      // --- Tab 1 动作：模型探测与角色操作 ---
      var handleProbeSingle = function (roleId) {
        var route = draft.roleModels[roleId];
        if (!route || !route.provider || !route.model) return;
        setProbeResults(function (prev) {
          var next = Object.assign({}, prev);
          next[roleId] = { loading: true };
          return next;
        });
        postApi({
          op: 'test_model',
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort || '',
        })
          .then(function (data) {
            setProbeResults(function (prev) {
              var next = Object.assign({}, prev);
              next[roleId] = Object.assign({ loading: false }, data.result || {});
              return next;
            });
          })
          .catch(function (err) {
            setProbeResults(function (prev) {
              var next = Object.assign({}, prev);
              next[roleId] = {
                loading: false,
                ok: false,
                status: 'error',
                message: err && err.message ? err.message : String(err),
              };
              return next;
            });
          });
      };

      var handleProbeAll = function () {
        var items = [];
        for (var i = 0; i < ROLE_IDS.length; i++) {
          var rid = ROLE_IDS[i];
          var r = draft.roleModels[rid];
          if (r && r.provider && r.model) {
            items.push({
              role: rid,
              provider: r.provider,
              model: r.model,
              reasoningEffort: r.reasoningEffort || '',
            });
          }
        }
        if (items.length === 0) {
          setStatus({ kind: 'idle', text: '当前全部 7 类角色均跟随主会话（Lead），无需额外校验模型。' });
          return;
        }
        setProbingAll(true);
        postApi({ op: 'test_models', items: items })
          .then(function (data) {
            var resList = Array.isArray(data.results) ? data.results : [];
            var map = {};
            var okCount = 0;
            var warnCount = 0;
            var errCount = 0;
            for (var j = 0; j < resList.length; j++) {
              var item = resList[j];
              if (item && item.role) map[item.role] = Object.assign({ loading: false }, item);
              if (item && item.status === 'ok') okCount++;
              else if (item && item.status === 'warn') warnCount++;
              else errCount++;
            }
            setProbeResults(function (prev) { return Object.assign({}, prev, map); });
            setProbingAll(false);
            setStatus({
              kind: errCount > 0 ? 'error' : (warnCount > 0 ? 'idle' : 'ok'),
              text: '批量校验完成：通过 ' + okCount + ' 项，告警 ' + warnCount + ' 项，异常 ' + errCount + ' 项。',
            });
          })
          .catch(function (err) {
            setProbingAll(false);
            setStatus({ kind: 'error', text: '批量校验失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      // --- Tab 3 动作：工作区只读预览 ---
      var handlePreviewWorkspace = function () {
        var dir = String(previewDir || '').trim();
        if (!dir) {
          setStatus({ kind: 'error', text: '请先输入要预览的工作区绝对路径。' });
          return;
        }
        setPreviewLoading(true);
        setPreviewResult(null);
        postApi({ op: 'preview_workspace', workspaceDir: dir })
          .then(function (data) {
            setPreviewLoading(false);
            setPreviewResult(data.preview || null);
          })
          .catch(function (err) {
            setPreviewLoading(false);
            setStatus({ kind: 'error', text: '预览失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      // --- Tab 4 动作：清空诊断 ---
      var handleClearDiagnostics = function () {
        postApi({ op: 'clear_diagnostics' })
          .then(function (data) {
            setDiagnostics(Array.isArray(data.diagnostics) ? data.diagnostics : []);
            setStatus({ kind: 'ok', text: '已清空诊断日志记录。' });
          })
          .catch(function (err) {
            setStatus({ kind: 'error', text: '清空诊断日志失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      // --- Tab 5 动作：情景与导入导出 ---
      var handleApplyProfile = function (profileId) {
        setSaving(true);
        postApi({ op: 'profile_apply', profileId: profileId, preserveRoleModels: preserveModels })
          .then(function (data) {
            applySnapshotFromResponse(data, false);
            setSaving(false);
            setStatus({ kind: 'ok', text: '已套用情景「' + profileId + '」并立即生效。' });
          })
          .catch(function (err) {
            setSaving(false);
            setStatus({ kind: 'error', text: '套用情景失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      var syncProfilesPreservingDraft = function (data) {
        if (dirtyRef.current) {
          applySnapshotFromResponse(data, true);
          var serverSettings = cloneSettings(data && data.settings);
          setDraft(function (prev) {
            var next = cloneSettings(prev);
            next.profiles = serverSettings.profiles;
            next.activeProfileId = serverSettings.activeProfileId;
            return next;
          });
        } else {
          applySnapshotFromResponse(data, false);
        }
      };

      var handleSaveProfile = function (existingProfile) {
        var name = existingProfile ? existingProfile.name : String(newProfile.name || '').trim();
        var desc = existingProfile ? existingProfile.description : String(newProfile.description || '').trim();
        if (!name) {
          setStatus({ kind: 'error', text: '请先填写自定义情景名称。' });
          return;
        }
        setSaving(true);
        postApi({
          op: 'profile_save',
          profile: {
            id: existingProfile ? existingProfile.id : undefined,
            name: name,
            description: desc,
            config: draft,
          },
        })
          .then(function (data) {
            syncProfilesPreservingDraft(data);
            setSaving(false);
            if (!existingProfile) setNewProfile({ name: '', description: '' });
            setStatus({ kind: 'ok', text: '自定义情景「' + name + '」已保存。' });
          })
          .catch(function (err) {
            setSaving(false);
            setStatus({ kind: 'error', text: '保存情景失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      var handleDeleteProfile = function (profileId, profileName) {
        setSaving(true);
        postApi({ op: 'profile_delete', profileId: profileId })
          .then(function (data) {
            syncProfilesPreservingDraft(data);
            setSaving(false);
            setStatus({ kind: 'ok', text: '已删除自定义情景「' + (profileName || profileId) + '」。' });
          })
          .catch(function (err) {
            setSaving(false);
            setStatus({ kind: 'error', text: '删除情景失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      var buildExportJson = function () {
        return JSON.stringify(
          {
            format: 'six-step-settings-export',
            version: 1,
            exportedAt: new Date().toISOString(),
            settings: draft,
          },
          null,
          2
        );
      };

      var handleDownloadExport = function () {
        try {
          var text = buildExportJson();
          if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
            var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'six-step-settings-' + new Date().toISOString().slice(0, 10) + '.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            setStatus({ kind: 'ok', text: '已生成并下载配置文件 JSON。' });
            return;
          }
          setStatus({ kind: 'idle', text: '当前环境不支持文件下载，请使用复制功能。' });
        } catch (e) {
          setStatus({ kind: 'error', text: '导出失败：' + (e && e.message ? e.message : String(e)) });
        }
      };

      var handleCopyExport = function () {
        var text = buildExportJson();
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text)
            .then(function () { setStatus({ kind: 'ok', text: '已复制配置 JSON 到剪贴板。' }); })
            .catch(function () { setStatus({ kind: 'error', text: '剪贴板写入被拒绝，请改用下载导出。' }); });
        } else {
          setStatus({ kind: 'idle', text: '当前环境不支持剪贴板 API，请使用下载导出。' });
        }
      };

      var handleImportFile = function (e) {
        var file = e && e.target && e.target.files && e.target.files[0];
        if (!file || typeof FileReader === 'undefined') return;
        var reader = new FileReader();
        reader.onload = function () {
          setImportText(String(reader.result || ''));
          setStatus({ kind: 'idle', text: '已读取文件 ' + file.name + '，点击「执行导入」生效。' });
        };
        reader.onerror = function () {
          setStatus({ kind: 'error', text: '读取本地 JSON 文件失败。' });
        };
        reader.readAsText(file, 'utf-8');
      };

      var handleRunImport = function () {
        var raw = String(importText || '').trim();
        if (!raw) {
          setStatus({ kind: 'error', text: '请先粘贴配置 JSON 或选择本地 .json 文件。' });
          return;
        }
        var parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (e) {
          setStatus({ kind: 'error', text: 'JSON 解析失败：' + (e && e.message ? e.message : String(e)) });
          return;
        }
        setSaving(true);
        postApi({ op: 'import', payload: parsed, mode: importMode })
          .then(function (data) {
            applySnapshotFromResponse(data, false);
            setSaving(false);
            setImportText('');
            setStatus({
              kind: 'ok',
              text: importMode === 'policy-only'
                ? '已按「仅导入策略」模式导入并生效（现有角色模型与自定义情景已保留）。'
                : '已按「完整替换」模式导入配置并立即生效。',
            });
          })
          .catch(function (err) {
            setSaving(false);
            setStatus({ kind: 'error', text: '导入失败：' + (err && err.message ? err.message : String(err)) });
          });
      };

      // --- 统一样式对象 ---
      var btnBase = {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '6px',
        padding: '6px 12px',
        borderRadius: '8px',
        fontSize: '12px',
        fontWeight: 500,
        cursor: 'pointer',
        border: '1px solid ' + THEME.border,
        background: THEME.card,
        color: THEME.text,
      };
      var smallBtn = Object.assign({}, btnBase, { padding: '4px 9px', fontSize: '11.5px' });
      var primaryBtn = Object.assign({}, btnBase, {
        background: THEME.accent,
        color: THEME.accentText,
        border: '1px solid transparent',
        opacity: (!dirty || saving || loading) ? 0.5 : 1,
        cursor: (!dirty || saving || loading) ? 'not-allowed' : 'pointer',
      });
      var inputStyle = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 10px',
        borderRadius: '8px',
        fontSize: '12px',
        background: THEME.inputBg,
        color: THEME.text,
        border: '1px solid ' + THEME.border,
        outline: 'none',
      };
      var cardSectionStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '14px',
        borderRadius: '12px',
        background: THEME.surface,
        border: '1px solid ' + THEME.borderSubtle,
      };

      var configuredCount = 0;
      for (var c = 0; c < ROLE_IDS.length; c++) {
        if (draft.roleModels[ROLE_IDS[c]]) configuredCount++;
      }

      var groups = catalog.groups || [];
      var failures = catalog.failures || [];

      var renderProbeBadge = function (probe) {
        if (!probe) return null;
        if (probe.loading) {
          return React.createElement('span', { style: { fontSize: '11px', color: THEME.muted } }, '探测中…');
        }
        var bg = probe.status === 'ok' ? THEME.okBg : (probe.status === 'warn' ? THEME.warnBg : THEME.errorBg);
        var bd = probe.status === 'ok' ? THEME.okBorder : (probe.status === 'warn' ? THEME.warnBorder : THEME.errorBorder);
        var fg = probe.status === 'ok' ? THEME.okText : (probe.status === 'warn' ? THEME.warnText : THEME.errorText);
        var label = probe.status === 'ok' ? '✓ 可用' : (probe.status === 'warn' ? '⚠ 告警' : '✗ 异常');
        var ms = typeof probe.latencyMs === 'number' ? ' · ' + probe.latencyMs + 'ms' : '';
        return React.createElement(
          'span',
          {
            title: probe.message || '',
            style: {
              fontSize: '11px',
              padding: '2px 7px',
              borderRadius: '999px',
              background: bg,
              border: '1px solid ' + bd,
              color: fg,
              whiteSpace: 'nowrap',
            },
          },
          label + ms
        );
      };

      // =====================================================================
      // Tab 1: 模型与角色
      // =====================================================================
      var renderRoleRow = function (role) {
        var current = draft.roleModels ? draft.roleModels[role.id] : null;
        var currentVal = current ? routeKey(current.provider, current.model) : '';
        var matchedModel = currentVal ? modelIndex.map[currentVal] : null;
        var isMissingInCatalog = Boolean(currentVal && !matchedModel && !loading);
        var efforts = matchedModel && matchedModel.reasoning && Array.isArray(matchedModel.reasoning.efforts)
          ? matchedModel.reasoning.efforts
          : [];
        var defaultEffort = matchedModel && matchedModel.reasoning ? matchedModel.reasoning.defaultEffort : undefined;
        var currentEffort = current && current.reasoningEffort ? current.reasoningEffort : '';
        var showEffortSelect = Boolean(current && (efforts.length > 0 || currentEffort));
        var hasCustomEffortNotListed = Boolean(
          currentEffort && !efforts.some(function (e) { return e && e.id === currentEffort; })
        );
        var probe = probeResults[role.id];
        var extraPrompt = (draft.roleExtraPrompts && draft.roleExtraPrompts[role.id]) || '';
        var isExpanded = Boolean(expandedPrompts[role.id]);

        return React.createElement(
          'div',
          {
            key: role.id,
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              padding: '12px 14px',
              borderRadius: '10px',
              background: THEME.card,
              border: '1px solid ' + (isMissingInCatalog ? THEME.warnBorder : THEME.borderSubtle),
            },
          },
          React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: '200px', flex: '1 1 260px' } },
              React.createElement(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                React.createElement('span', { style: { fontWeight: 600, fontSize: '13px', color: THEME.text } }, role.title),
                React.createElement(
                  'code',
                  {
                    style: {
                      fontSize: '11px',
                      padding: '1px 7px',
                      borderRadius: '999px',
                      background: THEME.badgeBg,
                      color: THEME.text,
                      border: '1px solid ' + THEME.borderSubtle,
                    },
                  },
                  role.prefix + '*'
                ),
                extraPrompt
                  ? React.createElement(
                      'span',
                      {
                        style: {
                          fontSize: '10.5px',
                          padding: '1px 6px',
                          borderRadius: '999px',
                          background: THEME.okBg,
                          border: '1px solid ' + THEME.okBorder,
                          color: THEME.okText,
                        },
                      },
                      '含补充指令'
                    )
                  : null,
                renderProbeBadge(probe)
              ),
              React.createElement('div', { style: { fontSize: '12px', color: THEME.muted, lineHeight: 1.45 } }, role.description)
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '260px', flex: '0 1 350px' } },
              React.createElement(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                React.createElement(
                  'select',
                  {
                    'aria-label': role.title + ' 模型选择',
                    value: currentVal,
                    disabled: loading || saving,
                    onChange: function (e) {
                      var val = e.target.value;
                      setProbeResults(function (prev) {
                        if (!prev || !prev[role.id]) return prev;
                        var next = Object.assign({}, prev);
                        delete next[role.id];
                        return next;
                      });
                      updateDraft(function (next) {
                        if (!val) {
                          next.roleModels[role.id] = null;
                          return;
                        }
                        var parsed = parseRouteKey(val);
                        if (!parsed) {
                          next.roleModels[role.id] = null;
                          return;
                        }
                        var prevRoute = next.roleModels[role.id];
                        var same = prevRoute && prevRoute.provider === parsed.provider && prevRoute.model === parsed.model;
                        var ef = same && prevRoute.reasoningEffort ? prevRoute.reasoningEffort : '';
                        next.roleModels[role.id] = ef
                          ? { provider: parsed.provider, model: parsed.model, reasoningEffort: ef }
                          : { provider: parsed.provider, model: parsed.model };
                      });
                    },
                    style: inputStyle,
                  },
                  React.createElement('option', { value: '' }, '跟随主会话（Lead）'),
                  isMissingInCatalog
                    ? React.createElement(
                        'optgroup',
                        { label: '已保存（当前不可用 / 未在目录中）' },
                        React.createElement('option', { value: currentVal }, '⚠ ' + current.provider + '/' + current.model + '（当前不可用）')
                      )
                    : null,
                  groups.map(function (g) {
                    return React.createElement(
                      'optgroup',
                      { key: g.id, label: g.name && g.name !== g.id ? g.name + ' (' + g.id + ')' : g.id },
                      (g.models || []).map(function (m) {
                        var val = routeKey(m.provider || g.id, m.id);
                        return React.createElement('option', { key: val, value: val }, formatModelLabel(m));
                      })
                    );
                  })
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    disabled: !current || loading || saving || Boolean(probe && probe.loading),
                    onClick: function () { handleProbeSingle(role.id); },
                    title: '零 Token 探测该角色所选模型配置是否可用',
                    style: Object.assign({}, smallBtn, {
                      whiteSpace: 'nowrap',
                      opacity: (!current || loading || saving) ? 0.45 : 1,
                      cursor: (!current || loading || saving) ? 'not-allowed' : 'pointer',
                    }),
                  },
                  '测试'
                )
              ),
              showEffortSelect
                ? React.createElement(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                    React.createElement('span', { style: { fontSize: '11px', color: THEME.muted, whiteSpace: 'nowrap' } }, '推理强度'),
                    React.createElement(
                      'select',
                      {
                        'aria-label': role.title + ' 推理强度',
                        value: currentEffort,
                        disabled: loading || saving,
                        onChange: function (e) {
                          var ef = e.target.value;
                          updateDraft(function (next) {
                            var cur = next.roleModels[role.id];
                            if (!cur) return;
                            next.roleModels[role.id] = ef
                              ? { provider: cur.provider, model: cur.model, reasoningEffort: ef }
                              : { provider: cur.provider, model: cur.model };
                          });
                        },
                        style: Object.assign({}, inputStyle, { padding: '4px 8px' }),
                      },
                      React.createElement('option', { value: '' }, defaultEffort ? '默认推理强度（' + defaultEffort + '）' : '默认推理强度'),
                      hasCustomEffortNotListed ? React.createElement('option', { value: currentEffort }, currentEffort + '（已保存）') : null,
                      efforts.map(function (ef) {
                        return React.createElement('option', { key: ef.id, value: ef.id }, ef.name && ef.name !== ef.id ? ef.name + ' (' + ef.id + ')' : ef.id);
                      })
                    )
                  )
                : null
            )
          ),
          probe && !probe.loading && probe.message && probe.status !== 'ok'
            ? React.createElement(
                'div',
                {
                  style: {
                    fontSize: '11px',
                    padding: '5px 8px',
                    borderRadius: '6px',
                    background: probe.status === 'warn' ? THEME.warnBg : THEME.errorBg,
                    border: '1px solid ' + (probe.status === 'warn' ? THEME.warnBorder : THEME.errorBorder),
                    color: probe.status === 'warn' ? THEME.warnText : THEME.errorText,
                  },
                },
                '模型探测：' + probe.message
              )
            : null,
          isMissingInCatalog
            ? React.createElement(
                'div',
                {
                  style: {
                    fontSize: '11px',
                    padding: '5px 8px',
                    borderRadius: '6px',
                    background: THEME.warnBg,
                    border: '1px solid ' + THEME.warnBorder,
                    color: THEME.warnText,
                  },
                },
                '已保存的模型 ' + current.provider + '/' + current.model + ' 当前不在可用模型目录中；运行时将按回退策略处理。'
              )
            : null,
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '2px' } },
            React.createElement(
              'button',
              {
                type: 'button',
                onClick: function () {
                  setExpandedPrompts(function (prev) {
                    var next = Object.assign({}, prev);
                    next[role.id] = !prev[role.id];
                    return next;
                  });
                },
                style: {
                  alignSelf: 'flex-start',
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  fontSize: '11.5px',
                  color: THEME.secondary,
                  cursor: 'pointer',
                },
              },
              (isExpanded ? '▾ 收起角色补充指令' : '▸ 编辑角色补充指令') +
                (extraPrompt ? '（' + extraPrompt.length + '/2000 字）' : '（可选，派发该角色时自动追加）')
            ),
            isExpanded
              ? React.createElement('textarea', {
                  rows: 3,
                  maxLength: 2000,
                  value: extraPrompt,
                  disabled: loading || saving,
                  placeholder: '输入针对 ' + role.prefix + ' 的专属补充要求（支持多行，上限 2000 字符；即使跟随主会话模型也会自动注入）',
                  onChange: function (e) {
                    var txt = e.target.value;
                    updateDraft(function (next) { next.roleExtraPrompts[role.id] = txt; });
                  },
                  style: Object.assign({}, inputStyle, { fontFamily: 'inherit', resize: 'vertical', lineHeight: 1.5 }),
                })
              : null
          )
        );
      };

      var renderModelsTab = function () {
        return React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            React.createElement(
              'div',
              { style: { fontSize: '12px', color: THEME.muted } },
              '按 7 类角色分别指定模型、推理强度与补充指令（默认全员跟随 Lead 主会话模型）。'
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: loading || saving || probingAll || configuredCount === 0,
                  onClick: handleProbeAll,
                  style: Object.assign({}, smallBtn, {
                    opacity: (loading || saving || probingAll || configuredCount === 0) ? 0.5 : 1,
                  }),
                },
                probingAll ? '校验中…' : '一键校验全部'
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: loading || saving || configuredCount === 0,
                  onClick: function () {
                    updateDraft(function (next) {
                      for (var i = 0; i < ROLE_IDS.length; i++) next.roleModels[ROLE_IDS[i]] = null;
                    });
                  },
                  style: Object.assign({}, smallBtn, {
                    opacity: (loading || saving || configuredCount === 0) ? 0.5 : 1,
                  }),
                },
                '全部恢复跟随主会话'
              )
            )
          ),
          globalSubagent && globalSubagent.defaultRoute
            ? React.createElement(
                'div',
                {
                  style: {
                    fontSize: '12px',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: THEME.surface,
                    border: '1px solid ' + THEME.borderSubtle,
                    color: THEME.secondary,
                  },
                },
                '提示：DSH 全局子智能体默认模型为 ',
                React.createElement('code', null, globalSubagent.defaultRoute.provider + '/' + globalSubagent.defaultRoute.model),
                '。六步预设下设为「跟随主会话（Lead）」的角色会自动防劫持、保持跟随主会话。'
              )
            : null,
          failures.length > 0
            ? React.createElement(
                'div',
                {
                  style: {
                    fontSize: '12px',
                    padding: '9px 12px',
                    borderRadius: '8px',
                    background: THEME.warnBg,
                    border: '1px solid ' + THEME.warnBorder,
                    color: THEME.warnText,
                  },
                },
                '部分 Provider 拉取模型目录失败：' +
                  failures.map(function (f) { return (f.provider || '?') + ' (' + (f.message || 'error') + ')'; }).join('；')
              )
            : null,
          GROUP_ORDER.map(function (groupId) {
            var groupRoles = roles.filter(function (r) { return r.group === groupId; });
            if (groupRoles.length === 0) return null;
            var info = (groupMeta && groupMeta[groupId]) || DEFAULT_GROUP_META[groupId] || { title: groupId, description: '' };
            return React.createElement(
              'section',
              { key: groupId, style: cardSectionStyle },
              React.createElement(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600, color: THEME.text } }, info.title),
                info.description ? React.createElement('div', { style: { fontSize: '12px', color: THEME.muted } }, info.description) : null
              ),
              React.createElement(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                groupRoles.map(renderRoleRow)
              )
            );
          }),
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer' } },
              React.createElement('input', {
                type: 'checkbox',
                checked: draft.fallbackToLead !== false,
                disabled: loading || saving,
                onChange: function (e) {
                  var checked = e.target.checked;
                  updateDraft(function (next) { next.fallbackToLead = Boolean(checked); });
                },
              }),
              React.createElement('span', null, '所选模型不可用时自动回退至主会话（Lead）')
            ),
            React.createElement(
              'div',
              { style: { fontSize: '11.5px', color: THEME.muted, paddingLeft: '22px' } },
              '开启后仅对模型路由错误自动回退并注入提示，系统控制错误（如 AbortError / DEPTH_EXCEEDED）始终原样透传；关闭则报错提醒检查配置。'
            )
          )
        );
      };

      // =====================================================================
      // Tab 2: 流程与审计
      // =====================================================================
      var renderWorkflowTab = function () {
        var items = draft.customAuditItems || [];
        return React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '团队编排与复杂度控制'),
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' } },
              React.createElement(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                React.createElement('span', { style: { fontWeight: 500 } }, '默认团队模式（defaultTeamMode）'),
                React.createElement(
                  'select',
                  {
                    value: draft.defaultTeamMode,
                    onChange: function (e) {
                      var v = e.target.value;
                      updateDraft(function (next) { next.defaultTeamMode = v; });
                    },
                    style: inputStyle,
                  },
                  React.createElement('option', { value: 'team-3' }, 'team-3（3 阶段精简团队 · 默认推荐）'),
                  React.createElement('option', { value: 'team-6' }, 'team-6（6 角色满编团队）'),
                  React.createElement('option', { value: 'auto' }, 'auto（按任务规模自动选择）')
                )
              ),
              React.createElement(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                React.createElement('span', { style: { fontWeight: 500 } }, '复杂度升级阈值（1 最严 ~ 3 最松）'),
                React.createElement(
                  'select',
                  {
                    value: String(draft.complexityThreshold),
                    onChange: function (e) {
                      var n = parseInt(e.target.value, 10) || 2;
                      updateDraft(function (next) { next.complexityThreshold = n; });
                    },
                    style: inputStyle,
                  },
                  React.createElement('option', { value: '1' }, '1 条即升级复杂（最严格）'),
                  React.createElement('option', { value: '2' }, '2 条升级复杂（默认平衡）'),
                  React.createElement('option', { value: '3' }, '3 条升级复杂（较宽松）')
                )
              ),
              React.createElement(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                React.createElement('span', { style: { fontWeight: 500 } }, '软熔断拦截轮次（maxRetries：1–5）'),
                React.createElement(
                  'select',
                  {
                    'aria-label': '软熔断拦截轮次',
                    value: String(draft.maxRetries),
                    onChange: function (e) {
                      var n = Math.max(1, Math.min(5, parseInt(e.target.value, 10) || 3));
                      updateDraft(function (next) { next.maxRetries = n; });
                    },
                    style: inputStyle,
                  },
                  [1, 2, 3, 4, 5].map(function (n) {
                    return React.createElement(
                      'option',
                      { key: n, value: String(n) },
                      n + ' 轮' + (n === 3 ? '（默认）' : '')
                    );
                  })
                )
              )
            )
          ),
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '独立审计门禁与实证门槛'),
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' } },
              React.createElement(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                React.createElement('span', { style: { fontWeight: 500 } }, '审计门禁严格度（auditGateMode）'),
                React.createElement(
                  'select',
                  {
                    value: draft.auditGateMode,
                    onChange: function (e) {
                      var v = e.target.value;
                      updateDraft(function (next) { next.auditGateMode = v; });
                    },
                    style: inputStyle,
                  },
                  React.createElement('option', { value: 'strict' }, 'strict（严格硬拦截 · 默认）'),
                  React.createElement('option', { value: 'warn' }, 'warn（仅告警与记诊断，放行通过）')
                )
              ),
              React.createElement(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                React.createElement('span', { style: { fontWeight: 500 } }, '子任务审计实证最低字数（4–30）'),
                React.createElement('input', {
                  type: 'text',
                  inputMode: 'numeric',
                  'aria-label': '子任务审计实证最低字数',
                  value: minAuditText,
                  onChange: function (e) {
                    var raw = String(e.target.value || '').replace(/[^\d]/g, '').slice(0, 2);
                    setMinAuditText(raw);
                    if (/^\d+$/.test(raw)) {
                      var parsed = parseInt(raw, 10);
                      if (parsed >= 4 && parsed <= 30) {
                        updateDraft(function (next) { next.minAuditLength = parsed; });
                      }
                    }
                  },
                  onBlur: function () {
                    var parsed = /^\d+$/.test(minAuditText) ? parseInt(minAuditText, 10) : draft.minAuditLength;
                    var clamped = Math.max(4, Math.min(30, parsed || 8));
                    setMinAuditText(String(clamped));
                    if (clamped !== draft.minAuditLength) {
                      updateDraft(function (next) { next.minAuditLength = clamped; });
                    }
                  },
                  style: inputStyle,
                })
              )
            )
          ),
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
              React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '自定义扩展审计清单（第 9+ 条，最多 20 条）'),
              React.createElement('span', { style: { fontSize: '11.5px', color: THEME.muted } }, items.length + ' / 20')
            ),
            React.createElement(
              'div',
              { style: { fontSize: '12px', color: THEME.muted } },
              '已启用的条目会在派发 six-audit 时自动注入（编号 9, 10, ...），并在提交 six_step_receipt 时强制核验 customAudit 实证。0 条启用时保持完全兼容。'
            ),
            items.map(function (it, idx) {
              return React.createElement(
                'div',
                {
                  key: it.id || idx,
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: THEME.card,
                    border: '1px solid ' + THEME.borderSubtle,
                  },
                },
                React.createElement(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                  React.createElement(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: it.enabled !== false,
                      onChange: function (e) {
                        var ck = e.target.checked;
                        updateDraft(function (next) { next.customAuditItems[idx].enabled = ck; });
                      },
                    }),
                    React.createElement('strong', { style: { fontSize: '12.5px' } }, '#' + (9 + idx) + ' [' + it.id + '] ' + it.title)
                  ),
                  React.createElement(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
                    React.createElement(
                      'label',
                      { style: { display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', cursor: 'pointer' } },
                      React.createElement('input', {
                        type: 'checkbox',
                        checked: Boolean(it.allowNA),
                        onChange: function (e) {
                          var ck = e.target.checked;
                          updateDraft(function (next) { next.customAuditItems[idx].allowNA = ck; });
                        },
                      }),
                      '允许 n/a'
                    ),
                    React.createElement(
                      'button',
                      {
                        type: 'button',
                        onClick: function () {
                          updateDraft(function (next) { next.customAuditItems.splice(idx, 1); });
                        },
                        style: Object.assign({}, smallBtn, { color: THEME.errorText }),
                      },
                      '删除'
                    )
                  )
                ),
                React.createElement(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '8px' } },
                  React.createElement('input', {
                    type: 'text',
                    value: it.title,
                    maxLength: 80,
                    placeholder: '标题',
                    onChange: function (e) {
                      var v = e.target.value;
                      updateDraft(function (next) { next.customAuditItems[idx].title = v; });
                    },
                    style: inputStyle,
                  }),
                  React.createElement('input', {
                    type: 'text',
                    value: it.description,
                    maxLength: 400,
                    placeholder: '核验标准说明（可选）',
                    onChange: function (e) {
                      var v = e.target.value;
                      updateDraft(function (next) { next.customAuditItems[idx].description = v; });
                    },
                    style: inputStyle,
                  })
                )
              );
            }),
            React.createElement(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: '1fr 1.2fr 2fr auto',
                  gap: '8px',
                  alignItems: 'center',
                  paddingTop: '6px',
                  borderTop: '1px solid ' + THEME.borderSubtle,
                },
              },
              React.createElement('input', {
                type: 'text',
                placeholder: '规则 ID（如 perf-check）',
                maxLength: 48,
                value: newAudit.id,
                onChange: function (e) { setNewAudit(Object.assign({}, newAudit, { id: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: '审计标题（必填）',
                maxLength: 80,
                value: newAudit.title,
                onChange: function (e) { setNewAudit(Object.assign({}, newAudit, { title: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: '核验要求说明（可选）',
                maxLength: 400,
                value: newAudit.description,
                onChange: function (e) { setNewAudit(Object.assign({}, newAudit, { description: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: items.length >= 20,
                  onClick: function () {
                    var id = String(newAudit.id || '').trim();
                    var title = String(newAudit.title || '').trim();
                    if (!id || !title) {
                      setStatus({ kind: 'error', text: '新增扩展审计项需填写 ID 与标题。' });
                      return;
                    }
                    updateDraft(function (next) {
                      if (next.customAuditItems.some(function (x) { return x.id.toLowerCase() === id.toLowerCase(); })) return;
                      next.customAuditItems.push({
                        id: id,
                        title: title,
                        description: String(newAudit.description || '').trim(),
                        enabled: true,
                        allowNA: Boolean(newAudit.allowNA),
                      });
                    });
                    setNewAudit({ id: '', title: '', description: '', allowNA: false });
                  },
                  style: smallBtn,
                },
                '+ 添加'
              )
            )
          )
        );
      };

      // =====================================================================
      // Tab 3: 安全守卫
      // =====================================================================
      var renderSafetyTab = function () {
        var ignoredLower = {};
        for (var i = 0; i < draft.ignoredSafetyKeywords.length; i++) {
          ignoredLower[draft.ignoredSafetyKeywords[i].toLowerCase()] = true;
        }
        var newDenyErr = newDeny.pattern ? checkClientRegex(newDeny.pattern, newDeny.flags) : '';

        return React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          // 删除守卫模式
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '删除双闸守卫模式（deleteGuardMode）'),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              [
                { id: 'ask', label: 'ask · 弹窗审批（默认）' },
                { id: 'deny', label: 'deny · 一律硬拦截' },
                { id: 'off', label: 'off · 关闭通用删除弹窗' },
              ].map(function (opt) {
                var selected = draft.deleteGuardMode === opt.id;
                return React.createElement(
                  'button',
                  {
                    key: opt.id,
                    type: 'button',
                    onClick: function () {
                      updateDraft(function (next) { next.deleteGuardMode = opt.id; });
                    },
                    style: Object.assign({}, smallBtn, {
                      background: selected ? THEME.accent : THEME.card,
                      color: selected ? THEME.accentText : THEME.text,
                      border: '1px solid ' + (selected ? 'transparent' : THEME.border),
                    }),
                  },
                  opt.label
                );
              })
            ),
            React.createElement(
              'div',
              { style: { fontSize: '11.5px', color: THEME.muted } },
              '注：PowerShell 致命陷阱、自定义黑名单正则与高危保护路径始终直接 deny，绝不受 off/ask 降级。'
            )
          ),

          // 安全关键词管理
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '安全关键词强制升级（点击内置词可切换启用/忽略）'),
            React.createElement(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
              defaultKeywords.map(function (kw) {
                var isIgnored = Boolean(ignoredLower[kw.toLowerCase()]);
                return React.createElement(
                  'button',
                  {
                    key: kw,
                    type: 'button',
                    onClick: function () {
                      updateDraft(function (next) {
                        var low = kw.toLowerCase();
                        var idx = next.ignoredSafetyKeywords.findIndex(function (x) { return x.toLowerCase() === low; });
                        if (idx >= 0) next.ignoredSafetyKeywords.splice(idx, 1);
                        else next.ignoredSafetyKeywords.push(kw);
                      });
                    },
                    style: {
                      padding: '3px 9px',
                      borderRadius: '999px',
                      fontSize: '11.5px',
                      cursor: 'pointer',
                      textDecoration: isIgnored ? 'line-through' : 'none',
                      opacity: isIgnored ? 0.55 : 1,
                      background: isIgnored ? THEME.card : THEME.badgeBg,
                      border: '1px solid ' + (isIgnored ? THEME.border : THEME.borderSubtle),
                      color: THEME.text,
                    },
                  },
                  (isIgnored ? '✕ ' : '✓ ') + kw
                );
              })
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '4px' } },
              React.createElement('input', {
                type: 'text',
                placeholder: '追加自定义安全关键词（如 deploy、生产、drop）',
                maxLength: 64,
                value: newKw,
                onChange: function (e) { setNewKw(e.target.value); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  onClick: function () {
                    var val = String(newKw || '').trim();
                    if (!val) return;
                    updateDraft(function (next) {
                      if (!next.extraSafetyKeywords.some(function (x) { return x.toLowerCase() === val.toLowerCase(); })) {
                        next.extraSafetyKeywords.push(val);
                      }
                    });
                    setNewKw('');
                  },
                  style: Object.assign({}, smallBtn, { whiteSpace: 'nowrap' }),
                },
                '+ 追加词'
              )
            ),
            draft.extraSafetyKeywords.length > 0
              ? React.createElement(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                  draft.extraSafetyKeywords.map(function (kw, idx) {
                    return React.createElement(
                      'span',
                      {
                        key: kw,
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11.5px',
                          background: THEME.okBg,
                          border: '1px solid ' + THEME.okBorder,
                          color: THEME.okText,
                        },
                      },
                      kw,
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          onClick: function () {
                            updateDraft(function (next) { next.extraSafetyKeywords.splice(idx, 1); });
                          },
                          style: { background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0 },
                        },
                        '×'
                      )
                    );
                  })
                )
              : null
          ),

          // 高危禁删保护路径
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '高危禁删 / 禁改保护路径（protectedPaths）'),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
              React.createElement('span', { style: { fontSize: '11.5px', color: THEME.muted } }, '快捷添加：'),
              ['.git', '.env', 'package-lock.json', 'pnpm-lock.yaml'].map(function (presetPath) {
                return React.createElement(
                  'button',
                  {
                    key: presetPath,
                    type: 'button',
                    onClick: function () {
                      updateDraft(function (next) {
                        if (!next.protectedPaths.some(function (p) { return p.toLowerCase() === presetPath.toLowerCase(); })) {
                          next.protectedPaths.push(presetPath);
                        }
                      });
                    },
                    style: smallBtn,
                  },
                  '+ ' + presetPath
                );
              })
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px' } },
              React.createElement('input', {
                type: 'text',
                placeholder: '输入受保护路径（如 .env、config/prod、C:\\prod）',
                maxLength: 512,
                value: newPath,
                onChange: function (e) { setNewPath(e.target.value); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  onClick: function () {
                    var p = String(newPath || '').trim();
                    if (!p) return;
                    updateDraft(function (next) {
                      if (!next.protectedPaths.some(function (x) { return x.toLowerCase() === p.toLowerCase(); })) {
                        next.protectedPaths.push(p);
                      }
                    });
                    setNewPath('');
                  },
                  style: Object.assign({}, smallBtn, { whiteSpace: 'nowrap' }),
                },
                '+ 添加路径'
              )
            ),
            draft.protectedPaths.length > 0
              ? React.createElement(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                  draft.protectedPaths.map(function (p, idx) {
                    return React.createElement(
                      'span',
                      {
                        key: p,
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '3px 9px',
                          borderRadius: '8px',
                          fontSize: '12px',
                          background: THEME.card,
                          border: '1px solid ' + THEME.border,
                        },
                      },
                      React.createElement('code', null, p),
                      React.createElement(
                        'button',
                        {
                          type: 'button',
                          onClick: function () {
                            updateDraft(function (next) { next.protectedPaths.splice(idx, 1); });
                          },
                          style: { background: 'transparent', border: 'none', color: THEME.errorText, cursor: 'pointer', padding: 0 },
                        },
                        '×'
                      )
                    );
                  })
                )
              : React.createElement('div', { style: { fontSize: '11.5px', color: THEME.muted } }, '尚未添加保护路径。')
          ),

          // 自定义高危命令黑名单正则
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '自定义高危命令黑名单正则（customDenyPatterns，最多 50 条）'),
            draft.customDenyPatterns.map(function (rule, idx) {
              var err = checkClientRegex(rule.pattern, rule.flags);
              return React.createElement(
                'div',
                {
                  key: rule.id || idx,
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: THEME.card,
                    border: '1px solid ' + (err ? THEME.errorBorder : THEME.borderSubtle),
                  },
                },
                React.createElement(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                  React.createElement(
                    'label',
                    { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' } },
                    React.createElement('input', {
                      type: 'checkbox',
                      checked: rule.enabled !== false,
                      onChange: function (e) {
                        var ck = e.target.checked;
                        updateDraft(function (next) { next.customDenyPatterns[idx].enabled = ck; });
                      },
                    }),
                    React.createElement('code', null, rule.id || ('deny-' + (idx + 1))),
                    React.createElement('code', null, '/' + rule.pattern + '/' + (rule.flags || ''))
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      onClick: function () {
                        updateDraft(function (next) { next.customDenyPatterns.splice(idx, 1); });
                      },
                      style: Object.assign({}, smallBtn, { color: THEME.errorText }),
                    },
                    '删除'
                  )
                ),
                rule.reason ? React.createElement('div', { style: { fontSize: '11.5px', color: THEME.muted } }, '拦截说明：' + rule.reason) : null,
                err ? React.createElement('div', { style: { fontSize: '11.5px', color: THEME.errorText } }, '⚠ ' + err) : null
              );
            }),
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '0.8fr 2fr 0.5fr 1.4fr auto', gap: '6px', alignItems: 'center' } },
              React.createElement('input', {
                type: 'text',
                placeholder: 'ID（可选）',
                value: newDeny.id,
                onChange: function (e) { setNewDeny(Object.assign({}, newDeny, { id: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: '正则（如 curl\\s+.*\\|\\s*sh）',
                value: newDeny.pattern,
                onChange: function (e) { setNewDeny(Object.assign({}, newDeny, { pattern: e.target.value })); },
                style: Object.assign({}, inputStyle, newDenyErr ? { border: '1px solid ' + THEME.errorBorder } : {}),
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: 'flags',
                maxLength: 3,
                value: newDeny.flags,
                onChange: function (e) { setNewDeny(Object.assign({}, newDeny, { flags: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: '拦截提示原因',
                value: newDeny.reason,
                onChange: function (e) { setNewDeny(Object.assign({}, newDeny, { reason: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: Boolean(newDenyErr) || !newDeny.pattern.trim() || draft.customDenyPatterns.length >= 50,
                  onClick: function () {
                    var err = checkClientRegex(newDeny.pattern, newDeny.flags);
                    if (err) {
                      setStatus({ kind: 'error', text: err });
                      return;
                    }
                    updateDraft(function (next) {
                      var id = String(newDeny.id || '').trim() || ('deny-' + (next.customDenyPatterns.length + 1));
                      next.customDenyPatterns.push({
                        id: id,
                        pattern: String(newDeny.pattern).trim(),
                        flags: String(newDeny.flags || ''),
                        reason: String(newDeny.reason || '').trim(),
                        enabled: true,
                      });
                    });
                    setNewDeny({ id: '', pattern: '', flags: 'i', reason: '' });
                  },
                  style: smallBtn,
                },
                '+ 添加'
              )
            ),
            newDenyErr
              ? React.createElement('div', { style: { fontSize: '11.5px', color: THEME.errorText } }, '正则校验提示：' + newDenyErr)
              : null
          ),

          // 项目级 .six-step.json 覆盖与只读预览
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '项目级 .six-step.json 覆盖（安全单调合并）'),
            React.createElement(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', cursor: 'pointer' } },
              React.createElement('input', {
                type: 'checkbox',
                checked: draft.allowWorkspaceOverride !== false,
                onChange: function (e) {
                  var ck = e.target.checked;
                  updateDraft(function (next) { next.allowWorkspaceOverride = ck; });
                },
              }),
              '允许自动加载工作区根目录的 .six-step.json 覆盖配置'
            ),
            React.createElement(
              'div',
              {
                style: {
                  fontSize: '11.5px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  background: THEME.card,
                  color: THEME.secondary,
                  lineHeight: 1.55,
                },
              },
              '安全单调边界：工作区 .six-step.json 仅允许「收紧或追加」安全策略，绝不可弱化全局底线——禁止降级 deleteGuardMode / auditGateMode / minAuditLength / complexityThreshold，禁止清空 protectedPaths、禁用全局黑名单或忽略安全关键词。'
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px' } },
              React.createElement('input', {
                type: 'text',
                placeholder: '输入工作区绝对路径预览 .six-step.json 合并效果（如 E:\\my-project）',
                value: previewDir,
                onChange: function (e) { setPreviewDir(e.target.value); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: previewLoading,
                  onClick: handlePreviewWorkspace,
                  style: Object.assign({}, smallBtn, { whiteSpace: 'nowrap' }),
                },
                previewLoading ? '预览中…' : '预览合并效果'
              )
            ),
            previewResult
              ? React.createElement(
                  'div',
                  {
                    style: {
                      fontSize: '12px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: THEME.card,
                      border: '1px solid ' + THEME.borderSubtle,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                    },
                  },
                  React.createElement('div', null, '配置文件：' + (previewResult.configPath || '-')),
                  React.createElement(
                    'div',
                    null,
                    '状态：' + (previewResult.error
                      ? '⚠ 加载异常（' + previewResult.error + '）'
                      : (previewResult.exists
                        ? (previewResult.workspaceApplied ? '✓ 已合并生效（覆写键：' + (previewResult.appliedKeys || []).join(', ') + '）' : '已读取，但未产生额外变更')
                        : '该目录不存在 .six-step.json，使用全局配置'))
                  ),
                  Array.isArray(previewResult.blockedOverrides) && previewResult.blockedOverrides.length > 0
                    ? React.createElement(
                        'div',
                        { style: { color: THEME.warnText } },
                        '已拦截的越权降级：' + previewResult.blockedOverrides.map(function (b) { return b.key + '（' + b.reason + '）'; }).join('；')
                      )
                    : null
                )
              : null
          )
        );
      };

      // =====================================================================
      // Tab 4: 路由诊断
      // =====================================================================
      var renderDiagnosticsTab = function () {
        var reversed = (diagnostics || []).slice().reverse();
        var filtered = diagFilter === 'all'
          ? reversed
          : (diagFilter === 'workspace'
            ? reversed.filter(function (d) { return d && (d.kind === 'workspace' || Boolean(d.workspaceApplied)); })
            : reversed.filter(function (d) { return d && d.kind === diagFilter; }));

        var probeKeys = Object.keys(probeResults || {});

        return React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
              React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '模型健康检查与最近 50 条路由 / 守卫诊断'),
              React.createElement(
                'div',
                { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    disabled: probingAll || configuredCount === 0,
                    onClick: handleProbeAll,
                    style: smallBtn,
                  },
                  probingAll ? '校验中…' : '一键校验全部已配模型'
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    onClick: function () { loadData({ keepDraftIfDirty: true, manualRefresh: true }); },
                    style: smallBtn,
                  },
                  '刷新日志'
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    disabled: diagnostics.length === 0,
                    onClick: handleClearDiagnostics,
                    style: Object.assign({}, smallBtn, { color: THEME.errorText }),
                  },
                  '清空诊断'
                )
              )
            ),
            probeKeys.length > 0
              ? React.createElement(
                  'div',
                  {
                    'data-testid': 'probe-results-summary',
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '6px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: THEME.card,
                      border: '1px solid ' + THEME.borderSubtle,
                    },
                  },
                  React.createElement(
                    'div',
                    { style: { fontSize: '12px', fontWeight: 600, color: THEME.text } },
                    '最近一次模型可用性探测结果（' + probeKeys.length + ' 项）'
                  ),
                  probeKeys.map(function (rid) {
                    var item = probeResults[rid];
                    if (!item) return null;
                    var route = draft.roleModels && draft.roleModels[rid];
                    var modelStr = (item.provider && item.model)
                      ? (item.provider + '/' + item.model)
                      : (route ? (route.provider + '/' + route.model) : '-');
                    return React.createElement(
                      'div',
                      {
                        key: rid,
                        style: {
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          fontSize: '11.5px',
                          paddingTop: '4px',
                          borderTop: '1px solid ' + THEME.borderSubtle,
                        },
                      },
                      React.createElement(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                        React.createElement('code', null, 'six-' + rid),
                        React.createElement('span', { style: { color: THEME.secondary } }, modelStr),
                        renderProbeBadge(item)
                      ),
                      React.createElement(
                        'span',
                        { style: { color: item.status === 'error' ? THEME.errorText : (item.status === 'warn' ? THEME.warnText : THEME.muted) } },
                        item.loading ? '探测中…' : (item.message || '')
                      )
                    );
                  })
                )
              : null,
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              [
                { id: 'all', label: '全部 (' + reversed.length + ')' },
                { id: 'route', label: '模型路由' },
                { id: 'guard', label: '安全守卫' },
                { id: 'audit', label: '审计凭证' },
                { id: 'workspace', label: '工作区' },
              ].map(function (f) {
                var active = diagFilter === f.id;
                return React.createElement(
                  'button',
                  {
                    key: f.id,
                    type: 'button',
                    onClick: function () { setDiagFilter(f.id); },
                    style: Object.assign({}, smallBtn, {
                      background: active ? THEME.accent : THEME.card,
                      color: active ? THEME.accentText : THEME.text,
                      border: '1px solid ' + (active ? 'transparent' : THEME.border),
                    }),
                  },
                  f.label
                );
              })
            ),
            filtered.length === 0
              ? React.createElement(
                  'div',
                  { style: { fontSize: '12px', color: THEME.muted, padding: '16px 8px', textAlign: 'center' } },
                  '暂无匹配的诊断记录（派发六步子智能体或触发安全守卫后自动记录，不含敏感正文与密钥）。'
                )
              : React.createElement(
                  'div',
                  { style: { overflowX: 'auto' } },
                  React.createElement(
                    'table',
                    { style: { width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' } },
                    React.createElement(
                      'thead',
                      null,
                      React.createElement(
                        'tr',
                        { style: { borderBottom: '1px solid ' + THEME.border, textAlign: 'left', color: THEME.muted } },
                        React.createElement('th', { style: { padding: '6px 6px' } }, '时间'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '类型'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '角色 / 子智能体'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '结果'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '模型'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '标记'),
                        React.createElement('th', { style: { padding: '6px 6px' } }, '详情')
                      )
                    ),
                    React.createElement(
                      'tbody',
                      null,
                      filtered.map(function (row) {
                        var badges = [];
                        if (row.fallback) badges.push('回退');
                        if (row.injectedPrompt) badges.push('注入指令');
                        if (row.workspaceApplied) badges.push('工作区');
                        return React.createElement(
                          'tr',
                          { key: row.id, style: { borderBottom: '1px solid ' + THEME.borderSubtle } },
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, formatShortTime(row.ts)),
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, row.kind || '-'),
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, (row.role ? 'six-' + row.role : (row.tool || '-')) + (row.subagentName ? ' (' + row.subagentName + ')' : '')),
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, row.outcome || '-'),
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, row.provider && row.model ? row.provider + '/' + row.model : '-'),
                          React.createElement('td', { style: { padding: '6px 6px', whiteSpace: 'nowrap' } }, badges.length > 0 ? badges.join(' · ') : (row.source || '-')),
                          React.createElement('td', { style: { padding: '6px 6px', color: THEME.secondary } }, row.detail || '-')
                        );
                      })
                    )
                  )
                )
          )
        );
      };

      // =====================================================================
      // Tab 5: 情景与导入导出
      // =====================================================================
      var renderProfilesTab = function () {
        var userProfiles = draft.profiles || [];
        return React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          // 内置模板
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
              React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '内置情景模板（只读）'),
              React.createElement(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' } },
                React.createElement('input', {
                  type: 'checkbox',
                  checked: preserveModels,
                  onChange: function (e) { setPreserveModels(e.target.checked); },
                }),
                '套用情景时保留当前角色模型'
              )
            ),
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '10px' } },
              builtinProfiles.map(function (prof) {
                var isCurrent = draft.activeProfileId === prof.id;
                return React.createElement(
                  'div',
                  {
                    key: prof.id,
                    style: {
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      gap: '8px',
                      padding: '12px',
                      borderRadius: '10px',
                      background: THEME.card,
                      border: '1px solid ' + (isCurrent ? THEME.accent : THEME.borderSubtle),
                    },
                  },
                  React.createElement(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    React.createElement(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
                      React.createElement('strong', { style: { fontSize: '13px' } }, prof.name),
                      isCurrent
                        ? React.createElement('span', { style: { fontSize: '10.5px', padding: '1px 6px', borderRadius: '999px', background: THEME.badgeBg } }, '当前')
                        : null
                    ),
                    React.createElement('div', { style: { fontSize: '11.5px', color: THEME.muted, lineHeight: 1.45 } }, prof.description)
                  ),
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      disabled: saving || loading,
                      onClick: function () { handleApplyProfile(prof.id); },
                      style: smallBtn,
                    },
                    '一键套用'
                  )
                );
              })
            )
          ),

          // 自定义情景管理
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, '自定义情景管理（' + userProfiles.length + ' / 20）'),
            React.createElement(
              'div',
              { style: { display: 'grid', gridTemplateColumns: '1fr 1.6fr auto', gap: '8px', alignItems: 'center' } },
              React.createElement('input', {
                type: 'text',
                placeholder: '新情景名称（如 金融审计专用）',
                maxLength: 80,
                value: newProfile.name,
                onChange: function (e) { setNewProfile(Object.assign({}, newProfile, { name: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement('input', {
                type: 'text',
                placeholder: '情景说明（可选）',
                maxLength: 240,
                value: newProfile.description,
                onChange: function (e) { setNewProfile(Object.assign({}, newProfile, { description: e.target.value })); },
                style: inputStyle,
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: saving || userProfiles.length >= 20,
                  onClick: function () { handleSaveProfile(null); },
                  style: Object.assign({}, smallBtn, { whiteSpace: 'nowrap' }),
                },
                '另存当前配置为情景'
              )
            ),
            userProfiles.length === 0
              ? React.createElement('div', { style: { fontSize: '12px', color: THEME.muted } }, '暂无自定义情景。')
              : userProfiles.map(function (prof) {
                  var isCurrent = draft.activeProfileId === prof.id;
                  return React.createElement(
                    'div',
                    {
                      key: prof.id,
                      style: {
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: THEME.card,
                        border: '1px solid ' + (isCurrent ? THEME.accent : THEME.borderSubtle),
                      },
                    },
                    React.createElement(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      React.createElement('strong', { style: { fontSize: '12.5px' } }, prof.name + (isCurrent ? '（当前）' : '')),
                      prof.description ? React.createElement('span', { style: { fontSize: '11.5px', color: THEME.muted } }, prof.description) : null
                    ),
                    React.createElement(
                      'div',
                      { style: { display: 'flex', gap: '6px' } },
                      React.createElement('button', { type: 'button', onClick: function () { handleApplyProfile(prof.id); }, style: smallBtn }, '套用'),
                      React.createElement('button', { type: 'button', onClick: function () { handleSaveProfile(prof); }, style: smallBtn }, '用当前覆盖'),
                      React.createElement('button', { type: 'button', onClick: function () { handleDeleteProfile(prof.id, prof.name); }, style: Object.assign({}, smallBtn, { color: THEME.errorText }) }, '删除')
                    )
                  );
                })
          ),

          // JSON 导出与导入
          React.createElement(
            'section',
            { style: cardSectionStyle },
            React.createElement('h3', { style: { margin: 0, fontSize: '13.5px', fontWeight: 600 } }, 'JSON 配置导入与导出'),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
              React.createElement('button', { type: 'button', onClick: handleDownloadExport, style: smallBtn }, '下载导出 .json'),
              React.createElement('button', { type: 'button', onClick: handleCopyExport, style: smallBtn }, '复制 JSON 到剪贴板')
            ),
            React.createElement(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', paddingTop: '6px', borderTop: '1px solid ' + THEME.borderSubtle } },
              React.createElement(
                'select',
                {
                  'aria-label': '导入模式',
                  value: importMode,
                  onChange: function (e) { setImportMode(e.target.value); },
                  style: Object.assign({}, inputStyle, { width: 'auto', minWidth: '220px' }),
                },
                React.createElement('option', { value: 'replace' }, '完整替换（覆盖模型、策略与情景）'),
                React.createElement('option', { value: 'policy-only' }, '仅导入策略（保留现有角色模型与情景）')
              ),
              React.createElement('input', {
                type: 'file',
                accept: '.json,application/json',
                onChange: handleImportFile,
                style: { fontSize: '12px' },
              })
            ),
            React.createElement('textarea', {
              rows: 4,
              value: importText,
              placeholder: '将导出的六步配置 JSON 粘贴到此处，或通过上方按钮选择本地 .json 文件…',
              onChange: function (e) { setImportText(e.target.value); },
              style: Object.assign({}, inputStyle, { fontFamily: 'monospace', resize: 'vertical' }),
            }),
            React.createElement(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end' } },
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: saving || !importText.trim(),
                  onClick: handleRunImport,
                  style: Object.assign({}, smallBtn, {
                    opacity: (saving || !importText.trim()) ? 0.5 : 1,
                  }),
                },
                '执行导入'
              )
            )
          )
        );
      };

      var renderTabBody = function () {
        if (activeTab === 'workflow') return renderWorkflowTab();
        if (activeTab === 'safety') return renderSafetyTab();
        if (activeTab === 'diagnostics') return renderDiagnosticsTab();
        if (activeTab === 'profiles') return renderProfilesTab();
        return renderModelsTab();
      };

      return React.createElement(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            padding: '4px 2px 24px',
            maxWidth: '900px',
            color: THEME.text,
            fontFamily: 'inherit',
          },
        },
        // 顶部标题栏
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: '12px',
              paddingBottom: '10px',
              borderBottom: '1px solid ' + THEME.borderSubtle,
            },
          },
          React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 320px' } },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              React.createElement(SixStepNavIcon, { size: 18, active: true }),
              React.createElement('h2', { style: { margin: 0, fontSize: '16px', fontWeight: 600, color: THEME.text } }, '六步思考 · 控制台'),
              React.createElement(
                'span',
                { style: { fontSize: '11px', padding: '1px 7px', borderRadius: '999px', background: THEME.badgeBg, color: THEME.secondary } },
                'v' + (meta.version || '1.5.0')
              )
            ),
            React.createElement(
              'div',
              { style: { fontSize: '12px', color: THEME.muted, lineHeight: 1.5 } },
              '统一管理 7 类子智能体模型路由、角色补充指令、审计严格度与扩展清单、删除与路径安全守卫、项目级 .six-step.json 覆写与情景模板。'
            )
          ),
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            React.createElement(
              'button',
              {
                type: 'button',
                disabled: loading || saving,
                onClick: function () { loadData({ keepDraftIfDirty: true, manualRefresh: true }); },
                style: Object.assign({}, btnBase, { opacity: (loading || saving) ? 0.6 : 1 }),
              },
              loading ? '加载中…' : '刷新数据'
            )
          )
        ),

        // 5 分页签导航栏
        React.createElement(
          'div',
          {
            role: 'tablist',
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              gap: '6px',
              padding: '4px',
              borderRadius: '10px',
              background: THEME.surface,
              border: '1px solid ' + THEME.borderSubtle,
            },
          },
          TABS.map(function (tab) {
            var isSelected = activeTab === tab.id;
            return React.createElement(
              'button',
              {
                key: tab.id,
                role: 'tab',
                type: 'button',
                'aria-selected': isSelected,
                onClick: function () { setActiveTab(tab.id); },
                style: {
                  padding: '6px 12px',
                  borderRadius: '8px',
                  fontSize: '12.5px',
                  fontWeight: isSelected ? 600 : 500,
                  cursor: 'pointer',
                  border: 'none',
                  background: isSelected ? THEME.accent : 'transparent',
                  color: isSelected ? THEME.accentText : THEME.secondary,
                },
              },
              tab.label
            );
          })
        ),

        // 当前分页签主体（草稿共享，切换 Tab 不丢未保存修改）
        renderTabBody(),

        // 底部常驻统一草稿保存栏
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              padding: '12px 14px',
              borderRadius: '12px',
              background: THEME.surface,
              border: '1px solid ' + (dirty ? THEME.warnBorder : THEME.borderSubtle),
            },
          },
          React.createElement(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '10px' } },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              React.createElement(
                'button',
                { type: 'button', disabled: !dirty || saving || loading, onClick: handleSave, style: primaryBtn },
                saving ? '保存中…' : '保存配置'
              ),
              React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: !dirty || saving,
                  onClick: handleDiscard,
                  style: Object.assign({}, btnBase, {
                    opacity: (!dirty || saving) ? 0.5 : 1,
                    cursor: (!dirty || saving) ? 'not-allowed' : 'pointer',
                  }),
                },
                '放弃修改'
              )
            ),
            React.createElement(
              'div',
              { style: { fontSize: '12px', color: dirty ? THEME.warnText : THEME.muted } },
              dirty
                ? '存在未保存的草稿修改（切换分页签不丢失，点击「保存配置」生效）'
                : ('已配 ' + configuredCount + ' 个角色模型 · 团队 ' + draft.defaultTeamMode + ' · 删除守卫 ' + draft.deleteGuardMode + ' · 审计 ' + draft.auditGateMode)
            )
          ),
          status && status.text
            ? React.createElement(
                'div',
                {
                  role: 'status',
                  style: {
                    fontSize: '12px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    background: status.kind === 'error' ? THEME.errorBg : status.kind === 'ok' ? THEME.okBg : THEME.card,
                    border: '1px solid ' + (status.kind === 'error' ? THEME.errorBorder : status.kind === 'ok' ? THEME.okBorder : THEME.borderSubtle),
                    color: status.kind === 'error' ? THEME.errorText : status.kind === 'ok' ? THEME.okText : THEME.secondary,
                  },
                },
                status.text
              )
            : null
        ),

        // 脚注
        React.createElement(
          'div',
          {
            style: {
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              gap: '8px',
              fontSize: '11px',
              color: THEME.muted,
              padding: '0 4px',
            },
          },
          React.createElement('span', null, '已发现 ' + modelIndex.count + ' 个可用模型 · ' + groups.length + ' 个 Provider'),
          meta.settingsPath ? React.createElement('span', null, '配置：' + meta.settingsPath) : null
        )
      );
    }

    function registerSlots(sctx, rootCtx) {
      var slots = (typeof sctx.get === 'function' ? sctx.get('slots') : undefined) || sctx.slots;
      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
      var panelCtx = rootCtx || sctx;

      slots.inject('settings.section.icon', function () {
        return slots.register(
          {
            name: 'settings.section.icon',
            id: 'six-step',
            order: 28,
            label: function () { return '六步思考'; },
          },
          function (props) {
            var size = props && typeof props.size === 'number' ? props.size : 16;
            var active = Boolean(props && props.active);
            return React.createElement(SixStepNavIcon, { size: size, active: active });
          }
        );
      });

      slots.inject('settings.section', function () {
        return slots.register(
          {
            name: 'settings.section',
            id: 'six-step',
            order: 28,
            label: function () { return '六步思考'; },
          },
          function (props) {
            return React.createElement(SixStepSettingsPanel, {
              ctx: panelCtx,
              close: props && props.close,
            });
          }
        );
      });

      slots.inject('plugins.bundle.config', function () {
        return slots.register(
          {
            name: 'plugins.bundle.config',
            key: PACKAGE_NAME,
          },
          function (props) {
            return React.createElement(SixStepSettingsPanel, {
              ctx: panelCtx,
              view: props && props.view,
            });
          }
        );
      });
    }

    function apply(ctx) {
      if (!ctx) return;
      if (typeof ctx.inject === 'function') {
        ctx.inject(['slots'], function (sctx) {
          registerSlots(sctx, ctx);
        });
      } else {
        registerSlots(ctx, ctx);
      }
    }

    var exported = {
      apply: apply,
      inject: inject,
      PACKAGE_NAME: PACKAGE_NAME,
      TABS: TABS,
      SixStepNavIcon: SixStepNavIcon,
      SixStepSettingsPanel: SixStepSettingsPanel,
    };
    if (!(Symbol.toStringTag in exported)) {
      Object.defineProperty(exported, Symbol.toStringTag, { value: 'Module' });
    }
    return exported;
  };
})() });
