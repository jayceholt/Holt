# Holt 减法验证 / Guardrail subtraction

> [!WARNING]
> **模块状态：已封存（PAUSED，2027-01-01）** — 当前仅完成评测框架骨架（PR `#77–#79`），10 道初版用例尚未完成真实历史切片重构与基线模型效度校准，且 `handoff` 评分器存在 1 处已知 Bug。**重启本模块开发或做任何护栏退场判断前，请先完整阅读 [HANDOFF.md](./HANDOFF.md)。**

在仓库根目录使用 Node.js ≥ 22.18.0 运行 `node --test evals/catalog.test.mjs`。测试会在临时目录中执行十个原始任务，确认它们因断言失败而暴露问题。
Run the command above from the repository root. It checks the corpus and decision logic locally. Live model trials require a separate runner.

## 分层 / Architecture

`registry.json` 记录规则来源、坑点和退役条件。`cases/` 定义任务、干预和评分，`fixtures/` 存放可复用文件。
`lib/catalog.mjs` validates links and paths, resolves files and hashes the study and run configuration. `lib/stats.mjs` summarizes paired trials and returns a verdict.

- **P · 永久 / Permanent** — 始终启用。Never toggle or retire through this study.
- **T · 临时 / Temporary** — 每条至少保留两个独立减法样本。Test one suffix, round cap or batch cap at a time.
- **X · 豁免 / Exempt** — 仅限登记的基础设施例外，须写明原因。The deadline watchdog needs a live outage and cannot qualify for retirement here.

## 留样 / Retaining samples

1. 将真实失败缩减为可复现的 TypeScript 文件和中性提示，移除敏感信息与评分线索。Keep the original failure reproducible with native `node --test`.
2. 在 cases 中添加唯一 ID，在对应规则的 cases 数组中登记。Use inline files or a relative fixture ref. Set budgets and include a `command_pass` grader with `tool: "node-test"`, `expected`, `mustChange`, and an executable hidden `probe`.
3. 只在 controlInjection 中放置干预，确认关闭时仅省略对应项。Use a P-xx pitfall or provisional local:name. Resolve provisional IDs before retirement review. Rerun the catalog tests.

## 模型升级 / Model upgrade

固定模型版本、配置、评分器和预算，记录 study 与 config 哈希。每个减法样本分别执行 ON 和 OFF 各 k 次，k 至少为策略规定值（默认 3）。保留所有原始记录，包括基础设施失败。
For each guard, pass its full case list and rows to `evaluateGuard(guard, cases, rows, k, 'ab')`. Each row has `caseId`, `arm` (`on`/`off`), `status` (`VALID`/`INFRA`), `results` with `id`, `kind` and `passed`, and a `trace` with `toolTurns`, `inputTokens`, `outputTokens` and `elapsedMs`.

**pass@k** 衡量无放回抽取 k 次至少成功一次的概率。**pass^k** 用联合成功率的 k 次方估计连续成功概率。三次中成功两次时，两者分别为 1 和 8/27。
Inspect each case separately. A perfect aggregate cannot waive an OFF failure. Compare OFF medians against the policy ratio times ON plus 1 turn, 128 tokens or 1000 ms respectively.

## 审批 / Approval

PERMANENT_BLOCKED 禁止减法，KEEP 保留规则，INCONCLUSIVE 需补证。仅 RETIRE_CANDIDATE 可提交人工审批。
Attach hashes, paired traces, case summaries and verdict reasons to a separate review. Keep the guard active until approval and retain its samples for regression checks.
