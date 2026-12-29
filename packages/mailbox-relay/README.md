# `@holt/mailbox-relay`

持久接收 Worker 回执，核验产物、结算并投递报告，为 Web 提供快照、SSE、下载和人工 ACK。

**依赖边界**　SQLite 持久化由 state-store 承担。宿主提供认证、可信节点封存、脱敏和模型能力。HTTP 客户端不能代替 Gateway 授权。

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 跟踪一轮执行到人工确认 | [架构与数据流](../../docs/54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md#三架构与数据流) | Explanation |
| 查询端口、故障和存储约束 | [接口参考](../../docs/54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md#四接口参考) | Reference |
| 配置宿主并复现集成测试 | [实操指南](../../docs/54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md#七实操指南) | How-To |
| 复核运行结果与回滚条件 | [验收不变量](../../docs/54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md#八验证矩阵与验收不变量) · [回滚策略](../../docs/54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md#九schema-v7-回滚策略) | Operations |

## 30 秒快速上手（Quickstart）

从仓库根目录运行。使用支持 `node:sqlite` 的项目 Node.js 环境并安装好工作区依赖。首次运行或源码变更后先执行 `npm run build`。

```bash
node --test packages/mailbox-relay/dist/http.test.js
```

检查会话隔离、重复 ACK 与下载授权。测试需要回环监听权限。

## 本地验证命令

```bash
npm run typecheck
npm run build:web-mvp
npm test
```
