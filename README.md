# Holt

**Holt** is a personal AI agent harness designed for 24/7 multi-surface use (Web Client, Feishu, and future mobile remote control) across distributed execution nodes (local machine, 24h Mac mini, VPS).

## Architecture Overview

- **Core Principle**: Reuse battle-tested runtimes (Pi SDK, Codex CLI, Antigravity CLI) as pluggable engines behind a thin, deterministic control plane.
- **Fast-Path Route Table**: Deterministic anchor lookup (`clientSessionId`, Feishu thread/reply, `/new`, `#taskId`, sticky DM TTL) before falling back to LLM slow-path routing.
- **Distributed-Ready Contracts**: Logical `artifact://<nodeId>/<taskId>/<path>` URIs, node descriptors, persistent task ledger, and pluggable `MemoryProvider` (starting with Obelisk CLI).
- **Defense in Depth**: Runtime boundary validators, secret redaction guard, and SQLite WAL schema with `CHECK` constraints and `BEFORE INSERT/UPDATE` contract triggers.

## Workspace Layout

```text
Holt/
├── packages/
│   ├── contracts/   # @holt/contracts — unified domain contracts, fast-path router, FSM & runtime validators
│   └── bootstrap/   # @holt/bootstrap — idempotent data-dir initializer, SQLite WAL schema & secret guard
└── data/            # Gitignored runtime data (SOUL.md, USER.md, holt.sqlite, spill/, sessions/, skills/)
```

## Quick Start (Phase 0)

```powershell
npm install
npm run typecheck
npm test
npm run init-data
```
