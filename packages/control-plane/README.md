# @holt/control-plane

本地 HTTP V1 与 SSE 服务，组合 Web 消息路由、前台模型、审批和回执。

## 30 秒 Quickstart

在仓库根目录使用 Node.js ≥ 22.18.0。已安装依赖且完成构建时，直接执行第二行。

```bash
npm run build
node --test --test-name-pattern='E2E-01 ' packages/control-plane/dist/foreground-e2e.test.js
```

该用例通过回环服务和临时 SQLite 验证有序分片与单次结算，无需模型密钥。

## Diátaxis Compass

| 目的 | [M6 权威文档](../../docs/61-71-pr61-pr71-m6-control-plane-events-foreground-llm.md) |
| :--- | :--- |
| Tutorial · 跑通聊天 | 第六节「本地快速回复」 |
| How-to · 恢复服务 | 第六节「无损回滚与恢复」 |
| Reference · 查路由、事件与错误 | 第三节「架构与接口参考」 |
| Explanation · 理解边界和取舍 | 第二、四、五节与 ADR 决策日志 |
