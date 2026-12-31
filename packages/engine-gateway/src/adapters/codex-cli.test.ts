import { cliSuite } from "../testing/cli-suite.js";
import { CodexCliAdapter } from "./codex-cli.js";

cliSuite("codex", CodexCliAdapter, ["eof", "cross", "exit", "empty", "duplicate", "order", "failed", "error", "missing", "twice",
  "item.started:command_execution", "item.updated:file_change", "item.completed:mcp_tool_call",
  "item.completed:unknown", "item.completed:command_execution"]);
