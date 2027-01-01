\ufeff# Holt 仓库地图

## 常用命令

使用 Node.js ≥ 22.18.0，在仓库根目录运行。

| 任务 | 命令 |
|---|---|
| 构建 | `npm run build` |
| 类型检查 | `npm run typecheck` |
| 构建并运行包测试 | `npm test` |
| 全仓扫描 | `npm run lint:holt` |
| 分支差异 | `npm run lint:diff -- origin/main` |
| 暂存区扫描 | `node scripts/lint-holt.mjs --staged` |
| 工具测试 | `npm run test:harness` |

## 包与依赖方向

表中省略 `@holt/` 前缀。生产依赖只指向下层，按各包清单列出。
测试可使用本包声明的开发依赖。生产代码禁止通过测试文件中转。

| 层 | 包 | 生产依赖 |
|---|---|---|
| 3 | control-plane | approval-gate、contracts、ingress-adapter、router、mailbox-relay、state-store |
| 3 | feishu-bot | contracts、ingress-adapter、state-store |
| 2 | router | contracts、ingress-adapter |
| 2 | state-store | contracts、bootstrap |
| 1 | approval-gate | contracts |
| 1 | bootstrap | contracts |
| 1 | engine-gateway | contracts |
| 1 | ingress-adapter | contracts |
| 1 | mailbox-relay | contracts |
| 1 | task-coordinator | contracts |
| 1 | web | contracts |
| 1 | web-mvp | contracts |
| 0 | contracts | 无 |

生产代码仅 bootstrap 和 state-store 可使用 `node:sqlite`。
唯一例外为 `packages/task-coordinator/src/node/owner-schema.ts`，禁止转导出。

## 五条红线

1. 禁改 `packages/contracts/src/memory.ts` 和 `package-lock.json`。
2. 零第三方运行时依赖。
3. 禁用 `t.mock`。
4. 每个 PR 生产代码 ≤ 450 行。
5. AI 永不自动合并 PR。

## 索引

- `docs/README.md` 为文档入口。
- `scripts/` 包含扫描入口 `lint-holt.mjs`、规则目录 `lint/` 和测试入口 `test-harness.mjs`。
- `$HOLT_MEMORY_ROOT/MEMORY.md` 为仓库外记忆索引。
