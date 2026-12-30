// 六步思考 · 执行完整性、策略守卫与角色模型路由 guard（v1.5.0）
// 六步：1是什么 → 2为什么 → 3怎么做 → 4任务划分 → 5执行 → 6审计（每步输出，审计不通过带结果回 1 循环，直到圆满完成）。
// 挂进 preset-six-step 的 config.plugins：作用域自动限定到选中「六步思考」预设的 agent。
// 机制：
// 1. 模型在最终答复之前必须调用 six_step_receipt 提交一份「六步凭证」；
// 2. 真审计门禁：complexity.verdict=复杂 时强制核验本轮确实派生/复用了独立审计员 six-audit（或元任务例外），
//    支持 strict 硬拦截 / warn 告警放行；subtasks[].audit 须 >= minAuditLength（默认 8 字）写明具体核验依据；
//    若启用扩展审计清单（customAuditItems，第 9+ 条），同步校验 customAudit 逐条实证；
// 3. 安全关键词强制升级核验：扫描本轮用户消息命中生效安全词，防误判简单路径；
// 4. tools/pre-execute 代码级硬拦截：PS 致命陷阱(deny) > 自定义黑名单正则(deny) > 受保护路径(Shell+FS写改删均deny) > deleteGuardMode(ask/deny/off)；
// 5. tools/execute 角色模型路由与角色指令注入：实时读取全局配置 + 项目级 .six-step.json（安全单调合并），
//    按 7 类角色自动应用模型与 roleExtraPrompts / customAuditItems，未配置严格跟随 Lead 且防全局 defaultModel 劫持；
// 6. systemPrompt.context：仅对顶层 Lead 注入单条完整运行时策略摘要（name: 'six-step:role-models', order: 121）；
// 7. 轮次收工（agent/turn-stopping）动态按生效 maxRetries（默认 3）触发软熔断交由主人拍板；
// 8. 全链路脱敏诊断日志（最近 50 条 Ring Buffer，严禁写入 prompt 正文或密钥）。
// 零 @deepseek-ai/* 静态依赖：只用 Node 内置模块 + 同包模块 + cordis 注入服务。
import { randomUUID } from 'node:crypto';
import {
  SixStepSettingsStore,
  getRoleModel,
  resolveSixStepRole,
} from './settings-store.js';
import {
  SixStepDiagnosticsStore,
  defaultDiagnosticsPath,
} from './diagnostics-store.js';
import {
  WorkspaceConfigLoader,
  buildSubagentPromptInjection,
  evaluatePreExecutePolicy,
  findMatchedSafetyKeywords,
  formatRuntimePromptSummary,
  mergeWorkspaceSettings,
  resolveWorkspaceDir,
} from './policy-engine.js';

export const name = 'six-step-guard';
export const inject = ['tools'];

const GUARD_SOURCE = { kind: 'six-step-guard' };
const FALLBACK = {};
const TRIVIAL_AUDIT_FILLERS = new Set([
  'ok',
  'pass',
  'passed',
  'done',
  'yes',
  'true',
  '8/8',
  '通过',
  '已通过',
  '全部通过',
  '没问题',
  '合格',
  '达标',
]);

// 系统/控制级错误代码：严禁吞错或降级回退，必须原样抛出交由上层处理。
const SYSTEM_CONTROL_ERROR_CODES = new Set([
  'CANCELLED',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'DEPTH_EXCEEDED',
  'INVALID_DEPTH',
  'UNAUTHORIZED',
  'DUPLICATE_NAME',
  'DUPLICATE_AGENT_NAME',
  'DUPLICATE_CHILD',
  'INVALID_AGENT_NAME',
  'PROVIDER_CHANGED',
  'NO_PROVIDER',
  'UNSUPPORTED_CAPABILITY',
  'ACTIVATION_LIMIT_REACHED',
  'ACTIVATION_CLOSING',
  'ACTIVATION_TEARDOWN_FAILED',
  'DRAINING',
  'CONTINUATION_UNAVAILABLE',
  'PERSISTENCE_UNAVAILABLE',
  'PERSISTENCE_UNCONFIRMED',
  'WORKING_DIRECTORY_UNAVAILABLE',
  'EXEC_HOSTS_UNAVAILABLE',
  'EXEC_HOST_CWD_UNSUPPORTED',
  'PRESET_UNAVAILABLE',
  'PRESET_SELECTION_DISABLED',
  'PRESET_NOT_ALLOWED',
  'INVALID_CWD',
  'TOOL_CONTEXT_UNAVAILABLE',
  'INVALID_TOOL_COMPOSITION',
  'UNKNOWN_TOOL',
]);

// 工具执行与轮次事件必须落到同一个状态槽；极端情况下 exec.agent 缺失时用共享兜底槽。
const keyOf = (agent) => (agent && typeof agent === 'object' ? agent : FALLBACK);

function defaultSlot() {
  return {
    receipt: null,
    retries: 0,
    circuitBroken: false,
    spawnedSubagents: [],
    everSpawnedSubagents: [],
    everSpawnedAudit: false,
    reusedSubagentThisTurn: false,
    invokedAuditThisTurn: false,
    matchedSafetyKeywords: [],
    warnedTeamGateThisTurn: false,
    loggedWorkspaceIssues: new Set(),
  };
}

function getSlot(state, key) {
  let st = state.get(key);
  if (!st) {
    st = defaultSlot();
    state.set(key, st);
  }
  return st;
}

// 复杂任务下 Lead 会派生子智能体各做分工；子智能体继承本预设与 guard，
// 但只做单步或部分步骤、无法提交「完整六步凭证」，故收工时对其直接放行，强制仍只作用于顶层 Lead。
// 同时兼容 DSH 0.3.x / 0.4.x（origin === 'subagent' 与 ctx.subagents.rootOf）和旧版（agentTeams / parentSession）。
function isTeammate(ctx, agent) {
  try {
    if (agent?.session?.header?.origin === 'subagent') return true;
  } catch {}
  try {
    const subagents = (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents;
    if (subagents && typeof subagents.rootOf === 'function' && agent) {
      const root = subagents.rootOf(agent);
      if (root && root !== agent) return true;
    }
  } catch {}
  try {
    const teams = (typeof ctx.get === 'function' ? ctx.get('agentTeams') : undefined) ?? ctx.agentTeams;
    const m = teams?.tryMembership?.(agent);
    if (m?.role === 'teammate') return true;
    if (m?.role === 'lead') return false;
  } catch {}
  try {
    const h = agent?.session?.header;
    return h?.parentSession !== undefined && h?.parentSession !== null;
  } catch {
    return false;
  }
}

function isAuditSubagentName(raw) {
  const n = String(raw || '').trim().toLowerCase();
  return n === 'six-audit' || n.startsWith('six-audit-');
}

function isAuditSubagentCall(args) {
  if (isAuditSubagentName(args?.name)) return true;
  const desc = String(args?.description || '');
  const prompt = String(args?.prompt || '');
  if (/\[six-step-audit\]/i.test(prompt)) return true;
  if (/^six-audit\b/i.test(desc.trim())) return true;
  return false;
}

function isAuditSendMessage(args, everSpawnedAudit) {
  const target = String(args?.to ?? args?.target ?? args?.agent ?? args?.name ?? '').trim().toLowerCase();
  if (isAuditSubagentName(target)) return true;
  if (everSpawnedAudit) {
    const msg = String(args?.message ?? args?.content ?? args?.text ?? '');
    if (/six-audit|【AUDIT】|审计/i.test(msg)) return true;
  }
  return false;
}

function isSystemControlError(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'AbortError' || error.name === 'SubagentDepthError') return true;
  const code = typeof error.code === 'string' ? error.code : '';
  if (code && SYSTEM_CONTROL_ERROR_CODES.has(code)) return true;
  return false;
}

function hasExplicitModelRequest(args) {
  if (!args || typeof args !== 'object') return false;
  return (
    (typeof args.provider === 'string' && args.provider.trim().length > 0) ||
    (typeof args.model === 'string' && args.model.trim().length > 0) ||
    (typeof args.reasoning_effort === 'string' && args.reasoning_effort.trim().length > 0)
  );
}

// P1-3：在显式指定模型且需注入角色指令/扩展审计项时，严格复用 DSH tool-subagent 白名单与完整性规则，绝不绕过模型安全策略。
function canSafelyStartExplicitModel(ctx, parent, explicitProvider, explicitModel) {
  if (!explicitProvider || !explicitModel || !parent) return false;

  let parentCur = null;
  try {
    parentCur = parent?.model?.current?.() ?? null;
  } catch {}
  const matchesParent = Boolean(
    parentCur &&
    typeof parentCur.provider === 'string' &&
    typeof parentCur.model === 'string' &&
    parentCur.provider.trim() === explicitProvider &&
    parentCur.model.trim() === explicitModel
  );

  let allowedRoutes = null;
  try {
    const modelSel =
      (typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined)
      ?? ctx.subagentModelSelection;
    if (modelSel) {
      const raw =
        typeof modelSel.allowedRoutes === 'function'
          ? modelSel.allowedRoutes()
          : modelSel.allowedRoutes;
      if (Array.isArray(raw)) {
        allowedRoutes = raw;
      }
    }
  } catch {}

  if (Array.isArray(allowedRoutes) && allowedRoutes.length > 0) {
    if (matchesParent) return true;
    return allowedRoutes.some(
      (r) =>
        r &&
        typeof r === 'object' &&
        typeof r.provider === 'string' &&
        typeof r.model === 'string' &&
        r.provider.trim() === explicitProvider &&
        r.model.trim() === explicitModel
    );
  }

  return matchesParent;
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (typeof message.text === 'string') return message.text;
  if (Array.isArray(message.content)) {
    const parts = [];
    for (const block of message.content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

// 真审计硬门禁：verdict=复杂 时，必须真的派生了子智能体且由独立审计员 six-audit 完成审计。
// 元任务例外（改预设本身）由凭证 team.mode='meta-exception' + reason 显式声明，留可审计痕迹。
function makeTeamGate(ctx, state) {
  return function teamGate(agent, receipt) {
    try {
      if (receipt?.complexity?.verdict !== '复杂') return { ok: true };
      const team = receipt?.team;
      if (team?.mode === 'meta-exception') {
        return typeof team.reason === 'string' && team.reason.trim()
          ? { ok: true }
          : { ok: false, reason: 'meta-exception 元任务例外必须写明 reason（为何是在改预设本身）' };
      }

      const st = getSlot(state, keyOf(agent));
      const fb = state.get(FALLBACK);
      const spawned = st.spawnedSubagents.length > 0 ? st.spawnedSubagents : (fb?.spawnedSubagents ?? []);
      const reused = st.reusedSubagentThisTurn || Boolean(fb?.reusedSubagentThisTurn);
      const invokedAudit = st.invokedAuditThisTurn || Boolean(fb?.invokedAuditThisTurn);

      let legacyTeammates = [];
      let hasLegacyTeamsApi = false;
      try {
        const teams = (typeof ctx.get === 'function' ? ctx.get('agentTeams') : undefined) ?? ctx.agentTeams;
        if (teams && typeof teams.tryMembership === 'function' && typeof teams.list === 'function') {
          hasLegacyTeamsApi = true;
          const membership = teams.tryMembership(agent);
          const rows = membership ? teams.list(membership) : [];
          legacyTeammates = Array.isArray(rows) ? rows.filter((r) => r && r.role === 'teammate') : [];
        }
      } catch {}

      const hasAnyTeam = spawned.length > 0 || reused || legacyTeammates.length > 0;
      if (!hasAnyTeam) {
        return {
          ok: false,
          reason:
            'complexity.verdict=复杂 但本轮未派生或复用任何子智能体（请走 team-3: six-plan→six-execute→six-audit，或 team-6: six-what~six-audit）',
        };
      }

      const legacyHasAuditName = legacyTeammates.some((r) =>
        isAuditSubagentName(r?.name ?? r?.agentName ?? '')
      );
      const legacyHasAnonymousRows =
        hasLegacyTeamsApi &&
        legacyTeammates.length > 0 &&
        legacyTeammates.every((r) => r?.name === undefined && r?.agentName === undefined);

      if (!invokedAudit && !legacyHasAuditName && !legacyHasAnonymousRows) {
        return {
          ok: false,
          reason:
            'complexity.verdict=复杂 且虽调用了子智能体，但未检测到独立审计员 six-audit 的调用记录（须确保执行者与审计者分离，由 six-audit 独立审计后再提交凭证）',
        };
      }

      return { ok: true };
    } catch {
      return { ok: true }; // 探测本身出错 → 降级放行，guard 不制造新故障
    }
  };
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// 与 @deepseek-ai/dsh-llm 的 createUserMessage 同构：带唯一 id 的不可变 user 消息。
// source.kind 必须显式给（否则派生历史里会被当成普通用户提问渲染）。
function notice(text, summary) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { ...GUARD_SOURCE, form: 'notice', summary },
  });
}

function isMeaningfulAuditText(text, minLength = 8) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  const minLen = Number.isInteger(minLength) ? Math.max(4, Math.min(30, minLength)) : 8;
  if (trimmed.length < minLen) return false;
  const normalized = trimmed.toLowerCase().replace(/[。！!.,，\s]+/g, '');
  if (TRIVIAL_AUDIT_FILLERS.has(normalized)) return false;
  return true;
}

// 六步凭证的字段完整性与轻量实证校验（向后兼容单参调用 missing(args)）。
// 任一子任务 passed=false、audit 空泛、concluded!==true 或启用的 customAuditItems 未通过都视为「未圆满完成」。
export function missing(args, opts = {}) {
  const out = [];
  if (!args || typeof args !== 'object') return ['整个凭证'];

  const minLen =
    Number.isInteger(opts?.minAuditLength)
      ? Math.max(4, Math.min(30, opts.minAuditLength))
      : 8;

  const c = args.complexity;
  if (!c || typeof c !== 'object') out.push('complexity（复杂度前置判定）');
  else {
    if (!Array.isArray(c.triggered)) out.push('complexity.triggered（命中的判定条目）');
    if (typeof c.safetyKeyword !== 'boolean') out.push('complexity.safetyKeyword（安全关键词）');
    if (c.verdict !== '复杂' && c.verdict !== '简单') out.push('complexity.verdict（复杂/简单）');
  }
  if (!['light', 'standard', 'mixed'].includes(args.path)) out.push('path（light/standard/mixed）');
  const s = args.steps;
  if (!s || typeof s !== 'object') out.push('steps（六步逐项 + 答复）');
  else {
    // 新六步要求「每一步的思考结果都输出」，因此七项状态全部必须为 done，不接受 skipped。
    for (const k of ['what', 'why', 'how', 'divide', 'execute', 'audit', 'answer']) {
      if (s[k] !== 'done') out.push('steps.' + k + ' 必须为 done（每一步都要输出，不可 skipped）');
    }
  }
  if (!Array.isArray(args.subtasks) || args.subtasks.length === 0)
    out.push('subtasks（第 4 步子任务逐项执行与审计结果，至少 1 项）');
  else {
    for (let i = 0; i < args.subtasks.length; i++) {
      const t = args.subtasks[i];
      if (
        !t ||
        typeof t !== 'object' ||
        typeof t.task !== 'string' ||
        typeof t.result !== 'string' ||
        typeof t.audit !== 'string' ||
        typeof t.passed !== 'boolean'
      ) {
        out.push('subtasks[' + i + ']（task/result/audit/passed）');
      } else if (!t.passed) {
        out.push('subtasks[' + i + '].passed=false（子任务审计未通过，须带审计结果回第 1 步循环）');
      } else if (!isMeaningfulAuditText(t.audit, minLen)) {
        out.push(
          'subtasks[' +
            i +
            `].audit 内容过于空泛（须不少于 ${minLen} 字且写明具体核验依据，禁止只填 ok/通过）`
        );
      }
    }
  }
  if (!Array.isArray(args.audit) || args.audit.length !== 8) {
    out.push('audit（长度必须为 8）');
  } else {
    const firstSevenOk = args.audit.slice(0, 7).every((v) => v === true);
    const eighth = args.audit[7];
    const eighthOk = eighth === true || eighth === 'n/a';
    if (!firstSevenOk) out.push('audit[0..6]（前 7 条审计清单须全部为 true）');
    if (!eighthOk) out.push('audit[7]（第 8 条落地留痕须为 true，纯咨询无需落盘任务可填 "n/a"）');
  }

  // 扩展审计项（customAuditItems，0 条启用时零额外要求，100% 向后兼容）
  const enabledCustomItems = Array.isArray(opts?.customAuditItems)
    ? opts.customAuditItems.filter((item) => item && item.enabled)
    : [];
  if (enabledCustomItems.length > 0) {
    const submitted = Array.isArray(args.customAudit) ? args.customAudit : null;
    if (!submitted) {
      out.push(
        `customAudit（已启用 ${enabledCustomItems.length} 条扩展审计清单，须逐条提供 { id, passed, evidence }）`
      );
    } else {
      const byId = new Map();
      for (const row of submitted) {
        if (row && typeof row === 'object' && typeof row.id === 'string' && row.id.trim()) {
          byId.set(row.id.trim().toLowerCase(), row);
        }
      }
      for (const item of enabledCustomItems) {
        const entry = byId.get(String(item.id || '').trim().toLowerCase());
        if (!entry) {
          out.push(`customAudit 缺少扩展审计项 "${item.id}"（${item.title}）`);
          continue;
        }
        const passedOk = entry.passed === true || (item.allowNA === true && entry.passed === 'n/a');
        if (!passedOk) {
          out.push(
            `customAudit["${item.id}"].passed 非法（${item.allowNA ? '须为 true 或 "n/a"' : '不允许 "n/a"，必须为 true'}）`
          );
          continue;
        }
        const requiredLen = entry.passed === 'n/a' ? Math.min(4, minLen) : minLen;
        if (!isMeaningfulAuditText(entry.evidence, requiredLen)) {
          out.push(
            `customAudit["${item.id}"].evidence 实证不足（须不少于 ${requiredLen} 字写明核验依据）`
          );
        }
      }
    }
  }

  if (args.concluded !== true) out.push('concluded（任务圆满完成才为 true）');
  return out;
}

// tools/pre-execute 基础命令安全检测（保持原导出签名与行为完全兼容）：
// 1. PowerShell 致命陷阱直接 deny；
// 2. 删除/破坏性移动命令返回 ask。
export function checkCommandSafety(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) {
    return { kind: 'allow' };
  }
  const cmd = commandLine;

  const sliceTrapRe =
    /\$[A-Za-z_]\w*\s*\[\s*1\s*\.\.\s*\(\s*\$[A-Za-z_]\w*\.Count\s*-\s*1\s*\)\s*\]/i;
  if (sliceTrapRe.test(cmd) && !/\.Count\s*-gt\s*1\b/i.test(cmd)) {
    return {
      kind: 'deny',
      reason:
        '【六步安全拦截 · PowerShell 切片陷阱】检测到未加单元素保护的 `$a[1..($a.Count-1)]` 切片，单元素数组会返回 `[第1项,第0项]` 导致误删自身！必须改写为：`if($a.Count -gt 1){ $a[1..($a.Count-1)] } else { @() }`。',
    };
  }

  if (/\$pid\s*=(?!=)/i.test(cmd)) {
    return {
      kind: 'deny',
      reason:
        '【六步安全拦截 · PowerShell 保留变量】禁止将 `$pid` 用作赋值变量名（系统保留自动变量，会报错或引发异常），请改用 `$procId` 等其他变量名。',
    };
  }

  if (/;\s*elseif\b/i.test(cmd)) {
    return {
      kind: 'deny',
      reason:
        '【六步安全拦截 · PowerShell 语法陷阱】禁止 `...; elseif` 同行写法，请把 `elseif` 紧跟在 `}` 之后或换行书写。',
    };
  }

  const deleteCmdRe =
    /(?:^|[;&|(\r\n])\s*(?:Remove-Item|Move-Item|rm|ri|del|erase|rmdir|rd|mv)(?:\s|$)/i;
  const gitDeleteRe = /\bgit\s+(?:rm|clean)\b/i;
  const nodeFsDeleteRe = /\bfs\.(?:rm|unlink|rmdir)(?:Sync)?\s*\(/;

  if (deleteCmdRe.test(cmd) || gitDeleteRe.test(cmd) || nodeFsDeleteRe.test(cmd)) {
    return {
      kind: 'ask',
      reason:
        '【六步删除双闸硬守卫】检测到删除/移动命令。请确认：① 已向主人列出逐条待删路径清单并获明确确认；② 已完成反事实排错且所有可能错因均已排除。',
      displayReason: '检测到删除/移动命令，请确认已列清待删清单并完成反事实排错',
    };
  }

  return { kind: 'allow' };
}

function receiptTool(state, teamGate, resolveEffectiveSettings, diagStore, warn) {
  return {
    name: 'six_step_receipt',
    description:
      '六步思考执行凭证（v1.5.0）：1是什么→2为什么→3怎么做→4任务划分→5执行→6审计，每步输出且第 6 步审计全部通过后、' +
      '给出最终答复之前必须调用。须完整填写「①复杂度前置判定 / ②路径选择 / ③六步逐项状态 / ' +
      '④第 4 步子任务逐项执行与具实证依据的审计结果 / ⑤第 6 步审计 8 条清单（前 7 条须 true，第 8 条落地留痕支持 true 或 "n/a"）/ ⑥任务是否圆满完成」。' +
      '若设置或项目 .six-step.json 启用了扩展审计项（第 9+ 条），还须在 customAudit 中逐条提交核验结果与实证。' +
      '若 complexity.verdict=复杂，guard 会按 auditGateMode（strict 硬拦截 / warn 告警）核验本轮确实派生/复用了独立审计员 six-audit；' +
      '仅当任务是「改预设本身」的元任务例外时才可不组队，此时填 team.mode=meta-exception 并在 team.reason 写明理由。' +
      '这是内部凭证，不会作为答复正文呈现；每一步都要输出，七项状态全部必须 done（不可 skipped）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['complexity', 'path', 'steps', 'subtasks', 'audit', 'concluded'],
      properties: {
        complexity: {
          type: 'object',
          additionalProperties: false,
          required: ['triggered', 'safetyKeyword', 'verdict'],
          properties: {
            triggered: { type: 'array', items: { type: 'string' } },
            safetyKeyword: { type: 'boolean' },
            verdict: { type: 'string', enum: ['复杂', '简单'] },
          },
        },
        path: { type: 'string', enum: ['light', 'standard', 'mixed'] },
        steps: {
          type: 'object',
          additionalProperties: false,
          required: ['what', 'why', 'how', 'divide', 'execute', 'audit', 'answer'],
          properties: {
            what: { type: 'string', enum: ['done', 'skipped'] },
            why: { type: 'string', enum: ['done', 'skipped'] },
            how: { type: 'string', enum: ['done', 'skipped'] },
            divide: { type: 'string', enum: ['done', 'skipped'] },
            execute: { type: 'string', enum: ['done', 'skipped'] },
            audit: { type: 'string', enum: ['done', 'skipped'] },
            answer: { type: 'string', enum: ['done', 'skipped'] },
          },
        },
        subtasks: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['task', 'result', 'audit', 'passed'],
            properties: {
              task: { type: 'string' },
              result: { type: 'string' },
              audit: {
                type: 'string',
                description: '必须给出具体核验依据（满足配置字数要求，默认 >=8 字），禁止只填 ok/通过。',
              },
              passed: { type: 'boolean' },
            },
          },
        },
        audit: {
          type: 'array',
          description: '长度固定为 8：前 7 条必须为 true；第 8 条落地留痕支持 true 或 "n/a"（纯咨询无需落盘任务）。',
          items: {
            oneOf: [
              { type: 'boolean' },
              { type: 'string', const: 'n/a' },
            ],
          },
        },
        customAudit: {
          type: 'array',
          description: '当设置或项目 .six-step.json 启用了自定义扩展审计清单（第 9+ 条）时，逐条提交核验结果与实证依据。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'passed', 'evidence'],
            properties: {
              id: { type: 'string' },
              passed: {
                oneOf: [
                  { type: 'boolean', const: true },
                  { type: 'string', const: 'n/a' },
                ],
              },
              evidence: { type: 'string' },
            },
          },
        },
        concluded: { type: 'boolean' },
        team: {
          type: 'object',
          additionalProperties: false,
          required: ['mode'],
          properties: {
            mode: { type: 'string', enum: ['team-3', 'team-6', 'team', 'meta-exception'] },
            reason: { type: 'string' },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['accepted', 'message'],
        properties: { accepted: { type: 'boolean' }, message: { type: 'string' } },
      },
      render: (_a, v) => [{ type: 'text', text: v.message }],
    },
    presentCall: () => ({
      card: 'generic',
      title: '六步凭证',
      kind: 'other',
      rawInput: '已提交六步执行凭证',
    }),
    execute(args, exec) {
      const key = keyOf(exec?.agent);
      const st = getSlot(state, key);
      const resolved = resolveEffectiveSettings(exec?.agent);
      const effective = resolved.settings;

      const miss = missing(args, {
        minAuditLength: effective.minAuditLength,
        customAuditItems: effective.customAuditItems,
      });
      if (miss.length) {
        st.receipt = null;
        diagStore.append({
          kind: 'audit',
          tool: 'six_step_receipt',
          outcome: 'rejected',
          source: 'receipt-validation',
          workspaceApplied: resolved.workspaceApplied,
          detail: '凭证字段校验未通过: ' + miss.join('；'),
        });
        return Promise.resolve({
          accepted: false,
          message: '六步凭证不完整或审计依据不足，缺少：' + miss.join('、') + '。补全后重新调用。',
        });
      }

      // 安全关键词强制升级核验：
      // (a) 自声明 safetyKeyword=true 但 verdict='简单' → 逻辑自相矛盾，无论 strict/warn 一律必拒
      if (args.complexity.safetyKeyword === true && args.complexity.verdict === '简单') {
        st.receipt = null;
        const detail = 'complexity.safetyKeyword=true 时禁止将 verdict 判为「简单」，须强制升级为「复杂」';
        diagStore.append({
          kind: 'audit',
          tool: 'six_step_receipt',
          outcome: 'rejected',
          source: 'safety-keyword-upgrade',
          workspaceApplied: resolved.workspaceApplied,
          detail,
        });
        return Promise.resolve({
          accepted: false,
          message: '六步凭证被安全关键词规则拒绝：' + detail + '。',
        });
      }

      const warnNotes = [];

      // (a2) complexityThreshold 运行时核验：命中复杂条目数 >= 生效阈值时不可判为「简单」
      const triggeredCount = Array.isArray(args.complexity?.triggered)
        ? args.complexity.triggered.length
        : 0;
      if (triggeredCount >= effective.complexityThreshold && args.complexity.verdict === '简单') {
        const detail = `complexity.triggered 已命中 ${triggeredCount} 条，达到当前复杂度阈值（≥${effective.complexityThreshold} 条），须升级为 complexity.verdict="复杂"（不可判为「简单」）`;
        if (effective.auditGateMode === 'warn') {
          warn('[auditGateMode=warn] ' + detail);
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'warn',
            source: 'complexity-threshold',
            workspaceApplied: resolved.workspaceApplied,
            detail,
          });
          warnNotes.push(detail);
        } else {
          st.receipt = null;
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'rejected',
            source: 'complexity-threshold',
            workspaceApplied: resolved.workspaceApplied,
            detail,
          });
          return Promise.resolve({
            accepted: false,
            message: '六步凭证被复杂度阈值门禁拒绝：' + detail + '。请按复杂/标准路径重新执行后提交凭证。',
          });
        }
      }

      // (b) 本轮用户消息命中安全关键词却把 verdict 判为「简单」
      const fb = state.get(FALLBACK);
      const matchedKws =
        st.matchedSafetyKeywords.length > 0
          ? st.matchedSafetyKeywords
          : (fb?.matchedSafetyKeywords ?? []);

      if (matchedKws.length > 0 && args.complexity.verdict === '简单') {
        const kwText = matchedKws.join(', ');
        const detail = `本轮用户输入命中安全关键词 [${kwText}]，应强制升级为 complexity.verdict="复杂"（不可判为「简单」）`;
        if (effective.auditGateMode === 'warn') {
          warn('[auditGateMode=warn] ' + detail);
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'warn',
            source: 'safety-keyword-upgrade',
            workspaceApplied: resolved.workspaceApplied,
            detail,
          });
          warnNotes.push(detail);
        } else {
          st.receipt = null;
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'rejected',
            source: 'safety-keyword-upgrade',
            workspaceApplied: resolved.workspaceApplied,
            detail,
          });
          return Promise.resolve({
            accepted: false,
            message: '六步凭证被安全关键词强制升级门禁拒绝：' + detail + '。请按复杂/标准路径重新执行后提交凭证。',
          });
        }
      }

      // (c) 独立审计门禁（支持 strict / warn）
      const gate = teamGate(exec?.agent, args);
      if (!gate.ok) {
        if (effective.auditGateMode === 'warn') {
          warn('[auditGateMode=warn] 独立审计门禁告警放行: ' + gate.reason);
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'warn',
            source: 'team-gate',
            workspaceApplied: resolved.workspaceApplied,
            detail: gate.reason,
          });
          st.warnedTeamGateThisTurn = true;
          warnNotes.push(gate.reason);
        } else {
          st.receipt = null;
          diagStore.append({
            kind: 'audit',
            tool: 'six_step_receipt',
            outcome: 'rejected',
            source: 'team-gate',
            workspaceApplied: resolved.workspaceApplied,
            detail: gate.reason,
          });
          return Promise.resolve({
            accepted: false,
            message:
              '六步凭证被团队/独立审计硬门禁拒绝：' +
              gate.reason +
              '。请真用 subagent 走完团队路径并由 six-audit 独立审计后重新提交；若确属改预设本身的元任务例外，填 team.mode=meta-exception 并写明 reason。',
          });
        }
      }

      st.receipt = args;
      st.circuitBroken = false;

      if (warnNotes.length > 0) {
        return Promise.resolve({
          accepted: true,
          message:
            '⚠️ [auditGateMode=warn 告警放行] 六步执行凭证已登记，但存在门禁告警：' +
            warnNotes.join('；') +
            '。已写入诊断日志，允许给出最终答复。',
        });
      }

      diagStore.append({
        kind: 'audit',
        tool: 'six_step_receipt',
        outcome: 'accepted',
        source: effective.auditGateMode,
        workspaceApplied: resolved.workspaceApplied,
        detail: `verdict=${args.complexity.verdict}, path=${args.path}, subtasks=${args.subtasks.length}`,
      });

      return Promise.resolve({
        accepted: true,
        message: '六步执行凭证已登记，任务圆满完成，允许给出最终答复。',
      });
    },
  };
}

export function apply(ctx, config = {}) {
  const state = new WeakMap();
  const settingsStore = new SixStepSettingsStore(config?.settingsPath);
  const diagStore = new SixStepDiagnosticsStore(
    config?.diagnosticsPath || defaultDiagnosticsPath(settingsStore.path)
  );
  const workspaceLoader = new WorkspaceConfigLoader();

  const warn = (msg) => {
    try {
      ctx.logger?.warn?.('[six-step-guard] ' + msg);
    } catch {}
  };

  const fallbackMaxRetries = Math.max(
    1,
    Number.parseInt(String(config?.maxRetries ?? process.env.SIX_STEP_MAX_RETRIES ?? '3'), 10) || 3
  );

  function resolveEffectiveSettings(agent) {
    const globalSettings = settingsStore.read();
    const workspaceDir = resolveWorkspaceDir(ctx, agent);
    if (!workspaceDir) {
      return {
        settings: globalSettings,
        globalSettings,
        workspaceDir: null,
        configPath: null,
        workspaceApplied: false,
        appliedKeys: [],
        blockedOverrides: [],
        error: null,
      };
    }
    const loaded = workspaceLoader.load(workspaceDir);
    const merged = mergeWorkspaceSettings(globalSettings, loaded.overlay, loaded);

    // P2-5：工作区配置解析异常或存在越权降级拦截时，写入去重后的 kind:'workspace' 诊断记录
    if (merged.error || (Array.isArray(merged.blockedOverrides) && merged.blockedOverrides.length > 0)) {
      try {
        const st = getSlot(state, keyOf(agent));
        const issueKey =
          (merged.configPath || merged.workspaceDir || '') +
          '|' +
          (merged.error || '') +
          '|' +
          (merged.blockedOverrides || []).map((b) => b.key).join(',');
        if (!st.loggedWorkspaceIssues.has(issueKey)) {
          st.loggedWorkspaceIssues.add(issueKey);
          const detail = merged.error
            ? merged.error
            : '已拦截越权降级：' + merged.blockedOverrides.map((b) => `${b.key}(${b.reason})`).join('；');
          diagStore.append({
            kind: 'workspace',
            tool: 'policy-engine',
            outcome: merged.error ? 'error' : 'warn',
            source: 'workspace-config',
            workspaceApplied: merged.workspaceApplied,
            detail,
          });
        }
      } catch {}
    }

    return {
      ...merged,
      globalSettings,
    };
  }

  function resolveEffectiveMaxRetries(resolved) {
    if (
      resolved?.workspaceApplied &&
      Array.isArray(resolved.appliedKeys) &&
      resolved.appliedKeys.includes('maxRetries')
    ) {
      return resolved.settings.maxRetries;
    }
    if (settingsStore.hasExplicitKey('maxRetries')) {
      return resolved.settings.maxRetries;
    }
    return fallbackMaxRetries;
  }

  const teamGate = makeTeamGate(ctx, state);

  ctx.tools.register(receiptTool(state, teamGate, resolveEffectiveSettings, diagStore, warn));

  // v1.5.0：仅对顶层 Lead 注入单条完整运行时策略摘要（通过 ctx.inject 消除 systemPrompt 加载竞态）。
  const registerRoleModelContext = (targetCtx) => {
    try {
      const systemPrompt =
        (typeof targetCtx?.get === 'function' ? targetCtx.get('systemPrompt') : undefined)
        ?? targetCtx?.systemPrompt;
      if (systemPrompt && typeof systemPrompt.context === 'function') {
        systemPrompt.context({
          name: 'six-step:role-models',
          order: 121,
          interpolate: false,
          text: (context) => {
            try {
              if (!context?.agent || isTeammate(ctx, context.agent)) return '';
              const resolved = resolveEffectiveSettings(context.agent);
              const st = state.get(keyOf(context.agent));
              const fb = state.get(FALLBACK);
              const matchedSafetyKeywords =
                st?.matchedSafetyKeywords?.length > 0
                  ? st.matchedSafetyKeywords
                  : (fb?.matchedSafetyKeywords ?? []);
              return formatRuntimePromptSummary(resolved.settings, resolved, {
                matchedSafetyKeywords,
                effectiveMaxRetries: resolveEffectiveMaxRetries(resolved),
              });
            } catch {
              return '';
            }
          },
        });
      }
    } catch (error) {
      warn('systemPrompt.context registration error: ' + (error?.message ?? String(error)));
    }
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (spCtx) => {
      registerRoleModelContext(spCtx);
    });
  } else {
    registerRoleModelContext(ctx);
  }

  // tools/pre-execute 统一策略裁决：
  // PS 致命陷阱(deny) > customDenyPatterns(deny) > protectedPaths(Shell+FS均deny) > deleteGuardMode(ask/deny/off)
  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const resolved = resolveEffectiveSettings(exec?.agent);
      const decision = evaluatePreExecutePolicy(
        exec,
        resolved.settings,
        resolved.workspaceDir,
        checkCommandSafety
      );
      if (decision && (decision.kind === 'deny' || decision.kind === 'ask')) {
        diagStore.append({
          kind: 'guard',
          tool: String(exec?.name || ''),
          outcome: decision.kind,
          source: decision.meta?.source || 'policy',
          workspaceApplied: resolved.workspaceApplied,
          detail: decision.reason || '',
        });
        return decision.displayReason
          ? {
              kind: decision.kind,
              reason: decision.reason,
              displayReason: decision.displayReason,
            }
          : {
              kind: decision.kind,
              reason: decision.reason,
            };
      }
    } catch (error) {
      warn('tools/pre-execute error: ' + (error?.message ?? String(error)));
    }
    return next();
  });

  // tools/execute：按六步角色类落地模型配置、roleExtraPrompts / customAuditItems 注入，并默认严格跟随 Lead 主会话模型。
  ctx.on('tools/execute', async (exec, next) => {
    const toolName = String(exec?.name || '').toLowerCase();
    const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};

    if (toolName === 'subagent' || toolName === 'subagent_fork') {
      const role = resolveSixStepRole(args);
      if (!role) return next();

      const resolved = resolveEffectiveSettings(exec?.agent);
      const settings = resolved.settings;
      const subName = typeof args.name === 'string' ? args.name.trim() : '';
      const injection = buildSubagentPromptInjection(role, settings, args.prompt ?? '');
      const subagents =
        (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents;
      const parent = exec?.agent;

      const buildSpec = (agentOptions, promptText) => {
        const providerName = toolName === 'subagent_fork' ? 'fork' : 'spawn';
        const agentPreset =
          typeof args.agent_preset === 'string' && args.agent_preset.trim().length > 0
            ? args.agent_preset.trim()
            : undefined;
        const maxDepth =
          typeof subagents?.resolveMaxDepth === 'function'
            ? subagents.resolveMaxDepth(undefined)
            : undefined;
        const childName =
          typeof args.name === 'string' && args.name.trim().length > 0
            ? args.name.trim()
            : undefined;

        return {
          provider: providerName,
          label: String(args.description ?? ''),
          ...(childName !== undefined ? { name: childName } : {}),
          prompt: [{ type: 'text', text: String(promptText ?? '') }],
          parent,
          ...(agentPreset !== undefined ? { agentPreset } : {}),
          ...(agentOptions !== undefined ? { agentOptions } : {}),
          ...(maxDepth !== undefined ? { maxDepth } : {}),
          signal: exec.signal,
          delivery: 'parent',
        };
      };

      // P1-1 & P1-3：若 Lead 显式传入 provider / model / reasoning_effort：
      //   - 无需注入补充指令/扩展审计项时，直接放行 next() 不覆盖；
      //   - 需要注入时，严格校验白名单与完整性后通过 startActivation 落地显式模型 + 注入指令，不合规退回 next() 交由原生校验。
      if (hasExplicitModelRequest(args)) {
        const explicitProvider = typeof args.provider === 'string' ? args.provider.trim() : '';
        const explicitModel = typeof args.model === 'string' ? args.model.trim() : '';
        const explicitEffort =
          typeof args.reasoning_effort === 'string' ? args.reasoning_effort.trim() : '';

        if (
          injection.injected &&
          subagents &&
          typeof subagents.startActivation === 'function' &&
          canSafelyStartExplicitModel(ctx, parent, explicitProvider, explicitModel)
        ) {
          const explicitAgentOptions = {
            provider: explicitProvider,
            model: explicitModel,
            reasoningEffort: explicitEffort || undefined,
          };
          exec.signal?.throwIfAborted?.();
          const started = await subagents.startActivation(
            buildSpec(explicitAgentOptions, injection.prompt)
          );
          diagStore.append({
            kind: 'route',
            tool: toolName,
            role,
            subagentName: started?.name || subName,
            outcome: 'explicit-override',
            source: 'explicit',
            provider: explicitProvider,
            model: explicitModel,
            reasoningEffort: explicitEffort,
            fallback: false,
            injectedPrompt: true,
            workspaceApplied: resolved.workspaceApplied,
            detail: '按 Lead 显式指定模型启动并已注入角色补充指令/扩展审计清单',
          });
          return {
            isError: false,
            value: { kind: 'activation', name: started.name },
            content: [{ type: 'text', text: `started subagent ${started.name}` }],
          };
        }

        diagStore.append({
          kind: 'route',
          tool: toolName,
          role,
          subagentName: subName,
          outcome: 'explicit-override',
          source: 'explicit',
          provider: explicitProvider,
          model: explicitModel,
          reasoningEffort: explicitEffort,
          fallback: false,
          injectedPrompt: false,
          workspaceApplied: resolved.workspaceApplied,
          detail: injection.injected
            ? 'Lead 显式模型参数未满足白名单/完整性校验，退回原生 tool-subagent 处理'
            : 'Lead 显式指定临时模型参数，直接放行不覆盖',
        });
        return next();
      }

      const route = getRoleModel(settings, role);
      const routeSource =
        resolved.workspaceApplied &&
        Array.isArray(resolved.overriddenRoleModels) &&
        resolved.overriddenRoleModels.includes(role)
          ? 'workspace'
          : 'global';

      if (route !== null) {
        if (!subagents || typeof subagents.startActivation !== 'function' || !parent) {
          return next();
        }
        // P1-2b：未指定 reasoningEffort 时显式传递 undefined，避免同模型场景下泄漏父级 reasoningEffort。
        const agentOptions = {
          provider: route.provider,
          model: route.model,
          reasoningEffort: route.reasoningEffort || undefined,
        };

        exec.signal?.throwIfAborted?.();
        try {
          const started = await subagents.startActivation(buildSpec(agentOptions, injection.prompt));
          diagStore.append({
            kind: 'route',
            tool: toolName,
            role,
            subagentName: started?.name || subName,
            outcome: 'routed',
            source: routeSource,
            provider: route.provider,
            model: route.model,
            reasoningEffort: route.reasoningEffort || '',
            fallback: false,
            injectedPrompt: injection.injected,
            workspaceApplied: resolved.workspaceApplied,
            detail: `按角色配置路由至 ${route.provider}/${route.model}`,
          });
          return {
            isError: false,
            value: { kind: 'activation', name: started.name },
            content: [{ type: 'text', text: `started subagent ${started.name}` }],
          };
        } catch (error) {
          if (isSystemControlError(error, exec.signal)) {
            throw error;
          }
          const errMsg = error instanceof Error ? error.message : String(error);
          const routeLabel =
            `${route.provider}/${route.model}` +
            (route.reasoningEffort ? ` (${route.reasoningEffort})` : '');

          if (settings.fallbackToLead !== false) {
            warn(
              `角色 six-${role} 配置的模型 "${routeLabel}" 启动失败（${errMsg}），已自动回退至主会话（Lead）模型。`
            );
            exec.signal?.throwIfAborted?.();
            const fallbackStarted = await subagents.startActivation(
              buildSpec(undefined, injection.prompt)
            );
            diagStore.append({
              kind: 'route',
              tool: toolName,
              role,
              subagentName: fallbackStarted?.name || subName,
              outcome: 'fallback',
              source: routeSource,
              provider: route.provider,
              model: route.model,
              reasoningEffort: route.reasoningEffort || '',
              fallback: true,
              injectedPrompt: injection.injected,
              workspaceApplied: resolved.workspaceApplied,
              detail: `回退至 Lead 主会话模型（原错误: ${errMsg}）`,
            });
            return {
              isError: false,
              value: { kind: 'activation', name: fallbackStarted.name },
              content: [{ type: 'text', text: `started subagent ${fallbackStarted.name}` }],
              additionalContexts: [
                notice(
                  `【六步思考 · 模型路由自动回退】角色 six-${role} 配置的模型 "${routeLabel}" 不可用（原因：${errMsg}），已自动回退至主会话（Lead）模型启动子智能体 ${fallbackStarted.name}。如需调整，请前往 DSH「设置 → 六步思考」检查模型配置。`,
                  `six-step model fallback · six-${role}`
                ),
              ],
            };
          }

          diagStore.append({
            kind: 'route',
            tool: toolName,
            role,
            subagentName: subName,
            outcome: 'error',
            source: routeSource,
            provider: route.provider,
            model: route.model,
            reasoningEffort: route.reasoningEffort || '',
            fallback: false,
            injectedPrompt: injection.injected,
            workspaceApplied: resolved.workspaceApplied,
            detail: `模型不可用且关闭回退: ${errMsg}`,
          });

          const message =
            `【六步思考 · 角色模型启动失败】角色 six-${role} 配置的模型 "${routeLabel}" 不可用（原因：${errMsg}），且当前已关闭自动回退。` +
            '请前往 DSH「设置 → 六步思考」检查该角色的模型配置，或开启「所选模型不可用时自动回退至主会话（Lead）」。';
          return {
            isError: true,
            error: {
              message,
              ...(error && typeof error === 'object' && typeof error.code === 'string'
                ? { info: { name: String(error.name || 'Error'), code: error.code } }
                : {}),
            },
            content: [{ type: 'text', text: `Error: ${message}` }],
          };
        }
      }

      // 未配置角色模型（默认跟随 Lead）：
      // 若全局设置了 subagentModelSelection.defaultRoute 或存在 roleExtraPrompts / customAuditItems 注入，
      // 则直调 startActivation（省略 agentOptions）保卫跟随 Lead 并落实提示词注入。
      let globalDefaultRoute;
      try {
        const modelSel =
          (typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined)
          ?? ctx.subagentModelSelection;
        globalDefaultRoute = modelSel?.defaultRoute?.();
      } catch {}

      if (
        (globalDefaultRoute || injection.injected) &&
        !hasExplicitModelRequest(args) &&
        subagents &&
        typeof subagents.startActivation === 'function' &&
        parent
      ) {
        exec.signal?.throwIfAborted?.();
        const started = await subagents.startActivation(buildSpec(undefined, injection.prompt));
        diagStore.append({
          kind: 'route',
          tool: toolName,
          role,
          subagentName: started?.name || subName,
          outcome: 'follow-lead',
          source: 'lead',
          fallback: false,
          injectedPrompt: injection.injected,
          workspaceApplied: resolved.workspaceApplied,
          detail: injection.injected
            ? '跟随 Lead 主会话模型并已注入角色指令/扩展审计清单'
            : '已拦截全局 defaultModel，保卫跟随 Lead 主会话模型',
        });
        return {
          isError: false,
          value: { kind: 'activation', name: started.name },
          content: [{ type: 'text', text: `started subagent ${started.name}` }],
        };
      }

      diagStore.append({
        kind: 'route',
        tool: toolName,
        role,
        subagentName: subName,
        outcome: 'follow-lead',
        source: 'lead',
        fallback: false,
        injectedPrompt: false,
        workspaceApplied: resolved.workspaceApplied,
        detail: '默认跟随 Lead 主会话模型',
      });
      return next();
    }

    // 复用已有六步子智能体时，按最新生效配置同步其模型（全段容错，绝不阻断 send_message）。
    if (toolName === 'send_message') {
      try {
        const targetRaw = String(args?.to ?? args?.target ?? args?.agent ?? args?.name ?? '').trim();
        const role = targetRaw ? resolveSixStepRole({ name: targetRaw }) : null;
        const subagents =
          (typeof ctx.get === 'function' ? ctx.get('subagents') : undefined) ?? ctx.subagents;
        const parent = exec?.agent;

        if (
          role &&
          parent &&
          subagents &&
          typeof subagents.resolveName === 'function' &&
          typeof subagents.selectModel === 'function'
        ) {
          const resolved = resolveEffectiveSettings(parent);
          const settings = resolved.settings;
          const route = getRoleModel(settings, role);
          let desiredSelection = null;
          let syncSource = 'lead';
          if (route) {
            syncSource =
              resolved.workspaceApplied &&
              Array.isArray(resolved.overriddenRoleModels) &&
              resolved.overriddenRoleModels.includes(role)
                ? 'workspace'
                : 'global';
            desiredSelection = route.reasoningEffort
              ? { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }
              : { provider: route.provider, model: route.model };
          } else {
            const parentSel = parent?.model?.current?.();
            if (
              parentSel &&
              typeof parentSel.provider === 'string' &&
              parentSel.provider.trim() &&
              typeof parentSel.model === 'string' &&
              parentSel.model.trim()
            ) {
              desiredSelection = parentSel.reasoningEffort
                ? {
                    provider: parentSel.provider,
                    model: parentSel.model,
                    reasoningEffort: parentSel.reasoningEffort,
                  }
                : { provider: parentSel.provider, model: parentSel.model };
            }
          }

          if (desiredSelection) {
            const childId = await subagents.resolveName(parent, targetRaw, exec.signal);
            if (childId && childId !== parent.id) {
              await subagents.selectModel(
                childId,
                desiredSelection,
                { kind: 'ancestor', agent: parent },
                exec.signal
              );
              diagStore.append({
                kind: 'route',
                tool: 'send_message',
                role,
                subagentName: targetRaw,
                outcome: 'synced',
                source: syncSource,
                provider: desiredSelection.provider,
                model: desiredSelection.model,
                reasoningEffort: desiredSelection.reasoningEffort || '',
                fallback: false,
                injectedPrompt: false,
                workspaceApplied: resolved.workspaceApplied,
                detail: `复用子智能体模型已同步至 ${desiredSelection.provider}/${desiredSelection.model}`,
              });
            }
          }
        }
      } catch (error) {
        warn('send_message model sync skipped: ' + (error?.message ?? String(error)));
      }
      return next();
    }

    return next();
  });

  // 追踪本轮实际派生/复用的 subagent（特别是独立审计员 six-audit）。
  ctx.on('tools/result', (exec, result) => {
    try {
      if (result?.isError) return;
      const toolName = String(exec?.name || '').toLowerCase();
      const args = exec?.arguments || {};
      const st = getSlot(state, keyOf(exec?.agent));

      if (toolName === 'subagent' || toolName === 'subagent_fork') {
        const subName = String(args?.name || '').trim().toLowerCase();
        const isAudit = isAuditSubagentCall(args);
        st.spawnedSubagents.push({ name: subName, isAudit, ts: Date.now() });
        st.everSpawnedSubagents.push(subName);
        if (isAudit) {
          st.invokedAuditThisTurn = true;
          st.everSpawnedAudit = true;
        }
        return;
      }

      if (toolName === 'send_message' && st.everSpawnedSubagents.length > 0) {
        st.reusedSubagentThisTurn = true;
        if (isAuditSendMessage(args, st.everSpawnedAudit)) {
          st.invokedAuditThisTurn = true;
        }
      }
    } catch (error) {
      warn('tools/result tracker error: ' + (error?.message ?? String(error)));
    }
  });

  // 真实用户输入开启新一轮：清空上一轮凭证、重做计数与本轮子智能体记录，并扫描本轮用户消息的安全关键词。
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (Array.isArray(messages) && messages.some((m) => m?.source?.kind === 'user')) {
      let matchedKeywords = [];
      try {
        const resolved = resolveEffectiveSettings(agent);
        const userText = messages
          .filter((m) => m?.source?.kind === 'user')
          .map(extractMessageText)
          .filter(Boolean)
          .join('\n');
        if (userText) {
          matchedKeywords = findMatchedSafetyKeywords(userText, resolved.settings);
        }
      } catch {}

      const resetSlot = (slot) => {
        slot.receipt = null;
        slot.retries = 0;
        slot.circuitBroken = false;
        slot.spawnedSubagents = [];
        slot.reusedSubagentThisTurn = false;
        slot.invokedAuditThisTurn = false;
        slot.matchedSafetyKeywords = [...matchedKeywords];
        slot.warnedTeamGateThisTurn = false;
        slot.loggedWorkspaceIssues = new Set();
      };
      resetSlot(getSlot(state, keyOf(agent)));
      resetSlot(getSlot(state, FALLBACK));
    }
    return next();
  });

  // 唯一能在「答完」之后拒绝收工的缝（serial，await 后才提交 turn 边界）。
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      // 复杂任务下派生的子智能体只做分工步骤，豁免强制凭证（顶层 Lead 仍必须提交）。
      if (isTeammate(ctx, agent)) return;
      const key = keyOf(agent);
      const st = getSlot(state, key);

      // 兜底：工具执行时 exec.agent 缺失会把凭证与追踪记在 FALLBACK 槽，这里补认领。
      if (key !== FALLBACK) {
        const fb = state.get(FALLBACK);
        if (fb) {
          if (!st.receipt && fb.receipt) {
            st.receipt = fb.receipt;
            fb.receipt = null;
          }
          if (fb.spawnedSubagents.length > 0) {
            st.spawnedSubagents.push(...fb.spawnedSubagents);
            fb.spawnedSubagents = [];
          }
          if (fb.reusedSubagentThisTurn) {
            st.reusedSubagentThisTurn = true;
            fb.reusedSubagentThisTurn = false;
          }
          if (fb.invokedAuditThisTurn) {
            st.invokedAuditThisTurn = true;
            fb.invokedAuditThisTurn = false;
          }
          if (fb.warnedTeamGateThisTurn) {
            st.warnedTeamGateThisTurn = true;
            fb.warnedTeamGateThisTurn = false;
          }
        }
      }

      const resolved = resolveEffectiveSettings(agent);
      const effective = resolved.settings;
      const maxRetries = resolveEffectiveMaxRetries(resolved);

      if (st.receipt) {
        const gate = teamGate(agent, st.receipt);
        if (gate.ok || effective.auditGateMode === 'warn') {
          if (!gate.ok && effective.auditGateMode === 'warn' && !st.warnedTeamGateThisTurn) {
            warn('[auditGateMode=warn] turn-stopping 独立审计门禁告警放行: ' + gate.reason);
            diagStore.append({
              kind: 'audit',
              tool: 'agent/turn-stopping',
              outcome: 'warn',
              source: 'team-gate',
              workspaceApplied: resolved.workspaceApplied,
              detail: gate.reason,
            });
            st.warnedTeamGateThisTurn = true;
          }
          st.receipt = null;
          st.retries = 0;
          st.circuitBroken = false;
          return;
        }
        st.receipt = null; // strict 门禁不通过 → 当作无凭证拦回重做
      }

      // 软熔断已触发过一次且模型已按要求输出人工接管汇报 → 放行收工等待主人裁决。
      if (st.circuitBroken) {
        st.retries = 0;
        st.circuitBroken = false;
        return;
      }

      st.retries += 1;
      if (st.retries >= maxRetries) {
        st.circuitBroken = true;
        agent.steer(
          notice(
            `【六步思考 · 软熔断触发（已连续拦截 ${st.retries}/${maxRetries} 次）】` +
              '为防止死循环消耗过多额度，守卫已触发人工接管软熔断。请立即停止盲目重试，向主人清晰汇报：' +
              '① 当前卡在哪个环节（例如缺少外部信息、凭证校验未过原因、子智能体阻塞或需求冲突）；' +
              '② 已完成的部分与剩余未完成项；' +
              '③ 给出 2–3 个可操作选项由主人拍板（继续攻克 / 调整范围 / 人工接管）。' +
              '本条汇报发出后将允许正常收工等待主人指示。',
            'six-step soft circuit breaker · retry ' + st.retries
          )
        );
        return;
      }

      agent.steer(
        notice(
          '【六步思考 · 执行完整性拦截】你在给出最终答复之前没有调用 six_step_receipt 提交完整凭证，本轮不允许收工。这是硬性要求，不是建议。' +
            '必须按六步思考铁律重新完整走一遍并逐步输出，最终答复中须出现六个固定格子（顺序固定、缺一不可；🟢 轻量路径可把六步放进 `<details><summary>六步思考过程（🟢 轻量）</summary>...</details>` 折叠块中）：' +
            '【WHAT】是什么（逐字拆解，一个词都不漏）' +
            '【WHY】为什么（意图判断 + 判据）' +
            '【HOW】怎么做（执行方案 + 完成标准）' +
            '【DIVIDE】任务划分（编号 / 输入 / 输出与验收 / 依赖）' +
            '【EXECUTE】执行（每个子任务的执行结果）' +
            '【AUDIT】审计（每个子任务按 8 条清单逐项勾选 + 总审计结论，前 7 条全 true，第 8 条落地留痕支持 true 或 "n/a"）。' +
            '六格之外：①复杂度前置判定 → ②路径选择 也要输出；若审计不满足，带审计结果回第 1 步循环，直到任务圆满完成；' +
            `然后在最终答复前调用 six_step_receipt 把每一环结果填全（steps 七项全 done、subtasks 逐项 passed=true 且 audit 写明具体核验依据 ≥${effective.minAuditLength} 字、concluded=true）。` +
            '若判定为复杂，必须真的走团队路径（默认推荐 team-3：six-plan→six-execute→six-audit，或 team-6：six-what~six-audit）并由独立审计员 six-audit 完成审计；' +
            '若确属改预设本身的元任务例外，须在凭证 team.mode=meta-exception 写明 reason。' +
            `这是第 ${st.retries} / ${maxRetries} 次拦截（满 ${maxRetries} 次将触发软熔断交由主人接管）。`,
          'six-step receipt required · retry ' + st.retries
        )
      );
    } catch (error) {
      warn('turn-stopping handler error: ' + (error?.message ?? String(error)));
    }
  });
}
