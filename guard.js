// 六步思考 · 执行完整性 guard（v1.4.0 · 7 项优化增强版）
// 六步：1是什么 → 2为什么 → 3怎么做 → 4任务划分 → 5执行 → 6审计（每步输出，审计不通过带结果回 1 循环，直到圆满完成）。
// 挂进 preset-six-step 的 config.plugins：作用域自动限定到选中「六步思考」预设的 agent。
// 机制：
// 1. 模型在最终答复之前必须调用 six_step_receipt 提交一份「六步凭证」；
// 2. 真审计门禁：complexity.verdict=复杂 时强制核验本轮确实派生/复用了独立审计员 six-audit（或元任务例外）；
//    且 subtasks[].audit 须 >= 8 字写明具体核验依据，禁止只填 ok/通过等空泛词；
// 3. 第 8 条「落地留痕」支持 true 或 "n/a"（纯咨询/无需落盘任务）；
// 4. tools/pre-execute 代码级硬拦截：PowerShell 切片陷阱 / $pid= / ; elseif 直接 deny；删除/移动命令弹出 ask 确认；
// 5. 轮次收工（agent/turn-stopping）缺凭证或未过门禁时拦回重做，连续满 maxRetries（默认 3）次触发软熔断交由主人拍板。
// 零 @deepseek-ai/* 静态依赖：只用 node:crypto + cordis 注入的 tools 服务 + ctx.logger。
import { randomUUID } from 'node:crypto';

export const name = 'six-step-guard';
export const inject = ['tools'];

const GUARD_SOURCE = { kind: 'six-step-guard' };
const FALLBACK = {};
const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'pwsh_persistent', 'bash_persistent']);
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
// 同时兼容 DSH 0.3.x（origin === 'subagent' 与 ctx.subagents.rootOf）和旧版（agentTeams / parentSession）。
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

function isMeaningfulAuditText(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (trimmed.length < 8) return false;
  const normalized = trimmed.toLowerCase().replace(/[。！!.,，\s]+/g, '');
  if (TRIVIAL_AUDIT_FILLERS.has(normalized)) return false;
  return true;
}

// 六步凭证的字段完整性与轻量实证校验。
// 任一子任务 passed=false、audit 空泛、concluded!==true 都视为「未圆满完成」，凭证不予登记。
export function missing(args) {
  const out = [];
  if (!args || typeof args !== 'object') return ['整个凭证'];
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
      } else if (!isMeaningfulAuditText(t.audit)) {
        out.push(
          'subtasks[' +
            i +
            '].audit 内容过于空泛（须不少于 8 字且写明具体核验依据，禁止只填 ok/通过）'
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
  if (args.concluded !== true) out.push('concluded（任务圆满完成才为 true）');
  return out;
}

// tools/pre-execute 代码级安全门禁：
// 1. PowerShell 致命陷阱直接 deny；
// 2. 删除/破坏性移动命令弹出 ask 审批（将删除双闸落到代码层）。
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

function receiptTool(state, teamGate) {
  return {
    name: 'six_step_receipt',
    description:
      '六步思考执行凭证（v1.4.0）：1是什么→2为什么→3怎么做→4任务划分→5执行→6审计，每步输出且第 6 步审计全部通过后、' +
      '给出最终答复之前必须调用。须完整填写「①复杂度前置判定 / ②路径选择 / ③六步逐项状态 / ' +
      '④第 4 步子任务逐项执行与具实证依据的审计结果 / ⑤第 6 步审计 8 条清单（前 7 条须 true，第 8 条落地留痕支持 true 或 "n/a"）/ ⑥任务是否圆满完成」。' +
      '任一子任务 passed=false、audit 空泛或 concluded 不为 true 都会被 guard 拦回重做。' +
      '若 complexity.verdict=复杂，guard 会核验本轮确实派生/复用了独立审计员 six-audit（防止只声明组队却单干或执行者自审）；' +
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
                description: '必须给出具体核验依据（>=8 字，如读了哪些文件/跑了哪些测试/核对项），禁止只填 ok/通过。',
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
      const miss = missing(args);
      if (miss.length) {
        st.receipt = null;
        return Promise.resolve({
          accepted: false,
          message: '六步凭证不完整或审计依据不足，缺少：' + miss.join('、') + '。补全后重新调用。',
        });
      }
      const gate = teamGate(exec?.agent, args);
      if (!gate.ok) {
        st.receipt = null;
        return Promise.resolve({
          accepted: false,
          message:
            '六步凭证被团队/独立审计硬门禁拒绝：' +
            gate.reason +
            '。请真用 subagent 走完团队路径并由 six-audit 独立审计后重新提交；若确属改预设本身的元任务例外，填 team.mode=meta-exception 并写明 reason。',
        });
      }
      st.receipt = args;
      st.circuitBroken = false;
      return Promise.resolve({
        accepted: true,
        message: '六步执行凭证已登记，任务圆满完成，允许给出最终答复。',
      });
    },
  };
}

export function apply(ctx, config = {}) {
  const state = new WeakMap();
  const warn = (msg) => {
    try {
      ctx.logger?.warn?.('[six-step-guard] ' + msg);
    } catch {}
  };
  const maxRetries = Math.max(
    1,
    Number.parseInt(String(config?.maxRetries ?? process.env.SIX_STEP_MAX_RETRIES ?? '3'), 10) || 3
  );
  const teamGate = makeTeamGate(ctx, state);

  ctx.tools.register(receiptTool(state, teamGate));

  // 优化 #4：tools/pre-execute 代码级拦截 PowerShell 致命陷阱（deny）与删除/移动命令（ask）。
  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const toolName = String(exec?.name || '').toLowerCase();
      if (SHELL_TOOL_NAMES.has(toolName)) {
        const cmd = exec?.arguments?.command ?? exec?.arguments?.script ?? '';
        const safety = checkCommandSafety(cmd);
        if (safety.kind === 'deny' || safety.kind === 'ask') {
          return safety;
        }
      }
    } catch (error) {
      warn('tools/pre-execute error: ' + (error?.message ?? String(error)));
    }
    return next();
  });

  // 优化 #3：追踪本轮实际派生/复用的 subagent（特别是独立审计员 six-audit）。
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

  // 真实用户输入开启新一轮：清空上一轮凭证、重做计数与本轮子智能体记录（保留跨轮可复用的 everSpawned*）。
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (Array.isArray(messages) && messages.some((m) => m?.source?.kind === 'user')) {
      const resetSlot = (slot) => {
        slot.receipt = null;
        slot.retries = 0;
        slot.circuitBroken = false;
        slot.spawnedSubagents = [];
        slot.reusedSubagentThisTurn = false;
        slot.invokedAuditThisTurn = false;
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
        }
      }

      if (st.receipt) {
        const gate = teamGate(agent, st.receipt);
        if (gate.ok) {
          st.receipt = null;
          st.retries = 0;
          st.circuitBroken = false;
          return;
        }
        st.receipt = null; // 门禁不通过 → 当作无凭证拦回重做
      }

      // 优化 #5：软熔断已触发过一次且模型已按要求输出人工接管汇报 → 放行收工等待主人裁决。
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
            '然后在最终答复前调用 six_step_receipt 把每一环结果填全（steps 七项全 done、subtasks 逐项 passed=true 且 audit 写明具体核验依据、concluded=true）。' +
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
