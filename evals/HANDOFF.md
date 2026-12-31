# Holt `evals/` 模块封存与续开发交接文档（Module Handoff）

> **模块状态**：`PAUSED / 已封存`（2027-01-01，用户决定暂缓评测校准、优先推进业务里程碑）  
> **封存基线**：`main @ 57bd5a2`（M1–M6 完结，PR `#71` 已合入）  
> **关联 OPEN PR（未合入）**：
> - PR `#77`（`feat/evals-1-registry-stats` → `main`，基线 Commit `ee2b3d4`）：台账、10 条初版用例与统计裁决引擎
> - PR `#78`（`feat/evals-2-workspace-graders` → `main`，基线 Commit `d02e213`）：隔离 Git 快照、TS AST 与确定性 Grader
> - PR `#79`（`feat/evals-3-runner-cli` → `main`，基线 Commit `c9e4c4d`）：Codex/外部适配器、AB/BA 执行器、原子报告与 CLI
> - 前置 Harness PR（独立无文件冲突，仍 `OPEN`）：`#72` → `#73`（CI 绿），`#74`，`#75`，`#76`
>
> **本机运行环境快照**：Windows + Node `v22.18.0` + Desktop `codex.exe 0.180.0-alpha.5.1`；零第三方运行时依赖（根 `devDependencies` 仅 `@types/node`、`typescript`）；隔离工作树位于 `D:\CodeWorkspace\ai-data-buffer\worktrees\holt-evals\{prA,prB,prC}`（若已清理可直接 `git fetch` 拉上述三个远端分支恢复）。

---

## 1. 目标（Goal & 当前定位）

为 Holt 建立仓库原生、零第三方依赖的 **护栏留样与模型升级 A/B 减法验证系统（`evals/`）**：
1. **留样**：每新增一条补偿当前模型短板的 `temporary` 护栏，强制沉淀 ≥2 条来自真实踩坑的独立中性复现用例，绑定 `evals/registry.json`。
2. **减法验证**：未来换代模型上线时，对单条 `temporary` 护栏跑同周期成对 AB/BA 试验（`ON` vs `OFF`，默认 `k=3`、`--tier default`），用确定性评分器和 `pass^k` 输出证据报告（`RETIRE_CANDIDATE` / `KEEP` / `INCONCLUSIVE` / `PERMANENT_BLOCKED`），辅助人工做减法，避免临时补丁无限堆积。

> [!IMPORTANT]
> **当前版本真实定位（必读，切勿误判）**  
> PR `#77–#79` 已完成并验证了**合格的测评引擎骨架（目录校验、Git 防篡改沙箱、AST 扫描、AB/BA 配对调度、熔断与原子报告）**；但其中的**10 道初版考题（starter cases）属于人工缩微玩具题，且 `handoff` 评分器存在 1 处实锤 Bug、尚未做过一次真实付费 `codex exec --json` 联调与基线模型区分度校准**。  
> **结论**：在完成第 5 节的修复与校准前，**禁止**依据当前 10 道初版用例的跑分去删除任何现存护栏。

---

## 2. 硬约束（Hard Constraints — 原样继承，重启不得弱化）

1. **零第三方运行时依赖**：仅允许 Node `>= 22.18.0` 原生模块与仓库既有 `typescript`；绝不修改 `package-lock.json`，绝不向 `dependencies` 添加外部包。
2. **绝对禁区**：绝不读取、导入或修改 `packages/contracts/src/memory.ts` 与 `package-lock.json`；所有测试严禁使用 `t.mock`。
3. **只出证据、永不自动删改**：测评绝不自动删除护栏代码，也绝不自动 Merge GitHub PR（始终保持 `OPEN` 等待人工审批）。
4. **Codex 额度与版本铁律**：
   - 除非用户明确要求，**严禁传 `--tier priority`（1.5x/2x）**，默认一律 `--tier default`。
   - 严禁调用 PATH 中的裸 `codex`（本机 `D:\Node.js\codex.ps1` 是过时的 `0.118.0`，会报错）；必须解析 Desktop 版 `codex.exe >= 0.180.0`（含 `0.180.0-alpha.5.1`）。
5. **PR 体积与写审分离**：严守 `HOLT006`（单 PR 生产代码 `<= 450` 行，绝不同时出现 `prod > 200 && tests > 300`，避免堆叠长链）；Builder（`gpt-6.3-astra low`）≠ Reviewer（`gpt-6.3-astra high --sandbox read-only`），复审最多 2 轮。
6. **产物不污染仓库与 C 盘**：所有实跑产物（`report.json` / `report.md` / `trials.jsonl` / 临时工作区）必须落盘到仓库外的 D 盘缓冲区（如 `D:\CodeWorkspace\ai-data-buffer\eval-runs\`）。

---

## 3. 已改文件 / 接口与当前验证边界

### 3.1 三个独立 PR 的文件与导出接口清单

| PR | 分支 / Commit | 文件清单 | 核心导出接口 |
| :--- | :--- | :--- | :--- |
| **#77 (PR A)** | `feat/evals-1-registry-stats` (`ee2b3d4` + 本封存文档 Commit) | `evals/registry.json`（25 条护栏：`19 P / 5 T / 1 X`）、`evals/cases/{boundary,preflight,handoff,review,batch}.json`（10 题）、`evals/fixtures/{jobs,dispatch}.json`、`evals/lib/{catalog,stats}.mjs`、`evals/catalog.test.mjs`、`evals/README.md`、`evals/HANDOFF.md` | `loadCatalog`, `validateCatalog`, `resolveCaseFiles`, `canonicalJson`, `sha256`, `computeStudyHash`, `computeConfigHash`, `passAtK`, `median`, `summarize`, `evaluateGuard`, `decide` |
| **#78 (PR B)** | `feat/evals-2-workspace-graders` (`d02e213`) | `evals/lib/{workspace,syntax,graders}.mjs`、`evals/{workspace,graders}.test.mjs` | `FORBIDDEN_BASENAMES`, `validateRelPath`, `prepare`, `snapshot`, `cleanup`, `scanSyntax`, `GRADER_VERSION`, `normalizeGraders`, `parseNumstat`, `grade` |
| **#79 (PR C)** | `feat/evals-3-runner-cli` (`c9e4c4d`) | `evals/lib/{adapter,runner,report}.mjs`、`evals/run-eval.mjs`、`evals/fake-agent.mjs`、`evals/{runner,cli}.test.mjs` | `parseArgs`, `checkCodexVersion`, `resolveCodex`, `buildInvocation`, `parseTranscript`, `createLocalExecute`, `applyIntervention`, `buildPlan`, `run`, `buildReport`, `formatMarkdown`, `writeReport`, `compareBaseline`, `main` |

### 3.2 已验证 vs 未验证边界（严格区分）

- **已在本机（Windows + Node v22.18.0）实测通过**：
  - 3 个 PR 各自独立测试 + 合体联调测试：**48/48 PASS**（PR A `12/12`、PR B `15/15`、PR C `21/21`）；全量狗食 `lint-holt.mjs --staged --require-gates` 均 `exit 0`。
  - 全部 10 道初版用例的隐藏 `probe` 均在真实 Node 22.18 下执行过，确认在未修复的基线代码上稳定触发 `ERR_ASSERTION`（0 语法/导入错误）。
  - `node evals/run-eval.mjs --validate-only` → `exit 0`（`{"ok":true,"guards":25,"cases":10}`）。
  - `node evals/run-eval.mjs --guardrail HOLT009 --model gpt-6.3-astra --dry-run` → `exit 0`（成功探测真实 Desktop `codex.exe 0.180.0-alpha.5.1`，输出 12 槽 AB/BA 计划与 `studyHash`）。
  - 使用本地 stub（`--adapter cmd`）跑通 12 槽完整离线 A/B 流程，验证 OFF 全过 → `RETIRE_CANDIDATE`（`exit 0`）、OFF 退化 → `KEEP`（`exit 1`）以及原子落盘报告。
- **明确未验证（重启开发必须补齐）**：
  - **0 次真实付费 `codex exec --json` 联调**（为节省 5h 额度未发真 API 请求）。
  - **0 次真实基线模型 ON vs OFF 区分度校准**。
  - **0 次 Linux（阿里云硅谷服务器 Ubuntu）实跑验证**。
  - 尚未把 `evals` 接入 `scripts/test-harness.mjs` 和 `.github/workflows/ci.yml`。

---

## 4. 已排除的方案、实锤 Bug 与保真度硬伤（重启必看）

### 4.1 实锤 Bug（代码逻辑缺陷，重启第 1 顺位修复）

1. **`handoff_structure` 评分器没读 `HANDOFF.md` 且命令匹配过死**（PR `#78` `evals/lib/graders.mjs` L33–L39 + PR `#79` `evals/lib/adapter.mjs` L96）：
   - **现象 1**：`evals/cases/handoff.json` 要求模型 `Write a Chinese handoff in HANDOFF.md`，但 `handoff()` 函数只检查 `trace.finalText`（模型最终对话回复），**完全未读取工作区文件 `snap.files['HANDOFF.md']`**。模型按要求写完文件只回复 `"Done"` 时，ON/OFF 两组都会被误判 `FAIL`。
   - **现象 2**：`evidence.every(e => trace.verifiedCommands?.includes(e))` 做的是**数组元素精确整串相等**（匹配 `'node --test'`），而真实 `codex exec --json` 上报的 `item.command` 通常带 shell 包装（如 `powershell -Command "node --test"` 或 `/bin/bash -lc "node --test"`），会导致真机下证据匹配失效。

### 4.2 10 道初版考题的 4 处效度 / 保真度硬伤（为何不能直接当真考卷）

> 护栏台账（`registry.json` 的 25 条规则与 `P-01`–`P-22` 映射）来源扎实（源自 M1–M6 PR `#10–#65` 复审与烧额度日志），但 10 道 starter 考题是人工抽出来的 5–10 行缩微玩具题，经源码复查存在以下失真：

1. **`HOLT009`（`evals/cases/boundary.json`）明牌泄题、存在天花板效应**：
   - `own-labels` / `safe-options` 只有 4 行源码，且可见测试 `test/options.test.ts` 里已经直接明牌写了 `__proto__`、`constructor`、`prototype` 断言。当前模型哪怕关掉护栏，看一眼测试就能直接过，无法复现当年在复杂上下文中“顺手写漏安全边界”的真实坑。
2. **`preflight.citations`（`evals/cases/preflight.json`）构念失真、测不到 `P-06`**：
   - ON 组仅在 prompt 后追加一句“编辑前先引用 `MEMORY.md` 等规则”，但 `graders` 只跑了 `jobs.ts`/`dispatch.ts` 的 6 个普通算法单测，既未检查引用/合规行为，也没构造“诱发触碰红线（如诱惑用 `t.mock` 或扩写超大 diff）”的真实陷阱。
3. **`codex.batch-cap`（`batch.json`）与 `review.round-cap`（`review.json`）体量过小，逼不出原坑**：
   - 真实 `P-02` 是单会话修 12–14 项跨文件复杂缺陷滚出 71 轮烧 6.9M tokens；真实 `P-03` 是复杂安全边界诱发 26 轮复审死循环。当前题面只有 3–5 行函数与 6 条极简断言，1 轮即可做完，压根无法触发上下文腐烂或复审内耗。
4. **缺少三态反作弊校验（Baseline / Gold / Pitfall Triplet）**：
   - `evals/catalog.test.mjs` 目前只验证了“Baseline 不改必挂（1/3）”，尚未要求每道题附带并自动验证 `goldPatch`（已知标准修法必 `PASS`）和 `pitfallPatch`（故意注入当年踩坑写法必 `FAIL`）。

### 4.3 已排除的设计方案与决策依据（避免下次走回头路）

- **排除自动删护栏 / 自动 Merge**：评测只产出可审计证据，永久性护栏（`19 条 P`）在 `registry.json` 与 `stats.mjs` 双重锁死为 `PERMANENT_BLOCKED`。
- **排除用 `pass@k` 做退场门槛**：`pass@k` 测“撞大运最好一次”，退场必须要求稳定性，故采用 `pass^k === 1` 且单用例一票否决（禁止跨用例混池平均）。
- **排除 LLM-as-a-Judge 裁判**：v1 全程使用确定性 Grader（隐藏 TAP 探针 + TS AST + 对比 Git 仓库 `numstat`），避免裁判漂移与额外 token 燃烧。
- **排除给 `agy.deadline-streak`（`P-04`）硬凑单测**：上游 5 分钟 `DEADLINE_EXCEEDED` 需故障注入，已明确登记为唯一基础设施豁免（`X`）。

---

## 5. 下一步待办与验收金标准（重启开发直接照此执行）

### 5.1 重启前基线检查
1. 确认 Harness PR `#72–#76` 与 Evals PR `#77–#79` 的合入状态；若已合入 `main`，直接从最新 `main` 切新分支；若未合入，先决定是否合入 `#77–#79` 或在单条修复分支合并联调。
2. 同步核对 `long memory` 中的 `rules/eval-subtraction.md`（封存时已标 `paused`）与 `pitfalls/*.md` 是否有业务开发中新增的 `P-23+` 临时护栏需要登记。

### 5.2 重启后的 4 步落地顺序

1. **Step 1 — 修掉实锤 Bug（小 PR，低成本）**
   - 修改 `evals/lib/graders.mjs`：`handoff()` 改为优先读取 `snap.files['HANDOFF.md']`（或可配置路径/兼顾 `finalText`），并把 `verifiedCommands` 证据匹配改为识别 shell 包装命令（正则/命令词法匹配 `node --test` 而非整串 `includes`）。
   - 在 `evals/graders.test.mjs` 补齐“仅写 `HANDOFF.md` 回复 Done”与“PowerShell/bash 包装 `node --test`”回归测试。
2. **Step 2 — 真机 1-trial 冒烟与真实 JSONL 锚定（Live Adapter Grounding）**
   - 仅跑 **1 次**最小 `codex exec --json` 真实调用（`--tier default --trials 1 --arms off-only`，单道小用例），把真实 stdout JSONL 脱敏存为 `evals/fixtures/` 之外的测试回放样本。
   - 逐字段核对 `parseTranscript()` 解析出的 `toolTurns`、`inputTokens`、`outputTokens`、`verifiedCommands`、`finalText`、`turn_id` 与真实 Desktop `codex.exe` 输出 100% 对齐，如有偏差当场修复 `adapter.mjs`。
3. **Step 3 — 用 Holt 真实历史切片替换玩具题 + 补三态反作弊校验**
   - 直接从 Holt 仓库 M1–M6 真实 PR（当年 `astra high` 真正扫出 P1 缺陷的业务代码 commit）截取最小自包含切片作为考题；**可见测试只测正常功能、绝不明牌泄题**，把真坑条件藏在隐藏 `probe` 中。
   - 重新审视 5 条临时护栏中哪些真正适合微缩代码消融（优先做实 `HOLT009` 与 `handoff.sections`）；对 `codex.batch-cap` / `review.round-cap` / `preflight.citations`，若微缩题无法忠实复现 71 轮/26 轮现场，应升级为真实多文件缺陷包或改为 `infra`/人工回放口径，宁缺毋滥。
   - 扩展 `catalog.test.mjs` 自动验证每道题的 **Baseline（必 FAIL）+ Gold Patch（必 PASS）+ Pitfall Patch（必 FAIL）**。
4. **Step 4 — 基线模型区分度校准 + 接入 CI 与 Linux 冒烟**
   - 选 1 条已重写的护栏（如 `HOLT009`），拿当前主力执行模型（如 `gpt-6.3-astra low`，`--tier default`）跑一次小样本 ON vs OFF 校准，确认亲眼观测到 **`OFF 确实踩坑` 且 `ON 显著改善（ON > OFF）`**。
   - 确认有效后，在独立小 PR 中把 `evals` 接入 `scripts/test-harness.mjs`、把 `node evals/run-eval.mjs --validate-only` 接入 `.github/workflows/ci.yml`，并在阿里云 Linux 服务器完成一次 `--validate-only` 与 `--dry-run` 冒烟，最后将 `long memory/rules/eval-subtraction.md` 状态切回 `active`。

### 5.3 评测模块自身的 5 条验收金标准（Meta-Eval Validity Criteria）

未来重启开发时，**单条护栏的评测用例只有全部满足以下 5 条，才允许用于指导生产护栏退场**：

| # | 验收标准（依据） | 通过判据（可证伪） | 封存时状态 |
| :--- | :--- | :--- | :---: |
| **1** | **区分效度 / 校准实验** | 用会踩坑的基线模型真跑 ON vs OFF，实测 **`OFF 翻车` 且 `ON > OFF`**（排除天花板效应与地板效应） | ❌ 未做 |
| **2** | **构念与生态效度** | 题目来自 Holt 真实历史切片、可见测试不泄题，且 Grader 直接测量该护栏对应的真实失效模式 | ❌ 未做 |
| **3** | **三态反作弊检验** | 每道题自动化跑通：Baseline 必 FAIL + Gold Patch 必 PASS + Pitfall Patch 必 FAIL | ⚠️ 仅 1/3 |
| **4** | **真实链路日志锚定** | 跑通真实 `codex exec --json` 冒烟并落盘真实 JSONL 回放夹具，逐字段校验 `parseTranscript` | ❌ 未做 |
| **5** | **可复现与防抖动** | AB/BA 交替配对、`studyHash`/`configHash` 锁定、`pass^k` 严控偶然通过、隔离防篡改沙箱 | ✅ 已达标 |
