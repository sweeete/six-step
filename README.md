# six-step · 六步思考 agent 预设（DSH 插件 / 可安装 bundle）

![six-step 六步思考总览](./assets/01-hero-overview.png)

把「六步思考」做成 **DeepSeek Harness (DSH)** 的一个可安装预设（preset / bundle）。当前版本：**v1.4.1**。

> 本仓库是分发副本。DSH 打开会话时会把这里的 `cordis.patch.yml`（persona + 团队编排）和 `guard.js`（执行完整性与安全守卫）注入 agent，使其按六步思考走完每一步、并提交具实证依据的执行凭证。

---

## 六步是什么

每一步的思考结果都必须输出给主人，审计不通过就带结果回第 1 步循环，直到任务圆满完成（连续满 3 轮触发软熔断交由主人拍板）：

| 步 | 名称 | 必须回答 / 产出 |
|:-:|:--|:--|
| 1 | **是什么** | 把输入逐字拆解（每个词、每句话），字面事实 + 潜台词 |
| 2 | **为什么** | 主人的动机、真实意图、判据 |
| 3 | **怎么做** | 执行方案 + 完成标准（含删除双闸与防误删设计） |
| 4 | **任务划分** | 把方案拆成简单子任务（输入 / 输出与验收 / 依赖） |
| 5 | **执行** | 逐子任务动手并给出客观执行结果 |
| 6 | **审计** | 逐子任务按 8 条清单审计（第 8 条支持 `n/a`）；不达标 → 带结果回第 1 步循环 |

![六步思考完整数据流与执行闭环](./assets/02-workflow-dataflow.png)

## v1.4.0 核心强化（7 项实战优化）

1. **🟢 轻量折叠不刷屏**：轻量路径照走六步，可将复杂度判定与 1–6 步思考过程包进 `<details>` 折叠块，正文直接给出清晰答复。
2. **双档团队模式（`team-3` / `team-6`）**：
   - **默认推荐 `team-3`（3 阶段精简团队 · 三权分立）**：`six-plan`（连贯完成 1–4 步）→ `six-execute`（执行）→ `six-audit`（独立审计），砍半冷启动开销与压缩失真。
   - **满编 `team-6`（6 角色满编）**：`six-what` → `six-why` → `six-how` → `six-divide` → `six-execute` → `six-audit`，适合超大型跨模块架构任务。
3. **独立审计真核验（`guard.js`）**：复杂任务（`verdict="复杂"` 且非 `meta-exception`）必须真正派生/复用过独立审计员 `six-audit`；且 `subtasks[].audit` 须 ≥8 字写明具体核验依据，禁止只填 `"ok"`/`"通过"` 等空泛词。
4. **删除双闸 & PowerShell 陷阱代码硬拦截（`tools/pre-execute`）**：对 `pwsh`/`bash` 工具调用在代码层直接检查——未加 `.Count -gt 1` 保护的 `$a[1..($a.Count-1)]`、`$pid =`、`; elseif` 直接 **`deny`**；检测到 `Remove-Item`/`Move-Item`/`rm`/`del`/`git rm`/`fs.rm` 等删除/移动命令强制弹出 **`ask`** 确认。
5. **3 轮软熔断 + 人工接管阀**：`agent/turn-stopping` 连续拦截满 **3 轮**（可通过 `config.maxRetries` 或环境变量 `SIX_STEP_MAX_RETRIES` 调整）自动触发软熔断，引导 Agent 汇报卡点与 2–3 个选项由主人拍板后干净收工。
6. **子智能体模型分层路由**：借助预设内 `tool-subagent` 的 `modelSelection` 与 `list_subagent_models`，`six-what` / `six-divide` / 常规 `six-why` 优先选轻量/快速模型降本提速，`six-plan` / `six-how` / `six-execute` / `six-audit` 继承主模型保精度。
7. **审计第 8 条支持 `"n/a"`**：纯咨询/无需持久化落盘的任务，在 `audit[7]` 可诚实填写 `"n/a"`（前 7 条仍须全为 `true`）。

### 智能体团队分工与压缩接力

![复杂任务智能体团队分工与压缩接力](./assets/03-agent-team-roles.png)

---

## 更新说明（Changelog）

### v1.4.1 · 2026-12-28

**修复（兼容 DSH 0.4.0-rc.1 预设结构）**

- 移除 `delegation` 分组（`cordis:group` + `isolate: workflowEngine: true`）及其中已不存在的 `@deepseek-ai/dsh-workflow-ptc` / `@deepseek-ai/dsh-tool-workflow` 包引用——旧配置在 DSH 0.4.0-rc.1 下因找不到这两个包而无法挂载预设。
- subagent 相关三项改为顶层配置，与官方 `standard.patch.yml` 一致：
  - `tool-subagent-control`（`interrupt: false`，不注册 `interrupt_agent` 工具）
  - `tool-subagent`（`provider: spawn`，`modelSelection` / `modelDiscovery` 保持开启）
  - `tool-subagent-fork`（`provider: fork`）
- 除上述插件配置外无其他行为变更；`guard.js` 与六步规则文本未改动。

### v1.4.0 · 2026-12-17

- 轻量折叠输出、team-3/team-6 双档团队与模型分层、独立审计员 `six-audit` 真核验、删除 / PowerShell 陷阱代码硬拦截、3 轮软熔断与人工接管、审计第 8 条支持 `n/a`。

---

## 执行完整性与安全守卫（`guard.js`）

![guard.js 四重运行时安全与完整性守卫](./assets/04-guard-architecture.png)

`guard.js` 注册 `six_step_receipt` 工具 + 4 个 Cordis 钩子（零外部依赖，仅 `node:crypto`）：

- `tools/pre-execute`：拦截 PowerShell 致命陷阱（`deny`）与删除/移动命令（`ask`）。
- `tools/result`：追踪本轮真实派生/复用的子智能体及独立审计员 `six-audit`。
- `agent/pre-step`：每真实用户消息重置本轮凭证、拦截计数与熔断标志。
- `agent/turn-stopping`：最终答复前必须提交完整凭证且通过真审计门禁；缺凭证拦回重做，连续满 3 轮触发软熔断；子智能体由 `isTeammate()` 自动豁免放行。

凭证字段：`complexity / path / steps(七项全 done) / subtasks(全 passed=true 且 audit 具实证依据) / audit(前7条全 true，第8条 true 或 "n/a") / concluded=true / team(可选 team-3/team-6/meta-exception)`。

---

## 安装（三种）

### A. 从 npm registry 装（推荐分发方式）

```bash
# 在 DSH 里执行（或对应 CLI）：
install_bundle dsh-six-step
```

装好后进入 DSH 设置，把 **preset** 选为 `six-step`（本预设 id）；之后新会话即走六步思考。

### B. 从本 GitHub 仓库直接装

```bash
install_bundle git+https://github.com/sweeete/six-step.git
```

### C. 本地路径

```bash
install_bundle /absolute/path/to/six-step
```

> 安装硬门槛：`guard.js` + `cordis.patch.yml` 随包、且 `package.json` 的 `name` 必须与 `cordis.patch.yml` 里 `six-step-guard` 那一行的 `name` **逐字一致**（否则 guard 不加载）。本仓库两者均为 `dsh-six-step`，已对齐。
>
> 注意：本仓库 `version` 为 `1.4.1`，与 DSH 运行时（`@deepseek-ai/dsh-app-boot` `0.2.2-rc.5`）不要求强制对齐即可普通安装；若要进官方 catalog 则需对齐并改用 `@deepseek-ai/dsh-*` 命名空间（需上游 PR）。

---

## 文件清单

| 文件 | 作用 |
|:--|:--|
| `cordis.patch.yml` | persona（六步铁律 + 双档团队编排 + 模型分层）+ preset 定义 |
| `guard.js` | 执行完整性与安全守卫（零外部依赖，仅 `node:crypto`） |
| `package.json` | bundle 元数据（`dsh.bundle.patch` → cordis.patch.yml） |
| `README.md` | 本说明 |
| `assets/` | README 可视化架构配图（总览、数据流、团队分工、守卫架构） |
| `LICENSE` | MIT |

---

## License

MIT © sweeete
