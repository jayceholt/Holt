# `@holt/engine-gateway`

驱动 Pi、Codex CLI 和 Agy CLI 会话，在每轮检查点认领卡片指导、调用工具桥并提交回执。

**依赖边界**　按 contracts 绑定运行身份，通过检查点和回执端口连接调度与存储。宿主负责 Pi 工具代理、CLI 隔离和进程树停止证明。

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
node --test packages/engine-gateway/dist/checkpoint-loop.test.js
```

检查启动确认与前缀失配场景。

## 本地验证命令

```bash
npm run typecheck
npm run build:web-mvp
npm test
```
