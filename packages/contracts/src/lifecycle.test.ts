import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  TASK_STATUS_TRANSITIONS,
  assertValidTaskTransition,
  canTransitionTaskStatus,
  evaluateDefaultRiskPolicy,
  validateInboundEnvelope,
  validateMailboxEnqueueInput,
  validateMemoryIngestBatch,
  validateRouteEntry,
  validateSkillProposal,
  validateTaskDispatch,
  validateWorkerReceipt,
  type ArtifactUri,
  type InboundEnvelope,
  type MemoryIngestBatch,
  type NodeId,
  type RiskLevel,
  type RouteEntry,
  type SessionId,
  type SkillProposal,
  type TaskDispatch,
  type TaskId,
  type TaskStatus,
  type TimestampMs,
  type WorkerReceipt,
} from "./index.js";

const ALL_TASK_STATUSES: readonly TaskStatus[] = [
  "queued",
  "running",
  "waiting_approval",
  "done",
  "failed",
  "cancelled",
];

const EXPECTED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ["running", "cancelled", "failed"],
  running: ["waiting_approval", "done", "failed", "cancelled"],
  waiting_approval: ["running", "queued", "cancelled", "failed"],
  done: [],
  failed: [],
  cancelled: [],
};

describe("Task FSM", () => {
  it("matches the exact 6x6 task status transition matrix", () => {
    for (const from of ALL_TASK_STATUSES) {
      for (const to of ALL_TASK_STATUSES) {
        const expected = EXPECTED_TRANSITIONS[from].includes(to);
        assert.equal(
          canTransitionTaskStatus(from, to),
          expected,
          `Transition ${from} -> ${to} expected ${String(expected)}`,
        );
        if (expected) {
          assert.doesNotThrow(() => assertValidTaskTransition(from, to));
        } else {
          assert.throws(() => assertValidTaskTransition(from, to), /Invalid task status transition/);
        }
      }
    }
  });

  it("freezes TASK_STATUS_TRANSITIONS and every nested transition array", () => {
    assert.equal(Object.isFrozen(TASK_STATUS_TRANSITIONS), true);
    for (const status of ALL_TASK_STATUSES) {
      assert.equal(Object.isFrozen(TASK_STATUS_TRANSITIONS[status]), true);
    }
  });

  it("rejects unknown and inherited names on both sides of transitions", () => {
    for (const bad of ["invalid", "toString", "constructor", "__proto__"] as unknown as TaskStatus[]) {
      assert.equal(canTransitionTaskStatus(bad, "running"), false);
      assert.equal(canTransitionTaskStatus("running", bad), false);
      assert.throws(() => assertValidTaskTransition(bad, "running"), /Invalid task status transition/);
    }
  });
});

describe("Guard default risk policy", () => {
  it("maps L0-L3 risk levels to expected hook verdicts", () => {
    assert.equal(evaluateDefaultRiskPolicy("L0_READ"), "allow");
    assert.equal(evaluateDefaultRiskPolicy("L1_LOCAL_REVERSIBLE"), "allow");
    assert.equal(evaluateDefaultRiskPolicy("L2_EXTERNAL_WRITE"), "require_human_approval");
    assert.equal(evaluateDefaultRiskPolicy("L3_HIGH_SENSITIVE"), "require_human_approval");
  });

  it("throws on unsupported runtime risk levels", () => {
    assert.throws(
      () => evaluateDefaultRiskPolicy("L9_BOGUS" as RiskLevel),
      /Unsupported riskLevel: L9_BOGUS/,
    );
  });
});

describe("Runtime contract validators", () => {
  it("validateInboundEnvelope accepts valid full and minimal envelopes and rejects malformed inputs", () => {
    const validFull: InboundEnvelope = {
      messageId: "msg-1",
      channel: "feishu",
      senderId: "user-1",
      conversationKey: "conv-1",
      text: "Check status",
      attachments: [
        {
          kind: "file",
          uri: "https://example.com/spec.pdf",
          mimeType: "application/pdf",
          name: "spec.pdf",
        },
      ],
      anchor: {
        clientSessionId: "sess-1" as SessionId,
        feishuThreadId: "om_123",
        replyToMessageId: "msg-0",
        explicitTaskId: "task-1" as TaskId,
        explicitCommand: "status",
        explicitEngine: "codex",
      },
      receivedAt: 1700000000000 as TimestampMs,
    };
    assert.equal(validateInboundEnvelope(validFull).ok, true);

    const validMinimal: InboundEnvelope = {
      messageId: "msg-2",
      channel: "cli",
      senderId: "user-1",
      conversationKey: "conv-cli",
      text: "",
      attachments: [],
      anchor: {},
      receivedAt: 0 as TimestampMs,
    };
    assert.equal(validateInboundEnvelope(validMinimal).ok, true);

    for (const invalid of [
      null,
      [],
      { ...validMinimal, channel: "slack" },
      { ...validMinimal, text: 42 },
      { ...validMinimal, receivedAt: -1 },
      { ...validMinimal, receivedAt: Number.NaN },
      { ...validMinimal, attachments: [{ kind: "video", uri: "https://x" }] },
      { ...validMinimal, anchor: { explicitCommand: "destroy" } },
      { ...validMinimal, senderId: "   " },
    ]) {
      const res = validateInboundEnvelope(invalid);
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.ok(res.errors.length > 0);
      }
    }
  });

  it("validateTaskDispatch validates valid dispatches and rejects malformed payloads", () => {
    const valid: TaskDispatch = {
      taskId: "task-1" as TaskId,
      sessionId: "sess-1" as SessionId,
      nodeId: "node-1" as NodeId,
      engine: "pi",
      goal: "Run checks",
      constraints: ["no network"],
      workspaceRef: "/workspace",
      memoryHints: [],
      createdAt: 1000 as TimestampMs,
    };
    assert.equal(validateTaskDispatch(valid).ok, true);

    for (const invalid of [
      { ...valid, engine: "unknown-engine" },
      { ...valid, goal: "" },
      { ...valid, constraints: [123] },
      { ...valid, createdAt: -5 },
      { ...valid, nodeId: "node/evil" },
      { ...valid, taskId: ".." },
    ]) {
      assert.equal(validateTaskDispatch(invalid).ok, false);
    }
  });

  it("validateWorkerReceipt validates ArtifactUri and usage invariants", () => {
    const validWithUsage: WorkerReceipt = {
      taskId: "task-1" as TaskId,
      nodeId: "node-1" as NodeId,
      engine: "agy",
      status: "done",
      summary: "Completed",
      artifactRefs: ["artifact://node-1/task-1/logs/out.txt" as ArtifactUri],
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 80,
        costUsd: 0.012,
      },
      finishedAt: 2000 as TimestampMs,
    };
    assert.equal(validateWorkerReceipt(validWithUsage).ok, true);

    const validWithoutUsage: WorkerReceipt = {
      taskId: "task-1" as TaskId,
      nodeId: "node-1" as NodeId,
      engine: "codex",
      status: "need_approval",
      summary: "Needs approval to push",
      artifactRefs: [],
      finishedAt: 2000 as TimestampMs,
    };
    assert.equal(validateWorkerReceipt(validWithoutUsage).ok, true);

    for (const badUri of [
      "https://bad",
      "artifact://node-1/task-1/../secret",
      "artifact://node-1/task-1/a\\b",
      "artifact://bad node/task-1/a.txt",
      "artifact://node-1/task-1/",
    ]) {
      const res = validateWorkerReceipt({
        ...validWithoutUsage,
        artifactRefs: [badUri],
      });
      assert.equal(res.ok, false, `Expected bad ArtifactUri to fail: ${badUri}`);
    }

    for (const invalid of [
      { ...validWithoutUsage, status: "cancelled" },
      { ...validWithUsage, usage: { inputTokens: -1, outputTokens: 0, cacheReadTokens: 0 } },
      { ...validWithUsage, usage: { inputTokens: 1.5, outputTokens: 0, cacheReadTokens: 0 } },
      { ...validWithoutUsage, summary: "  " },
    ]) {
      assert.equal(validateWorkerReceipt(invalid).ok, false);
    }
  });

  it("validateRouteEntry validates permanent and sticky_dm bindings and rejects malformed entries", () => {
    const permanent: RouteEntry = {
      routeKey: "feishu:thread:oc_1:om_2",
      bindingType: "permanent_thread",
      channel: "feishu",
      targetKind: "worker_task",
      sessionId: "sess-1" as SessionId,
      activeTaskId: "task-1" as TaskId,
      nodeId: "node-1" as NodeId,
      engine: "codex",
      updatedAt: 3000 as TimestampMs,
    };
    assert.equal(validateRouteEntry(permanent).ok, true);

    const stickyDm: RouteEntry = {
      routeKey: "telegram:dm:u1",
      bindingType: "sticky_dm",
      channel: "telegram",
      targetKind: "router_session",
      sessionId: "sess-2" as SessionId,
      nodeId: "node-local" as NodeId,
      engine: "pi",
      stickyUntil: 999999 as TimestampMs,
      updatedAt: 3000 as TimestampMs,
    };
    assert.equal(validateRouteEntry(stickyDm).ok, true);

    for (const invalid of [
      { ...permanent, bindingType: "temporary" },
      { ...permanent, targetKind: "unknown" },
      { ...permanent, routeKey: "" },
      { ...permanent, activeTaskId: "" },
      { ...permanent, activeTaskId: undefined },
      { ...permanent, nodeId: "bad node/1" },
      { ...stickyDm, stickyUntil: Number.NaN },
      { ...stickyDm, stickyUntil: undefined },
      (() => {
        const copy: Record<string, unknown> = { ...permanent };
        delete copy.updatedAt;
        return copy;
      })(),
    ]) {
      assert.equal(validateRouteEntry(invalid).ok, false);
    }
  });

  it("validateMemoryIngestBatch strictly requires sanitized === true for every record", () => {
    const validBatch: MemoryIngestBatch = {
      batchId: "batch-1",
      records: [
        {
          recordId: "rec-1",
          sourceNodeId: "node-1" as NodeId,
          engine: "codex",
          kind: "episode",
          content: "User prefers concise commit messages.",
          sanitized: true,
          createdAt: 4000 as TimestampMs,
        },
      ],
    };
    assert.equal(validateMemoryIngestBatch(validBatch).ok, true);

    const firstRecord = validBatch.records[0];
    assert.ok(firstRecord);

    // Single unsanitized record
    assert.equal(
      validateMemoryIngestBatch({
        batchId: "batch-2",
        records: [{ ...firstRecord, sanitized: false }],
      }).ok,
      false,
    );

    // Mixed batch: record 0 true, record 1 false -> entire batch rejected
    const mixedRes = validateMemoryIngestBatch({
      batchId: "batch-3",
      records: [
        firstRecord,
        { ...firstRecord, recordId: "rec-2", sanitized: false },
      ],
    });
    assert.equal(mixedRes.ok, false);
    assert.match(mixedRes.errors.join(", "), /records\[1\]\.sanitized/);

    // Coercion attempts ("true", 1)
    for (const coerced of ["true", 1]) {
      assert.equal(
        validateMemoryIngestBatch({
          batchId: "batch-coerced",
          records: [{ ...firstRecord, sanitized: coerced }],
        }).ok,
        false,
      );
    }

    // Empty content and bad kind
    assert.equal(
      validateMemoryIngestBatch({
        batchId: "batch-4",
        records: [{ ...firstRecord, content: "" }],
      }).ok,
      false,
    );
    assert.equal(
      validateMemoryIngestBatch({
        batchId: "batch-5",
        records: [{ ...firstRecord, kind: "raw_secret" }],
      }).ok,
      false,
    );
  });

  it("validateSkillProposal enforces requiresHumanMerge === true, provenance, and safe path", () => {
    const validPassed: SkillProposal = {
      proposalId: "prop-1",
      sourceTraceIds: ["trace-1"],
      targetSkillPath: "skills/git-workflow/SKILL.md",
      diffSummary: "Clarify rebase safety check",
      regressionEvalPassed: true,
      requiresHumanMerge: true,
      createdAt: 5000 as TimestampMs,
    };
    assert.equal(validateSkillProposal(validPassed).ok, true);
    assert.equal(
      validateSkillProposal({ ...validPassed, regressionEvalPassed: false }).ok,
      true,
    );

    for (const invalid of [
      { ...validPassed, requiresHumanMerge: false },
      (() => {
        const copy: Record<string, unknown> = { ...validPassed };
        delete copy.requiresHumanMerge;
        return copy;
      })(),
      { ...validPassed, requiresHumanMerge: "true" },
      { ...validPassed, sourceTraceIds: [] },
      { ...validPassed, targetSkillPath: "../../etc/passwd" },
      { ...validPassed, targetSkillPath: "/etc/passwd" },
      { ...validPassed, targetSkillPath: "./skills/foo/SKILL.md" },
      { ...validPassed, targetSkillPath: "skills//foo/SKILL.md" },
      { ...validPassed, regressionEvalPassed: "yes" },
    ]) {
      assert.equal(validateSkillProposal(invalid).ok, false);
    }
  });
});

describe("validateMailboxEnqueueInput", () => {
  const base = {
    eventId: "evt-1",
    direction: "inbound",
    taskId: "task-1",
    nodeId: "node-1",
    payload: { rows: [{ value: 42 }, null], complete: false },
    createdAt: 0,
  };

  for (const direction of ["inbound", "outbound"]) {
    it(`accepts nested ${direction} data`, () => {
      const input = { ...base, direction };
      assert.deepEqual(validateMailboxEnqueueInput(input), { ok: true, value: input });
    });
  }

  it("rejects a null input", () => {
    assert.deepEqual(validateMailboxEnqueueInput(null), {
      ok: false,
      errors: ["MailboxEnqueueInput must be a plain object"],
    });
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const segment = "must be a valid safe identifier segment (alphanumeric, '.', '_', '-')";
  const plain = "payload must be a plain object";
  const json = "payload must be JSON-serializable";
  const timestamp = "createdAt must be a finite non-negative TimestampMs";
  const cases: [string, Record<string, unknown>, string][] = [
    ["blank eventId", { eventId: "  " }, "eventId must be a non-empty string"],
    ["numeric eventId", { eventId: 1 }, "eventId must be a non-empty string"],
    ["embedded null", { eventId: "e\0x" }, "eventId must be well-formed Unicode without null bytes"],
    ["unpaired surrogate", { eventId: "\ud800" }, "eventId must be well-formed Unicode without null bytes"],
    ["unknown direction", { direction: "both" }, "direction must be a valid MailboxDirection"],
    ["task traversal", { taskId: "../task" }, `taskId ${segment}`],
    ["reserved node name", { nodeId: "CON" }, `nodeId ${segment}`],
    ["array", { payload: [] }, plain],
    ["null payload", { payload: null }, plain],
    ["primitive", { payload: 1 }, plain],
    ["custom prototype", { payload: { __proto__: { polluted: true } } }, plain],
    ["own __proto__ key", { payload: { ["__proto__"]: {} } }, plain],
    ["nested __proto__", { payload: { rows: [{ ["__proto__"]: {} }] } }, json],
    ["nested custom prototype", { payload: { row: new Date() } }, json],
    ["undefined property", { payload: { row: { x: undefined } } }, json],
    ["undefined element", { payload: { rows: [undefined] } }, json],
    ["sparse array", { payload: { rows: Array(1) } }, json],
    ["nested NaN", { payload: { row: { x: NaN } } }, json],
    ["nested Infinity", { payload: { rows: [Infinity] } }, json],
    ["symbol", { payload: { x: Symbol() } }, json],
    ["function", { payload: { x: () => 1 } }, json],
    ["custom JSON output", { payload: { toJSON: () => 1 } }, json],
    ["cycle", { payload: circular }, json],
    ["nested BigInt", { payload: { values: [1n] } }, json],
    ["undefined JSON output", { payload: { toJSON: () => undefined } }, json],
    ["negative timestamp", { createdAt: -1 }, timestamp],
    ["NaN timestamp", { createdAt: NaN }, timestamp],
  ];

  it("allows repeated references to the same non-circular JSON object", () => {
    const row = { x: 0 };
    const input = { ...base, payload: { rows: [row, row] } };
    assert.deepEqual(validateMailboxEnqueueInput(input), { ok: true, value: input });
  });

  for (const [name, patch, error] of cases) {
    it(`rejects ${name}`, () => {
      assert.deepEqual(validateMailboxEnqueueInput({ ...base, ...patch }), {
        ok: false,
        errors: [error],
      });
    });
  }
});
