# @holt/trigger-scheduler

按 UTC 周期或一次性时间规划唤醒，通过本地脚本门控后交给存储端口原子入箱。

## 30 秒 Quickstart

在已安装工作区依赖的仓库根目录，使用 Node.js ≥ 22.18.0。

```bash
npm run build
node --input-type=module -e 'import { parseCron } from "@holt/trigger-scheduler"; console.log(new Date(parseCron("*/15 * * * *").nextAfter(0)).toISOString())'
```

输出 `1970-01-01T00:15:00.000Z`。计算下一计划点无需启动数据库或子进程。

## 核心导出

- 规划用 `parseCron`、`computeInitialNextFireAt`、`planDueFires` 和类型 `CronSchedule`。
- 门控用 `createRegistryScriptGate`、`ScriptGateError` 和类型 `ScriptGatePort`、`GateProgram`、`ScriptGateErrorCode`。
- 调度用 `TriggerScheduler`、`systemSchedulerClock` 和类型 `TriggerSchedulerOptions`、`TriggerSchedulerState`、`SchedulerClock`、`EncodeWake`。

## Diátaxis Compass

| 目的 | [M7 权威文档](../../docs/81-89-pr81-pr89-m7-trigger-scheduler.md) |
| :--- | :--- |
| Tutorial · 跑通真实唤醒 | 第六节 |
| How-to · 暂停、恢复与回滚 | 第三、六节 |
| Reference · 查接口与错误码 | 第三节 |
| Explanation · 理解租约与消费隔离 | 第二、四、五节与 ADR |
