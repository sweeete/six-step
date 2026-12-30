# six-step · 六步思考 agent 预设（DSH 插件 / 可安装 bundle）

![six-step 六步思考总览](./assets/01-hero-overview.png)

把「六步思考」做成 **DeepSeek Harness (DSH)** 的一个可安装预设（preset / bundle）。当前版本：**v1.5.0**。

> 本仓库是分发副本。DSH 打开会话时会把这里的 `cordis.patch.yml`（persona + 团队编排 + Host 设置路由）、`guard.js`（执行完整性、全策略安全守卫、角色模型路由与扩展指令注入）、`policy-engine.js`（工作区安全单调合并与 ReDoS/路径引擎）、`diagnostics-store.js`（50 条脱敏诊断环形日志）以及 `client.js`（设置侧边栏 5 分页签操作面板）注入运行，使会话按六步思考走完每一步、支持按角色类自定义模型与全套安全/审计策略，并提交具实证依据的执行凭证。

---

## 六步是什么

每一步的思考结果都必须输出给主人，审计不通过就带结果回第 1 步循环，直到任务圆满完成（连续满 `maxRetries` 轮（默认 3 轮）触发软熔断交由主人拍板）：

| 步 | 名称 | 必须回答 / 产出 |
|:-:|:--|:--|
| 1 | **是什么** | 把输入逐字拆解（每个词、每句话），字面事实 + 潜台词 |
| 2 | **为什么** | 主人的动机、真实意图、判据 |
| 3 | **怎么做** | 执行方案 + 完成标准（含删除双闸与防误删设计） |
| 4 | **任务划分** | 把方案拆成简单子任务（输入 / 输出与验收 / 依赖） |
| 5 | **执行** | 逐子任务动手并给出客观执行结果 |
| 6 | **审计** | 逐子任务按 8 条内置清单（第 8 条支持 `n/a`）+ 可选扩展审计清单（第 9+ 条）审计；不达标 → 带结果回第 1 步循环 |

![六步思考完整数据流与执行闭环](./assets/02-workflow-dataflow.png)

## v1.5.0 核心能力：5 分页签可视化控制台 + 13 项策略扩展

在 DSH 左侧 **「设置 → 六步思考」**（及插件管理页的 bundle 配置入口）提供零构建 **5 分页签操作栏**（切换分页签不丢失未保存草稿，底部统一保存/放弃条，纯 `--dsw-alias-*` 变量自适应深浅主题）：

### 5 分页签概览

1. **模型与角色**
   - **7 类角色独立模型与推理强度**：`team-3`（`six-plan`）、`team-6`（`six-what`/`six-why`/`six-how`/`six-divide`）、通用（`six-execute`/`six-audit`）；默认全员严格跟随 Lead 主会话模型（防 DSH 全局子智能体 `defaultModel` 劫持）。
   - **单条 / 一键批量零 Token 模型可用性探测**：通过 Host 侧 `resolveCallConfig` / `isModelInCatalog` / `resolveModelInfo`（带 8 秒 `AbortController` 超时保护）零 Token 消耗验证模型配置与推理强度，实时显示绿/黄/红状态徽标与延迟。
   - **每角色专属补充指令（`roleExtraPrompts`）**：为 7 类角色分别配置最多 2000 字的多行补充指令；派发对应子智能体时幂等注入（即使该角色跟随主会话 Lead 模型也会注入）。
   - **回退策略开关（`fallbackToLead`）**：仅对模型路由错误自动回退 Lead 并附提示；绝不吞掉 `AbortError` / `DEPTH_EXCEEDED` / `UNAUTHORIZED` / `DUPLICATE_AGENT_NAME` 等系统控制错误。

2. **流程与审计**
   - **默认团队模式（`defaultTeamMode`）**：`team-3`（默认推荐）/ `team-6` / `auto`。
   - **复杂度升级阈值（`complexityThreshold`）**：整数 `1–3`（默认 `2`，1 最严格、3 最宽松）。
   - **动态软熔断轮次（`maxRetries`）**：整数 `1–5`（默认 `3`，优先级：工作区 `.six-step.json` > 全局显式配置 > `config.maxRetries` > `SIX_STEP_MAX_RETRIES` > `3`）。
   - **独立审计门禁模式（`auditGateMode`）**：`strict`（严格硬拦截，默认）或 `warn`（记录诊断日志与 `logger.warn` 并在凭证回执附醒目告警后放行）。
   - **审计实证最低字数（`minAuditLength`）**：整数 `4–30`（默认 `8`），动态约束 `subtasks[].audit` 与扩展审计实证字数。
   - **自定义扩展审计清单（`customAuditItems`，第 9+ 条）**：最多 20 条，支持独立启停与 `allowNA` 开关；已启用条目自动注入 `six-audit` 提示词并由 `six_step_receipt.customAudit` 逐条校验实证（0 条启用时零额外要求，100% 向后兼容）。

3. **安全守卫**
   - **删除守卫三态开关（`deleteGuardMode`）**：`ask`（删除/移动命令强制弹窗确认，默认）、`deny`（所有删除/移动命令直接硬拦截）、`off`（关闭通用删除弹窗；PS 陷阱/黑名单正则/保护路径始终硬拦截）。
   - **内置 18 安全关键词开关与自定义追加词（`ignoredSafetyKeywords` / `extraSafetyKeywords`）**：点击芯片切换内置词启用/忽略并按需追加项目安全词；纯 ASCII 词按边界匹配（防 `monkey` 误中 `key`），中文不区分大小写子串匹配；本轮用户输入命中后在 `six_step_receipt` 强制核验复杂度升级。
   - **高危禁删/禁改保护路径（`protectedPaths`）**：支持 `.git` / `.env` / 锁文件快捷添加及自定义绝对/相对路径；Windows 大小写不敏感与 `/`、`\` 归一化；按路径段边界匹配（防 `.env` 误伤 `.env.example`、`C:\prod` 误伤 `C:\prod-backup`）；覆盖 Shell 删改覆写重定向（含递归删祖先目录与通配符波及）及文件写改删工具（`write`/`edit`/`multi_edit`/`apply_patch`/`delete_file`/`move_file` 等，绝不误拦只读工具），**一律直接 `deny` 且不受 `deleteGuardMode` 降级**。
   - **自定义高危命令黑名单正则（`customDenyPatterns`）**：最多 50 条，flags 仅限 `i`/`m`/`u`；前后端双重校验，后端内置静态 ReDoS 防护（拦截 `(a+)+`、`(.*)*`、重叠交替分支重复、反向引用等）与编译缓存，非法正则直接返回 `400` 拒收。
   - **项目级 `.six-step.json` 覆写开关（`allowWorkspaceOverride`）与只读合并预览**：输入任意工作区绝对路径即可在线预览 `.six-step.json` 与全局配置合并后的生效结果及被安全单调性拦截的越权项。

4. **路由诊断**
   - **最近 50 条脱敏诊断环形日志（`six-step-diagnostics.json`）**：记录 `route`（模型路由/跟随/回退/显式覆盖/复用同步）、`guard`（`deny`/`ask` 拦截）、`audit`（凭证通过/拒绝/告警）事件，支持按类型筛选、刷新与清空；严格白名单清洗且自动脱敏疑似密钥，**绝不落盘 prompt 正文、密钥或凭证**。

5. **情景与导入导出**
   - **3 套只读内置模板**：`builtin:balanced`（「标准平衡·默认」）、`builtin:strict-prod`（「高安生产守护」）、`builtin:fast-dev`（「轻量极速开发」），一键套用并支持勾选「套用时保留当前角色模型」。
   - **最多 20 套自定义情景**：支持新建另存、切换套用、覆盖保存与删除（拒绝删除内置模板）。
   - **JSON 导入导出**：支持导出下载 `.json` / 复制剪贴板，导入支持本地 `.json` 文件选择或文本粘贴，可选 `replace`（完整替换）或 `policy-only`（仅导入策略、保留当前角色模型与情景）。

---

## 项目级 `.six-step.json` 示例与安全单调规则

在项目工作区根目录放置 `.six-step.json`（普通文件，上限 64 KiB，解析失败自动降级全局配置；工作区目录优先从 `workingDirectory` / `session.header.cwd` / 子智能体根会话解析，绝不回退 `process.cwd()`）：

```json
{
  "defaultTeamMode": "team-6",
  "maxRetries": 4,
  "complexityThreshold": 1,
  "deleteGuardMode": "deny",
  "protectedPaths": [".git", ".env", "prisma/migrations"],
  "extraSafetyKeywords": ["deploy", "production", "drop"],
  "customAuditItems": [
    {
      "id": "migration-rollback",
      "title": "数据库迁移回滚脚本核验",
      "description": "确认所有 schema 变更均附带可验证回滚路径。",
      "enabled": true,
      "allowNA": true
    }
  ],
  "roleExtraPrompts": {
    "execute": "每次改动完成后必须运行 npm test 并贴出真实退出码。",
    "audit": "重点核对安全边界与类型兼容性。"
  }
}
```

**安全单调边界（项目级配置只可收紧/追加，绝不可弱化全局安全底线）**：

| 字段 | 合并策略 | 越权降级处理 |
|:--|:--|:--|
| `deleteGuardMode` | `max(global, ws)`（`off < ask < deny`） | 试图降级 → 拦截并记入 `blockedOverrides` |
| `auditGateMode` | `max(global, ws)`（`warn < strict`） | 试图降级 → 拦截并记入 `blockedOverrides` |
| `minAuditLength` | `Math.max(global, ws)` | 试图调低 → 拦截并记入 `blockedOverrides` |
| `complexityThreshold` | `Math.min(global, ws)`（1 最严、3 最松） | 试图放宽 → 拦截并记入 `blockedOverrides` |
| `protectedPaths` | 并集 `global ∪ ws` | 试图清空全局保护路径 → 拦截 |
| `customDenyPatterns` | 按 `id` 并集 | 试图禁用/篡改全局规则或非法/ReDoS 正则 → 拦截 |
| `extraSafetyKeywords` | 并集 `global ∪ ws` | 自动去重追加 |
| `ignoredSafetyKeywords` | **仅全局生效** | 工作区禁止忽略任何安全关键词 → 一律拦截 |
| `customAuditItems` | 按 `id` 并集 | 禁止关闭全局已启用项或把 `allowNA:false` 改为 `true` |
| `roleExtraPrompts` | 拼接追加 | 在全局补充后追加 `【项目级补充（.six-step.json）】` |
| `defaultTeamMode` / `maxRetries` / `fallbackToLead` / `roleModels` | 允许按项目偏好覆盖 | 合法值生效 |
| `allowWorkspaceOverride` / `profiles` / `activeProfileId` | 禁止工作区修改 | 一律拦截并记入 `blockedOverrides` |

---

## v1.4.0 核心强化（7 项实战优化）

1. **🟢 轻量折叠不刷屏**：轻量路径照走六步，可将复杂度判定与 1–6 步思考过程包进 `<details>` 折叠块，正文直接给出清晰答复。
2. **双档团队模式（`team-3` / `team-6`）**：默认 `team-3` 三权分立（`six-plan` → `six-execute` → `six-audit`），超大型工程可切 `team-6` 满编团队。
3. **独立审计真核验（`guard.js`）**：复杂任务（`verdict="复杂"` 且非 `meta-exception`）必须真正派生/复用独立审计员 `six-audit`；且 `subtasks[].audit` 须满足最低字数（默认 ≥8 字）写明具体核验依据，禁止空泛词。
4. **删除双闸 & PowerShell 陷阱代码硬拦截（`tools/pre-execute`）**：代码级拦截优先级 `PS 致命陷阱(deny) > 自定义黑名单正则(deny) > 受保护路径(Shell+FS写改删均 deny) > deleteGuardMode(ask/deny/off)`。
5. **动态软熔断 + 人工接管阀**：`agent/turn-stopping` 连续拦截满 `maxRetries` 轮（默认 3 轮，可在面板 1–5 轮调整）触发软熔断交主人拍板。
6. **子智能体按角色模型路由**：默认全员跟随 Lead 主会话模型，并可在「设置 → 六步思考」按 7 类角色可视化指定模型、推理强度与补充指令。
7. **审计第 8 条支持 `"n/a"`**：纯咨询/无需持久化落盘的任务，在 `audit[7]` 可诚实填写 `"n/a"`（前 7 条仍须全为 `true`）。

### 智能体团队分工与压缩接力

![复杂任务智能体团队分工与压缩接力](./assets/03-agent-team-roles.png)

---

## 更新说明（Changelog）

### v1.5.0 · 2026-12-29

- **5 分页签控制台与 13 项全策略扩展**：新增模型可用性零 Token 探测、7 类角色补充指令、团队/复杂度/熔断动态参数、审计严格度（`strict`/`warn`）与实证字数门槛、自定义扩展审计清单（第 9+ 条）、删除守卫三态、安全关键词动态增减、高危保护路径（Shell + FS 写改删统一防护）、ReDoS 防护自定义黑名单正则、项目级 `.six-step.json` 安全单调合并与只读预览、最近 50 条脱敏路由/守卫诊断日志、3 套内置情景模板 + 20 套自定义情景 + JSON 导入导出。
- **架构与安全加固**：零外部 npm 依赖、零构建纯 JS；包根入口（`main` / `exports["."]`）指向 `settings-host.js`，顶层 `six-step-settings-host` 直接挂载裸包名满足 DSH `exactPackageSpecifier`（带 `all.slice(0, idx)` 偏序防重表达式），`preset-six-step` 内 `six-step-guard` 通过 `<pkg>/guard` 挂载 `guard.js`；Host API `auth: 'required'`、同源 CSRF、`256 KiB` 请求上限与 `duplicate exact route` 容错；普通非六步会话零干扰。

### v1.4.1 · 2026-12-28

- 移除 `delegation` 分组及已废弃的 `@deepseek-ai/dsh-workflow-ptc` / `@deepseek-ai/dsh-tool-workflow` 引用，全面兼容 DSH 0.4.0-rc.1 预设结构。

### v1.4.0 · 2026-12-17

- 轻量折叠输出、team-3/team-6 双档团队、独立审计员 `six-audit` 真核验、删除/PS 陷阱代码硬拦截、3 轮软熔断与审计第 8 条 `n/a`。

---

## 执行完整性与安全守卫（`guard.js`）

![guard.js 四重运行时安全与完整性守卫](./assets/04-guard-architecture.png)

`guard.js` 注册 `six_step_receipt` 工具 + 5 个 Cordis 钩子 + 1 个动态上下文提供者（零外部 npm 依赖）：

- `tools/pre-execute`：按优先级执行 PS 致命陷阱（`deny`）> 自定义黑名单正则（`deny`）> 高危保护路径（Shell 删改覆写重定向 + FS 写改删工具均 `deny`）> `deleteGuardMode`（`ask`/`deny`/`off`），并记录诊断。
- `tools/execute`：按 7 类角色实时读取生效配置落地模型路由与 `roleExtraPrompts` / `customAuditItems` 注入；放行显式临时模型请求；未配置角色防全局 `defaultModel` 劫持、严格跟随 Lead；同模型未配 `reasoningEffort` 显式传 `undefined`；`send_message` 复用同步模型并写诊断。
- `tools/result`：追踪本轮真实派生/复用的子智能体及独立审计员 `six-audit`。
- `agent/pre-step`：每真实用户消息重置轮次状态并扫描本轮命中的生效安全关键词。
- `agent/turn-stopping`：最终答复前核验凭证与独立审计门禁（尊重 `strict`/`warn`），按动态 `maxRetries` 触发软熔断；子智能体由 `isTeammate()` 自动豁免放行。
- `systemPrompt.context`（`six-step:role-models`, `order: 121`）：经 `ctx.inject(['systemPrompt'])` 异步防竞态注册，仅对顶层 Lead 注入单条完整运行时模型与策略摘要。

---

## 安装（三种）

### A. 从 npm registry 装（推荐分发方式）

```bash
install_bundle dsh-six-step
```

装好后进入 DSH 设置，把 **preset** 选为 `six-step`，并在左侧 **设置 → 六步思考** 按需配置各角色模型与策略（默认全部跟随主会话 Lead）；之后新会话即走六步思考。

### B. 从本 GitHub 仓库直接装

```bash
install_bundle git+https://github.com/sweeete/six-step.git
```

### C. 本地路径

```bash
install_bundle /absolute/path/to/six-step
```

---

## 文件清单

| 文件 | 作用 |
|:--|:--|
| `cordis.patch.yml` | 顶层裸包名挂 `six-step-settings-host`（带偏序防重）+ `preset-six-step`（persona + `<pkg>/guard`） |
| `guard.js` | 执行完整性、全策略安全拦截、角色模型路由与提示词注入守卫（`./guard`，零外部依赖） |
| `settings-store.js` | 7 类角色识别、全量白名单配置归一化、3 套内置模板、自定义情景、导入导出与原子持久化 |
| `policy-engine.js` | 工作区 `.six-step.json` 安全单调合并、安全关键词匹配、ReDoS 安全正则引擎、保护路径与 FS/Shell 裁决、提示词注入与摘要 |
| `diagnostics-store.js` | 最近 50 条脱敏路由/守卫诊断环形日志存储（原子写盘、严禁落盘 prompt/密钥） |
| `settings-host.js` | 包根默认入口（`.` / `./host`）：Host 单例 `/six-step-settings-api`（GET + 10 种 POST op、零 Token 模型探测、工作区只读预览） |
| `client.js` | 零构建客户端插件（`./client`）：设置侧边栏「六步思考」5 分页签操作面板与插件详情配置页 |
| `test/six-step-settings.test.mjs` | 核心存储、Host API、Guard 路由回归与 Client 5 分页签自动化测试 |
| `test/six-step-policy.test.mjs` | 13 项策略与安全边界（保护路径、ReDoS、工作区单调性、扩展审计、诊断日志等）全量测试 |
| `package.json` | bundle 元数据（`version: "1.5.0"`、`main`/`exports`、`files`、`dsh.manifestVersion`、`dsh.bundle.patch`、`dsh.client`） |
| `README.md` | 本说明 |
| `assets/` | README 可视化架构配图（总览、数据流、团队分工、守卫架构） |
| `LICENSE` | MIT |

---

## License

MIT © sweeete
