import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { initDataDir, type InitDataResult } from "./init-data.js";
import { resolveDataPaths } from "./paths.js";
import {
  containsSecret,
  redactSecrets,
  scanSecrets,
} from "./secret-guard.js";

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveDataPaths", () => {
  it("applies overrideRoot > HOLT_DATA_DIR > <cwd>/data precedence and trims whitespace", () => {
    const previousEnv = process.env.HOLT_DATA_DIR;
    try {
      const explicitDir = path.join(os.tmpdir(), "holt-explicit-root");
      const envDir = path.join(os.tmpdir(), "holt-env-root");

      process.env.HOLT_DATA_DIR = `  ${envDir}  `;

      const fromOverride = resolveDataPaths(`  ${explicitDir}  `);
      assert.equal(fromOverride.rootDir, path.resolve(explicitDir));

      const fromBlankOverride = resolveDataPaths("   ");
      assert.equal(fromBlankOverride.rootDir, path.resolve(envDir));

      process.env.HOLT_DATA_DIR = "   ";
      const fromDefaultCwd = resolveDataPaths();
      assert.equal(
        fromDefaultCwd.rootDir,
        path.resolve(process.cwd(), "data"),
      );

      delete process.env.HOLT_DATA_DIR;
      const fromDeletedEnv = resolveDataPaths(undefined);
      assert.equal(
        fromDeletedEnv.rootDir,
        path.resolve(process.cwd(), "data"),
      );
    } finally {
      if (previousEnv === undefined) {
        delete process.env.HOLT_DATA_DIR;
      } else {
        process.env.HOLT_DATA_DIR = previousEnv;
      }
    }
  });

  it("places all child paths under normalized rootDir with skills/personal nested", () => {
    const relativeRoot = path.join(".", "pa-test-rel-root", "nested", "..");
    const paths = resolveDataPaths(relativeRoot);

    assert.equal(path.isAbsolute(paths.rootDir), true);

    const directChildren: Array<[keyof typeof paths, string]> = [
      ["soulFile", "SOUL.md"],
      ["userFile", "USER.md"],
      ["dbFile", "holt.sqlite"],
      ["spillDir", "spill"],
      ["sessionsDir", "sessions"],
      ["tracesDir", "traces"],
      ["artifactsDir", "artifacts"],
      ["worktreesDir", "worktrees"],
      ["skillsDir", "skills"],
    ];

    for (const [key, expectedName] of directChildren) {
      const childPath = paths[key];
      assert.equal(path.isAbsolute(childPath), true);
      assert.equal(path.dirname(childPath), paths.rootDir);
      assert.equal(path.basename(childPath), expectedName);
    }

    assert.equal(path.dirname(paths.personalSkillsDir), paths.skillsDir);
    assert.equal(path.basename(paths.personalSkillsDir), "personal");
  });
});

describe("secret-guard", () => {
  function buildSyntheticSecrets() {
    const anthropic = ["sk", "ant", "api03", "AlphaBetaGammaDelta123456"].join("-");
    const openaiClassic = ["sk", "1234567890abcdefghij1234"].join("-");
    const openaiProj = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWxYz"].join("-");
    const githubPat = ["github", "pat", "11ABCDEFG0123456789abcdef"].join("_");
    const githubGhp = ["ghp", "1234567890abcdefghij123456"].join("_");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const slackToken = ["xoxb", "123456789012", "abcdef1234567890"].join("-");
    const googleApiKey = ["AIza", "SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q"].join("");
    const telegramToken = ["123456789", "ABCDefghIJKLmnopQRSTuvwxYZ123456"].join(
      ":",
    );
    const bearerToken = ["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("");
    const rsaHeader = "-----BEGIN RSA PRIVATE " + "KEY-----";
    const rsaFooter = "-----END RSA PRIVATE " + "KEY-----";
    const rsaPem = [
      rsaHeader,
      "MIIEowIBAAKCAQEAnFakeKeyMaterialLineOne1234567890",
      "MIIEowIBAAKCAQEAnFakeKeyMaterialLineTwo1234567890",
      rsaFooter,
    ].join("\n");
    const pkcs8Pem = [
      "-----BEGIN PRIVATE " + "KEY-----",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC",
      "-----END PRIVATE " + "KEY-----",
    ].join("\n");
    const envSecretVal = ["my", "super", "secret", "value", "123"].join("-");

    return {
      anthropic,
      openaiClassic,
      openaiProj,
      githubPat,
      githubGhp,
      awsKey,
      slackToken,
      googleApiKey,
      telegramToken,
      bearerToken,
      rsaPem,
      pkcs8Pem,
      envSecretVal,
    };
  }

  it("detects and redacts all supported secret rules without leaking raw secrets", () => {
    const s = buildSyntheticSecrets();

    const cases: Array<{
      name: string;
      input: string;
      rawSecret: string;
      expectedRule: string;
      expectedRedacted?: string;
    }> = [
      {
        name: "anthropic",
        input: `key=${s.anthropic}`,
        rawSecret: s.anthropic,
        expectedRule: "anthropic_api_key",
      },
      {
        name: "openai classic",
        input: `token is ${s.openaiClassic}.`,
        rawSecret: s.openaiClassic,
        expectedRule: "openai_api_key",
      },
      {
        name: "openai project unquoted env",
        input: `OPENAI_API_KEY=${s.openaiProj}`,
        rawSecret: s.openaiProj,
        expectedRule: "openai_api_key",
        expectedRedacted: "OPENAI_API_KEY=[REDACTED:openai_api_key]",
      },
      {
        name: "openai project quoted env",
        input: `OPENAI_API_KEY="${s.openaiProj}"`,
        rawSecret: s.openaiProj,
        expectedRule: "openai_api_key",
        expectedRedacted: 'OPENAI_API_KEY="[REDACTED:openai_api_key]"',
      },
      {
        name: "google gemini api key",
        input: `GEMINI_API_KEY=${s.googleApiKey}`,
        rawSecret: s.googleApiKey,
        expectedRule: "google_api_key",
        expectedRedacted: "GEMINI_API_KEY=[REDACTED:google_api_key]",
      },
      {
        name: "github fine-grained pat",
        input: `gh=${s.githubPat}`,
        rawSecret: s.githubPat,
        expectedRule: "github_pat",
      },
      {
        name: "github classic token",
        input: `token: ${s.githubGhp}`,
        rawSecret: s.githubGhp,
        expectedRule: "github_token",
      },
      {
        name: "aws access key",
        input: `aws=${s.awsKey}`,
        rawSecret: s.awsKey,
        expectedRule: "aws_access_key",
      },
      {
        name: "slack token",
        input: `slack=${s.slackToken}`,
        rawSecret: s.slackToken,
        expectedRule: "slack_token",
      },
      {
        name: "telegram bot token",
        input: `tg=${s.telegramToken}`,
        rawSecret: s.telegramToken,
        expectedRule: "telegram_bot_token",
      },
      {
        name: "bearer token",
        input: `Authorization: Bearer ${s.bearerToken}`,
        rawSecret: s.bearerToken,
        expectedRule: "bearer_token",
        expectedRedacted: "Authorization: Bearer [REDACTED:bearer_token]",
      },
      {
        name: "pem rsa private key",
        input: `prefix\n${s.rsaPem}\nsuffix`,
        rawSecret: s.rsaPem,
        expectedRule: "pem_private_key",
        expectedRedacted: "prefix\n[REDACTED:pem_private_key]\nsuffix",
      },
      {
        name: "pem pkcs8 private key",
        input: s.pkcs8Pem,
        rawSecret: s.pkcs8Pem,
        expectedRule: "pem_private_key",
        expectedRedacted: "[REDACTED:pem_private_key]",
      },
      {
        name: "env secret unquoted",
        input: `API_KEY=${s.envSecretVal}`,
        rawSecret: s.envSecretVal,
        expectedRule: "env_secret",
        expectedRedacted: "API_KEY=[REDACTED:env_secret]",
      },
      {
        name: "env secret quoted",
        input: `SECRET="${s.envSecretVal}"`,
        rawSecret: s.envSecretVal,
        expectedRule: "env_secret",
        expectedRedacted: "SECRET=[REDACTED:env_secret]",
      },
      {
        name: "env SECRET_KEY",
        input: `SECRET_KEY=${s.envSecretVal}`,
        rawSecret: s.envSecretVal,
        expectedRule: "env_secret",
        expectedRedacted: "SECRET_KEY=[REDACTED:env_secret]",
      },
      {
        name: "env PRIVATE_KEY",
        input: `PRIVATE_KEY=${s.envSecretVal}`,
        rawSecret: s.envSecretVal,
        expectedRule: "env_secret",
        expectedRedacted: "PRIVATE_KEY=[REDACTED:env_secret]",
      },
      {
        name: "env ACCESS_KEY",
        input: `ACCESS_KEY=${s.envSecretVal}`,
        rawSecret: s.envSecretVal,
        expectedRule: "env_secret",
        expectedRedacted: "ACCESS_KEY=[REDACTED:env_secret]",
      },
    ];

    for (const tc of cases) {
      assert.equal(containsSecret(tc.input), true, `${tc.name} containsSecret`);
      const findings = scanSecrets(tc.input);
      assert.equal(findings.length, 1, `${tc.name} findings length`);
      const first = findings[0];
      assert.ok(first);
      assert.equal(first.rule, tc.expectedRule, `${tc.name} rule`);
      assert.equal(
        first.index,
        tc.input.indexOf(tc.rawSecret),
        `${tc.name} index`,
      );
      assert.equal(
        first.matchPreview.includes(tc.rawSecret),
        false,
        `${tc.name} preview must not leak full secret`,
      );
      assert.match(first.matchPreview, /\*\*\*/);

      const firstPass = redactSecrets(tc.input);
      assert.equal(firstPass.findingsCount, 1);
      assert.deepEqual(firstPass.rulesTriggered, [tc.expectedRule]);
      assert.equal(firstPass.redacted.includes(tc.rawSecret), false);
      assert.equal(firstPass.redacted, tc.expectedRedacted ??
        tc.input.replace(tc.rawSecret, `[REDACTED:${tc.expectedRule}]`));

      assert.equal(containsSecret(firstPass.redacted), false);
      const secondPass = redactSecrets(firstPass.redacted);
      assert.equal(secondPass.findingsCount, 0);
      assert.deepEqual(secondPass.rulesTriggered, []);
      assert.equal(secondPass.redacted, firstPass.redacted);
    }
  });

  it("sorts multiple findings by ascending index and avoids stateful /g bugs", () => {
    const s = buildSyntheticSecrets();
    const combined = [
      `first=${s.awsKey}`,
      `second=Bearer ${s.bearerToken}`,
      `third=${s.anthropic}`,
    ].join(" | ");

    for (let i = 0; i < 3; i += 1) {
      const findings = scanSecrets(combined);
      assert.equal(findings.length, 3);
      assert.deepEqual(
        findings.map((f) => f.rule),
        ["aws_access_key", "bearer_token", "anthropic_api_key"],
      );
      assert.ok(findings[0]!.index < findings[1]!.index);
      assert.ok(findings[1]!.index < findings[2]!.index);

      assert.equal(containsSecret("completely clean text"), false);
      assert.deepEqual(scanSecrets("completely clean text"), []);
    }
  });

  it("handles credential fields, URL components, escaped quotes and overlapping matches", () => {
    const s = buildSyntheticSecrets();
    const opaque = "aB1cD2eF3gH4iJ5kL6mN7oP8";
    const cases: [string, string, string, string][] = [
      [`FEISHU_APP_SECRET=${opaque}`, opaque, "feishu_secret", "FEISHU_APP_SECRET=[REDACTED:feishu_secret]"],
      [`FEISHU_ENCRYPT_KEY=${opaque}`, opaque, "feishu_secret", "FEISHU_ENCRYPT_KEY=[REDACTED:feishu_secret]"],
      [`{"tenant_access_token":"t-${opaque}"}`, `t-${opaque}`, "feishu_secret",
        '{"tenant_access_token":"[REDACTED:feishu_secret]"}'],
      [`"app_secret": "${opaque}"`, opaque, "feishu_secret", '"app_secret": "[REDACTED:feishu_secret]"'],
      [`https://open.feishu.cn/open-apis/bot/v2/hook/${opaque}?a=1`, opaque, "feishu_webhook",
        "https://open.feishu.cn/open-apis/bot/v2/hook/[REDACTED:feishu_webhook]?a=1"],
      [`https://api.telegram.org/bot${s.telegramToken}/getMe`, s.telegramToken, "telegram_bot_token",
        "https://api.telegram.org/bot[REDACTED:telegram_bot_token]/getMe"],
      [`Bearer ${s.openaiClassic}`, s.openaiClassic, "openai_api_key", "Bearer [REDACTED:openai_api_key]"],
      [`Bearer ${s.openaiClassic}.extra`, `${s.openaiClassic}.extra`, "bearer_token", "Bearer [REDACTED:bearer_token]"],
      [`bEaReR\t${opaque}.`, opaque, "bearer_token", "bEaReR\t[REDACTED:bearer_token]."],
      [`TOKEN="${s.awsKey}/unmasked-tail"`, `${s.awsKey}/unmasked-tail`, "env_secret", "TOKEN=[REDACTED:env_secret]"],
      [`SECRET=${opaque};MODE=dev`, opaque, "env_secret", "SECRET=[REDACTED:env_secret];MODE=dev"],
      [`?API_KEY=${opaque}&tab=next`, opaque, "env_secret", "?API_KEY=[REDACTED:env_secret]&tab=next"],
      ["PASSWORD='pass # with spaces' # comment", "pass # with spaces", "env_secret", "PASSWORD=[REDACTED:env_secret] # comment"],
      [String.raw`PASSWORD="word\"quotes"`, String.raw`word\"quotes`, "env_secret", "PASSWORD=[REDACTED:env_secret]"],
      ["SECRET=$value-is-literal", "$value-is-literal", "env_secret", "SECRET=[REDACTED:env_secret]"],
      [`id=${s.awsKey.replace("AKIA", "ASIA")}`, s.awsKey.replace("AKIA", "ASIA"), "aws_access_key", "id=[REDACTED:aws_access_key]"],
    ];
    for (const [input, value, rule, redacted] of cases) {
      assert.deepEqual(scanSecrets(input).map(({ rule, index }) => [rule, index]), [[rule, input.indexOf(value)]], input);
      assert.deepEqual(redactSecrets(input), { redacted, findingsCount: 1, rulesTriggered: [rule] }, input);
      assert.deepEqual(redactSecrets(redacted), { redacted, findingsCount: 0, rulesTriggered: [] }, input);
    }
  });

  it("processes many unmatched PEM headers and dense independent spans without losing text", () => {
    const { awsKey, rsaPem } = buildSyntheticSecrets();
    const prefix = "-----BEGIN PRIVATE KEY-----\n".repeat(4096);
    const input = prefix + rsaPem + (" " + awsKey).repeat(8192);
    const result = redactSecrets(input);
    assert.equal(result.redacted, prefix + "[REDACTED:pem_private_key]" + " [REDACTED:aws_access_key]".repeat(8192));
    assert.equal(result.findingsCount, 8193);
    assert.deepEqual(result.rulesTriggered, ["pem_private_key", "aws_access_key"]);
    assert.deepEqual(scanSecrets(result.redacted), []);
  });

  it("preserves safe text, placeholders, near misses and unrelated key blocks byte for byte", () => {
    const safeInputs = [
      "Bearer\nimplementationNotes\nBearer xxxxxxxxxxxxxxxxxxxx",
      "FEISHU_APP_ID=cli_a5ca35a685b0x26e\nFEISHU_APP_SECRET=process.env.FEISHU_APP_SECRET",
      "API_KEY=process.env['OPENAI_API_KEY']; SECRET=import.meta.env.MY_SECRET",
      "API_KEY=%API_KEY%\nPASSWORD==not_an_assignment\nSECRET=[REDACTED:env_secret]",
      "-----BEGIN RSA PRIVATE KEY-----\nexample\n-----END EC PRIVATE KEY-----",
      "prefix_ghp_abcdefghijklmnopqrstuvwx prefix-sk-abcdefghijklmnopqrstuvwx",
      "Ask the Bearer of this ticket about task-12345678901234567890 soon.",
      "https://example.com/items?id=12345678901234567890&tab=overview",
      "const apiKey = process.env.OPENAI_API_KEY; const MAX_TOKENS = 4096;",
      "OPENAI_API_KEY=\nANTHROPIC_API_KEY=\"\"\nGEMINI_API_KEY=${GEMINI_API_KEY}\nAPI_KEY=<your-api-key>",
      "SECRET=process.env.MY_SECRET\nPASSWORD=import.meta.env.PASS\nACCESS_TOKEN=undefined\nAUTH_TOKEN=xxxxxxxx",
      [
        "-----BEGIN CERTIFICATE-----",
        "MIIDXTCCAkWgAwIBAgIJALa8examplecertificatematerial12345",
        "-----END CERTIFICATE-----",
      ].join("\n"),
      "short ids: sk-123 ghp_short AKIA1234 xoxb-short 123:abc",
    ];

    for (const safe of safeInputs) {
      assert.equal(containsSecret(safe), false, `false positive for: ${safe}`);
      assert.deepEqual(scanSecrets(safe), []);
      const result = redactSecrets(safe);
      assert.equal(result.findingsCount, 0);
      assert.deepEqual(result.rulesTriggered, []);
      assert.equal(result.redacted, safe);
    }
  });
});

describe("initDataDir", () => {
  it("creates directories, starter markdown, WAL sqlite schema, migrations, and local node idempotently", () => {
    const rootDir = createTempDir("pa-bootstrap-init-");
    const first = initDataDir(rootDir);

    assert.equal(first.dbInitialized, true);
    assert.equal(first.walMode, "wal");
    assert.deepEqual(first.tables, [
      "approval_requests",
      "card_inbox",
      "card_route_anchors",
      "control_command_replays",
      "control_stream_clock",
      "control_turn_results",
      "eval_traces",
      "feishu_card_bindings",
      "feishu_dedup_events",
      "feishu_stream_cursors",
      "feishu_thread_bindings",
      "ingress_inbox",
      "mailbox_events",
      "nodes",
      "pending_disambiguations",
      "route_entries",
      "routing_events",
      "scheduler_limits",
      "schema_migrations",
      "task_approval_bindings",
      "task_attempt_schedules",
      "task_attempts",
      "task_card_schedules",
      "task_cards",
      "task_command_results",
      "task_ledger",
      "task_queue",
      "worker_receipts",
      "worker_runs",
    ]);

    for (const dir of [
      first.paths.rootDir,
      first.paths.spillDir,
      first.paths.sessionsDir,
      first.paths.tracesDir,
      first.paths.artifactsDir,
      first.paths.worktreesDir,
      first.paths.skillsDir,
      first.paths.personalSkillsDir,
    ]) {
      assert.equal(fs.existsSync(dir), true);
      assert.equal(fs.statSync(dir).isDirectory(), true);
    }

    assert.deepEqual(first.createdFiles.sort(), [
      first.paths.userFile,
      first.paths.soulFile,
      first.paths.dbFile,
    ].sort());
    assert.deepEqual(first.existingFiles, []);

    // Verify seeded migrations and default local node, then customize state.
    assert.match(fs.readFileSync(first.paths.soulFile, "utf8"), /^# SOUL\.md\r?\n/);
    assert.match(fs.readFileSync(first.paths.userFile, "utf8"), /^# USER\.md\r?\n/);
    const customSoul = "# Custom Soul\nPreserved across re-init.\n";
    const customUser = "# Custom User\nPreserved across re-init.\n";
    fs.writeFileSync(first.paths.soulFile, customSoul, "utf8");
    fs.writeFileSync(first.paths.userFile, customUser, "utf8");

    const db = new DatabaseSync(first.paths.dbFile);
    try {
      const persistedJournal = db.prepare("PRAGMA journal_mode;").get() as
        | { journal_mode?: string }
        | undefined;
      assert.equal(persistedJournal?.journal_mode?.toLowerCase(), "wal");

      const migrations = db
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
        .all() as Array<{ version: number; name: string }>;
      assert.equal(migrations.length, 9);
      assert.deepEqual(migrations.map(row => [row.version, row.name]).slice(2), [
        [3, "task_card_inbox_schema"], [4, "card_routing_schema"], [5, "task_coordinator_schema"], [6, "approval_gate_v1"], [7, "worker_runtime_v1"], [8, "control_plane_v1"],
        [9, "feishu_bot_v1"],
      ]);
      assert.deepEqual(db.prepare("SELECT * FROM scheduler_limits ORDER BY scope_id").all().map(Object.values),
        [["*", 3, "[]"], ["local", 2, '["personal-agent"]']]);
      assert.equal(migrations[0]?.version, 1);
      assert.equal(migrations[0]?.name, "phase0_initial_schema");
      assert.equal(migrations[1]?.version, 2);
      assert.equal(migrations[1]?.name, "ingress_inbox_schema");

      const expectedOs =
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "macos"
            : "linux";

      const nodes = db
        .prepare(
          "SELECT node_id, label, os, status, engines_json, tags_json FROM nodes",
        )
        .all() as Array<{
        node_id: string;
        label: string;
        os: string;
        status: string;
        engines_json: string;
        tags_json: string;
      }>;
      assert.equal(nodes.length, 1);
      assert.equal(nodes[0]?.node_id, "local");
      assert.equal(nodes[0]?.label, "Local Primary Node");
      assert.equal(nodes[0]?.os, expectedOs);
      assert.equal(nodes[0]?.status, "online");
      assert.deepEqual(JSON.parse(nodes[0]!.engines_json), [
        "pi",
        "codex",
        "agy",
      ]);
      assert.deepEqual(JSON.parse(nodes[0]!.tags_json), ["local", "primary"]);

      db.exec("UPDATE nodes SET label='Customized', last_heartbeat_at=42 WHERE node_id='local'");
      db.prepare(
        "INSERT INTO route_entries (route_key, binding_type, channel, session_id, target_kind, node_id, engine, active_task_id, sticky_until, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "telegram:client_session:chat-1",
        "permanent_session",
        "telegram",
        "sess-1",
        "router_session",
        "local",
        "pi",
        null,
        null,
        1700000000000,
      );
    } finally {
      db.close();
    }

    // Second run must be completely non-destructive.
    const second = initDataDir(rootDir);
    assert.deepEqual(second.createdFiles, []);
    assert.deepEqual(second.existingFiles.sort(), [
      second.paths.userFile,
      second.paths.soulFile,
      second.paths.dbFile,
    ].sort());
    assert.equal(fs.readFileSync(second.paths.soulFile, "utf8"), customSoul);
    assert.equal(fs.readFileSync(second.paths.userFile, "utf8"), customUser);

    const dbAfter = new DatabaseSync(second.paths.dbFile);
    try {
      const routeCount = dbAfter
        .prepare("SELECT COUNT(*) AS cnt FROM route_entries WHERE route_key = ?")
        .get("telegram:client_session:chat-1") as { cnt: number };
      assert.equal(routeCount.cnt, 1);

      const saved = dbAfter.prepare("SELECT label,last_heartbeat_at FROM nodes WHERE node_id='local'").get();
      assert.equal(saved?.label, "Customized");
      assert.equal(saved?.last_heartbeat_at, 42);
      assert.equal(dbAfter.prepare("SELECT count(*) AS n FROM schema_migrations").get()?.n, 9);
      const nodeCount = dbAfter
        .prepare("SELECT COUNT(*) AS cnt FROM nodes WHERE node_id = ?")
        .get("local") as { cnt: number };
      assert.equal(nodeCount.cnt, 1);
    } finally {
      dbAfter.close();
    }
  });

  it("fails before DB creation when a starter markdown path is a directory", () => {
    const root = createTempDir("pa-bad-layout-");
    const paths = resolveDataPaths(root);
    fs.mkdirSync(paths.soulFile);
    assert.throws(() => initDataDir(root), (error: NodeJS.ErrnoException) =>
      error.path === paths.soulFile && ["EEXIST", "EISDIR", "EPERM"].includes(error.code ?? ""));
    assert.equal(fs.existsSync(paths.dbFile), false);
  });

  it("rejects conflicting migrations and rolls back partial schema creation", () => {
    const root = createTempDir("pa-conflict-");
    const { dbFile } = resolveDataPaths(root);
    const original = new DatabaseSync(dbFile);
    try {
      original.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at INTEGER);
        INSERT INTO schema_migrations VALUES (1, 'unrelated', 10)`);
    } finally {
      original.close();
    }
    assert.throws(() => initDataDir(root), /Unexpected schema migration/);
    const afterFailure = new DatabaseSync(dbFile);
    try {
      assert.equal(afterFailure.prepare("SELECT name FROM schema_migrations").get()?.name, "unrelated");
      assert.deepEqual(afterFailure.prepare("SELECT name FROM sqlite_master WHERE name = 'nodes'").all(), []);
    } finally {
      afterFailure.close();
    }
  });

  it("adds write checks to existing phase-0 tables without replacing stored rows", () => {
    const root = createTempDir("pa-existing-");
    const { dbFile } = resolveDataPaths(root);
    const original = new DatabaseSync(dbFile);
    try {
      original.exec(`CREATE TABLE nodes(node_id TEXT PRIMARY KEY, label TEXT, os TEXT, status TEXT,
        engines_json TEXT, tags_json TEXT, last_heartbeat_at INTEGER);
        INSERT INTO nodes VALUES ('local', 'Custom', 'linux', 'offline', '["pi"]', '[]', 10)`);
    } finally {
      original.close();
    }
    initDataDir(root);
    const db = new DatabaseSync(dbFile);
    try {
      assert.equal(db.prepare("SELECT label FROM nodes WHERE node_id='local'").get()?.label, "Custom");
      assert.throws(() => db.exec("UPDATE nodes SET os='invalid'"), /Invalid nodes contract/);
      assert.throws(() => db.exec("INSERT INTO nodes VALUES (NULL,'N','linux','online','[]','[]',0)"),
        /Invalid nodes contract/);
    } finally {
      db.close();
    }
  });

  it("upgrades phase-0 data idempotently and rejects a conflicting version 2", () => {
    const root = createTempDir("pa-upgrade-");
    const { paths } = initDataDir(root);
    const db = new DatabaseSync(paths.dbFile);
    try {
      // Restore the phase-0 schema and add a user-owned row.
      db.exec(`
        DROP TABLE ingress_inbox;
        DELETE FROM schema_migrations WHERE version = 2;
        INSERT INTO nodes VALUES ('custom','Saved','linux','offline','["pi"]','[]',42);
      `);
      assert.ok(initDataDir(root).tables.includes("ingress_inbox"));
      db.exec(`INSERT INTO ingress_inbox(source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
        VALUES ('saved','lane','fast','command','{}',1,1)`);
      initDataDir(root);
      assert.deepEqual(db.prepare("SELECT name FROM schema_migrations ORDER BY version").all()
        .map((row) => row.name), ["phase0_initial_schema", "ingress_inbox_schema", "task_card_inbox_schema", "card_routing_schema", "task_coordinator_schema", "approval_gate_v1", "worker_runtime_v1", "control_plane_v1", "feishu_bot_v1"]);
      assert.equal(db.prepare("SELECT label FROM nodes WHERE node_id='custom'").get()?.label, "Saved");
      assert.equal(db.prepare("SELECT source_event_id FROM ingress_inbox").get()?.source_event_id, "saved");

      db.exec("UPDATE schema_migrations SET name='unrelated' WHERE version=2");
      assert.throws(() => initDataDir(root), /Unexpected schema migration at version 2/);
      assert.equal(db.prepare("SELECT name FROM schema_migrations WHERE version=2").get()?.name, "unrelated");
    } finally {
      db.close();
    }
  });

  describe("ingress_inbox", () => {
    function openInbox(t: import("node:test").TestContext) {
      const { paths } = initDataDir(createTempDir("pa-inbox-"));
      const db = new DatabaseSync(paths.dbFile);
      t.after(() => db.close());
      const insert = db.prepare(`INSERT INTO ingress_inbox
        (source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
        VALUES (?,?,'normal','prompt','{}',10,10)`);
      return { db, insert };
    }

    it("defaults to pending and never reuses a deleted sequence number", (t) => {
      const { db, insert } = openInbox(t);
      assert.equal(insert.run("e1", "a").lastInsertRowid, 1);
      const row = db.prepare("SELECT * FROM ingress_inbox").get();
      assert.equal(row?.status, "pending");
      assert.equal(row?.attempts, 0);
      assert.equal(row?.last_error, null);
      db.exec("DELETE FROM ingress_inbox");
      assert.equal(insert.run("e2", "a").lastInsertRowid, 2);
    });

    for (const triggersOnly of [false, true]) {
      const mode = triggersOnly ? "with triggers alone" : "with table checks enabled";

      it(`rejects NUL-suffixed JSON on insert and update ${mode}`, (t) => {
        const { db, insert } = openInbox(t);
        if (triggersOnly) db.exec("PRAGMA ignore_check_constraints = ON");
        const bad = "{}\0junk";
        const write = db.prepare(`INSERT INTO ingress_inbox
          (source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES ('bad','a','normal','prompt',?,10,10)`);
        assert.throws(() => write.run(bad), /Invalid ingress_inbox contract/);
        insert.run("e1", "a");
        const update = db.prepare("UPDATE ingress_inbox SET payload_json=?");
        assert.throws(() => update.run(bad), /Invalid ingress_inbox contract/);
      });

      it(`bounds explicit sequences and auto-increments omitted ones ${mode}`, (t) => {
        const { db, insert } = openInbox(t);
        if (triggersOnly) db.exec("PRAGMA ignore_check_constraints = ON");
        const invalid = triggersOnly ? /Invalid ingress_inbox contract/ : /CHECK constraint failed: inbox_seq/;
        const write = db.prepare(`INSERT INTO ingress_inbox
          (inbox_seq,source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES (?,'bad','a','normal','prompt','{}',10,10)`);
        const update = db.prepare("UPDATE ingress_inbox SET inbox_seq=?");
        assert.equal(insert.run("e1", "a").lastInsertRowid, 1);
        for (const seq of [Number.MAX_SAFE_INTEGER + 1, 0, -1]) {
          assert.throws(() => write.run(seq), invalid);
          assert.throws(() => update.run(seq), invalid);
        }
        assert.equal(insert.run("e2", "a").lastInsertRowid, 2);
      });
    }

    it("rejects duplicate source events across lanes", (t) => {
      const { insert } = openInbox(t);
      insert.run("e1", "a");
      assert.throws(() => insert.run("e1", "b"), /UNIQUE constraint failed: ingress_inbox\.source_event_id/);
    });

    it("allows queued events and concurrent processing across lanes but only one worker per lane", (t) => {
      const { db, insert } = openInbox(t);
      insert.run("e1", "a");
      insert.run("e2", "a");
      insert.run("e3", "b");
      const claim = db.prepare("UPDATE ingress_inbox SET status='processing' WHERE source_event_id=?");
      assert.equal(claim.run("e1").changes, 1);
      assert.equal(claim.run("e3").changes, 1);
      assert.throws(() => claim.run("e2"), /UNIQUE constraint failed: ingress_inbox\.lane_key/);
      db.exec("UPDATE ingress_inbox SET status='done' WHERE source_event_id='e1'");
      assert.equal(claim.run("e2").changes, 1);
    });

    it("enforces the inbox write contract on inserts and updates", (t) => {
      const { db, insert } = openInbox(t);
      const invalid = /Invalid ingress_inbox contract/;
      assert.throws(() => insert.run(" ", "a"), invalid);
      assert.throws(() => insert.run("e1", "a\0b"), invalid);
      insert.run("e1", "a");
      for (const [column, value] of [
        ["source_event_id", " "], ["lane_key", "\t"],
        ["source_event_id", "e\0x"], ["lane_key", "a\0b"], ["last_error", "bad\0error"],
        ["payload_json", "[]"], ["payload_json", "null"],
        ["priority", "urgent"], ["category", "other"], ["status", "paused"],
        ["attempts", -1], ["attempts", Number.MAX_SAFE_INTEGER + 1],
        ["created_at", -1], ["updated_at", 9], ["updated_at", Number.MAX_SAFE_INTEGER + 1],
      ] as const) {
        const update = db.prepare(`UPDATE ingress_inbox SET ${column}=?`);
        assert.throws(() => update.run(value), invalid, `${column} accepted ${value}`);
      }
    });

    it("replaces outdated inbox triggers and rejects pre-existing invalid inbox rows and sequences on upgrade", () => {
      const root = createTempDir("pa-inbox-upgrade-");
      const { paths } = initDataDir(root);
      const db = new DatabaseSync(paths.dbFile);
      try {
        // Simulate older permissive trigger pairs (both payload and seq, INSERT and UPDATE).
        db.exec(`
          DROP TRIGGER validate_ingress_inbox_INSERT;
          DROP TRIGGER validate_ingress_inbox_UPDATE;
          DROP TRIGGER validate_ingress_inbox_seq_INSERT;
          DROP TRIGGER validate_ingress_inbox_seq_UPDATE;
          CREATE TRIGGER validate_ingress_inbox_INSERT BEFORE INSERT ON ingress_inbox WHEN 0 BEGIN SELECT 1; END;
          CREATE TRIGGER validate_ingress_inbox_UPDATE BEFORE UPDATE ON ingress_inbox WHEN 0 BEGIN SELECT 1; END;
          CREATE TRIGGER validate_ingress_inbox_seq_INSERT AFTER INSERT ON ingress_inbox WHEN 0 BEGIN SELECT 1; END;
          CREATE TRIGGER validate_ingress_inbox_seq_UPDATE AFTER UPDATE ON ingress_inbox WHEN 0 BEGIN SELECT 1; END;
        `);
      } finally {
        db.close();
      }

      initDataDir(root);
      const dbRefreshed = new DatabaseSync(paths.dbFile);
      try {
        dbRefreshed.exec("PRAGMA ignore_check_constraints = ON");
        const writeBad = dbRefreshed.prepare(`INSERT INTO ingress_inbox
          (source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES ('bad','a','normal','prompt',?,10,10)`);
        assert.throws(() => writeBad.run("{}\0junk"), /Invalid ingress_inbox contract/);

        // Verify refreshed UPDATE payload trigger and refreshed INSERT/UPDATE seq triggers.
        dbRefreshed.prepare(`INSERT INTO ingress_inbox
          (source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES ('ok','a','normal','prompt','{}',10,10)`).run();
        assert.throws(
          () => dbRefreshed.prepare("UPDATE ingress_inbox SET payload_json = ? WHERE source_event_id = 'ok'").run("{}\0junk"),
          /Invalid ingress_inbox contract/,
        );
        assert.throws(
          () => dbRefreshed.prepare(`INSERT INTO ingress_inbox
            (inbox_seq,source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
            VALUES (?,'big','a','normal','prompt','{}',10,10)`).run(Number.MAX_SAFE_INTEGER + 1),
          /Invalid ingress_inbox contract/,
        );
        assert.throws(
          () => dbRefreshed.prepare("UPDATE ingress_inbox SET inbox_seq = ? WHERE source_event_id = 'ok'").run(Number.MAX_SAFE_INTEGER + 1),
          /Invalid ingress_inbox contract/,
        );

        // Simulate a legacy row containing NUL-suffixed JSON written before triggers existed.
        dbRefreshed.exec("DROP TRIGGER validate_ingress_inbox_INSERT");
        writeBad.run("{}\0junk");
      } finally {
        dbRefreshed.close();
      }

      assert.throws(() => initDataDir(root), /Existing ingress_inbox rows violate contract/);

      // Even after deleting an oversized row, a poisoned sqlite_sequence high-water mark must fail upgrade.
      const dbSeq = new DatabaseSync(paths.dbFile);
      try {
        dbSeq.exec("DELETE FROM ingress_inbox; PRAGMA ignore_check_constraints = ON; DROP TRIGGER validate_ingress_inbox_seq_INSERT;");
        dbSeq.prepare(`INSERT INTO ingress_inbox
          (inbox_seq,source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES (?,'oversized','a','normal','prompt','{}',10,10)`).run(Number.MAX_SAFE_INTEGER + 1);
      } finally {
        dbSeq.close();
      }
      assert.throws(() => initDataDir(root), /Existing ingress_inbox rows violate contract/);

      const dbSeqOnly = new DatabaseSync(paths.dbFile);
      try {
        dbSeqOnly.exec("DELETE FROM ingress_inbox;");
      } finally {
        dbSeqOnly.close();
      }
      assert.throws(() => initDataDir(root), /Existing ingress_inbox sequence exceeds safe integer range/);

      // Repairing sqlite_sequence allows upgrade to succeed and subsequent auto-inserts to work.
      const dbRepair = new DatabaseSync(paths.dbFile);
      try {
        dbRepair.exec("UPDATE sqlite_sequence SET seq = 10 WHERE name = 'ingress_inbox'");
      } finally {
        dbRepair.close();
      }
      initDataDir(root);
      const dbFinal = new DatabaseSync(paths.dbFile);
      try {
        const res = dbFinal.prepare(`INSERT INTO ingress_inbox
          (source_event_id,lane_key,priority,category,payload_json,created_at,updated_at)
          VALUES ('after-repair','a','normal','prompt','{}',10,10)`).run();
        assert.equal(res.lastInsertRowid, 11);
        // Updating a live row to MAX_SAFE_INTEGER leaves sqlite_sequence lower, but blocks next auto-insert.
        dbFinal.prepare("UPDATE ingress_inbox SET inbox_seq = ? WHERE source_event_id = 'after-repair'")
          .run(Number.MAX_SAFE_INTEGER);
      } finally {
        dbFinal.close();
      }
      assert.throws(() => initDataDir(root), /Existing ingress_inbox sequence exceeds safe integer range/);
    });
  });

  it("checks index column order, valid inserts, defaults and isolated constraint failures", () => {
    const { paths } = initDataDir(createTempDir("pa-constraints-"));
    const db = new DatabaseSync(paths.dbFile);
    try {
      const indexes = db.prepare(`SELECT tbl_name, name FROM sqlite_master
        WHERE type='index' AND name GLOB 'idx_*' ORDER BY name`).all();
      assert.deepEqual(indexes.map(({ tbl_name, name }) => [
        tbl_name, name, ...db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
          .all(name!).map((col) => col.name),
      ]), [
        ["approval_requests", "idx_approval_active_task", "task_id"],
        ["approval_requests", "idx_approval_due", "expires_at", "approval_id"],
        ["approval_requests", "idx_approval_ready", "decided_at", "approval_id"],
        ["approval_requests", "idx_approval_started", "task_id", "attempt_id"],
        ["approval_requests", "idx_approval_task_history", "task_id", "requested_at"],
        ["task_attempts", "idx_attempt_current", "card_id"],
        ["task_attempts", "idx_attempt_history", "card_id", "created_at", "attempt_id"],
        ["task_attempt_schedules", "idx_attempt_hot", "hot_until"],
        ["task_attempt_schedules", "idx_attempt_lease", "lease_until"],
        ["task_attempt_schedules", "idx_attempt_node_slots", "node_id", "slot_phase"],
        ["task_attempt_schedules", "idx_attempt_one_active", "task_id"],
        ["task_attempt_schedules", "idx_attempt_one_slot_per_card", "task_id"],
        ["task_approval_bindings", "idx_attempt_open_approval", "attempt_id"],
        ["card_route_anchors", "idx_card_anchor_target", "card_id"],
        ["card_inbox", "idx_ci_claimed_card", "card_id"],
        ["card_inbox", "idx_ci_direct_root", "ingress_seq"],
        ["card_inbox", "idx_ci_ingress", "ingress_seq", "card_seq"],
        ["card_inbox", "idx_ci_live_target", "ingress_seq", "card_id"],
        ["card_inbox", "idx_ci_open", "card_id", "card_seq"],
        ["card_inbox", "idx_ci_recovery", "lease_until"],
        ["card_inbox", "idx_ci_root_target", "ingress_seq", "card_id"],
        ["card_inbox", "idx_ci_winner", "ingress_seq"],
        ["control_turn_results", "idx_control_choice_expiry", null],
        ["control_turn_results", "idx_control_choice_id", null],
        ["control_turn_results", "idx_control_recent", "updated_at", "inbox_seq"],
        ["control_command_replays", "idx_control_replay_created", "created_at"],
        ["pending_disambiguations", "idx_disambiguation_expiry", "expires_at", "prompt_seq"],
        ["pending_disambiguations", "idx_disambiguation_scope", "scope_key", "prompt_seq"],
        ["eval_traces", "idx_eval_traces_recorded", "recorded_at"],
        ["feishu_card_bindings", "idx_feishu_action_expiry", "state", "expires_at"],
        ["feishu_thread_bindings", "idx_feishu_card_route", "scope", "card_id", "updated_at"],
        ["feishu_dedup_events", "idx_feishu_expiry", "expires_at"],
        ["feishu_dedup_events", "idx_feishu_ready", "state", "ready_at", "seq"],
        ["feishu_thread_bindings", "idx_feishu_thread", "scope", "chat_id", "thread_id"],
        ["ingress_inbox", "idx_inbox_lane_status_seq", "lane_key", "status", "inbox_seq"],
        ["ingress_inbox", "idx_inbox_pending", "priority", "inbox_seq"],
        ["ingress_inbox", "idx_inbox_processing_lane", "lane_key"],
        ["ingress_inbox", "idx_inbox_recovery", "updated_at"],
        ["mailbox_events", "idx_mailbox_events_pending", "direction", "consumed", "created_at"],
        ["route_entries", "idx_route_entries_active_task", "active_task_id"],
        ["route_entries", "idx_route_entries_session", "session_id"],
        ["routing_events", "idx_routing_events_pending", "event_seq"],
        ["routing_events", "idx_routing_events_scope", "scope_key", "event_seq"],
        ["task_ledger", "idx_task_ledger_session_status", "session_id", "status"],
        ["task_queue", "idx_task_queue_order", "priority", "ticket"],
        ["worker_receipts", "idx_worker_receipt_received", "created_at", "event_id"],
        ["worker_receipts", "idx_worker_receipt_report_due", "retry_at", "event_id"],
        ["worker_receipts", "idx_worker_receipt_unacked", "created_at", "event_id"],
        ["worker_runs", "idx_worker_run_active", "attempt_id"],
      ]);

      db.exec(`
        INSERT INTO task_ledger(task_id, session_id, node_id, engine, status, goal,
          constraints_json, workspace_ref, memory_hints_json, created_at, updated_at)
          VALUES ('t1','s1','local','pi','queued','test','["read"]','project','[]',0,0);
        INSERT INTO route_entries VALUES
          ('cli:dm:1','sticky_dm','cli','s1','worker_task','local','codex','t1',9999,0);
        INSERT INTO mailbox_events(event_id,direction,task_id,node_id,payload_json,created_at)
          VALUES ('e1','inbound','t1','local','{}',0);
        INSERT INTO eval_traces(trace_id,session_id,node_id,engine,route_mode,cache_hit_ratio,
          input_tokens,output_tokens,cache_read_tokens,cost_usd,outcome,recorded_at)
          VALUES ('tr1','s1','local','agy','fast_table',0,10,5,5,0.001,'success',0);
      `);
      assert.equal(db.prepare("SELECT artifact_refs_json FROM task_ledger").get()?.artifact_refs_json, "[]");
      assert.equal(db.prepare("SELECT consumed FROM mailbox_events").get()?.consumed, 0);
      const trace = db.prepare("SELECT * FROM eval_traces").get();
      assert.equal(trace?.hook_blocks, 0);
      assert.equal(trace?.human_steers, 0);
      assert.equal(trace?.task_id, null);
      assert.equal(db.prepare("UPDATE eval_traces SET cache_hit_ratio=1").run().changes, 1);
      for (const channel of ["web_client", "feishu", "telegram", "cli"]) {
        assert.equal(db.prepare("UPDATE route_entries SET channel=?, route_key=?").run(channel, `${channel}:dm:1`).changes, 1);
      }
      for (const [table, key] of [
        ["schema_migrations", "version"], ["nodes", "node_id"], ["route_entries", "route_key"],
        ["task_ledger", "task_id"], ["mailbox_events", "event_id"], ["eval_traces", "trace_id"],
      ] as const) {
        assert.throws(() => db.exec(`INSERT INTO ${table} SELECT * FROM ${table}`),
          { message: `UNIQUE constraint failed: ${table}.${key}` });
        if (key !== "version") {
          assert.throws(() => db.exec(`UPDATE ${table} SET ${key}=NULL`),
            { message: `Invalid ${table} contract` });
        }
      }

      // Mutate exactly one field of a known-good row per assertion. Preparing
      // outside assert.throws prevents syntax or column errors from passing.
      function reject(table: string, column: string, value: number | string | null, expected?: RegExp) {
        const statement = db.prepare(`UPDATE ${table} SET ${column}=?`);
        assert.throws(() => statement.run(value), expected ?? new RegExp(`^Error: Invalid ${table} contract$`),
          `${table}.${column} accepted ${value}`);
      }
      reject("schema_migrations", "applied_at", -1);
      reject("nodes", "status", "unknown", /CHECK constraint failed: status IN/);
      reject("nodes", "os", "other");
      reject("nodes", "engines_json", '["unknown"]');
      reject("nodes", "tags_json", "[null]");
      reject("nodes", "last_heartbeat_at", -1);
      reject("route_entries", "binding_type", "ephemeral", /CHECK constraint failed: binding_type IN/);
      reject("route_entries", "target_kind", "other", /CHECK constraint failed: target_kind IN/);
      reject("route_entries", "engine", "other", /CHECK constraint failed: engine IN/);
      reject("route_entries", "sticky_until", null, /CHECK constraint failed: binding_type !=/);
      reject("route_entries", "active_task_id", null, /CHECK constraint failed: target_kind !=/);
      assert.throws(() => db.exec("UPDATE route_entries SET channel='other',route_key='other:dm:1'"),
        /Invalid route_entries contract/);
      reject("route_entries", "route_key", "feishu:dm:1");
      reject("route_entries", "route_key", "cli:thread:1");
      reject("route_entries", "route_key", "cli:dm:  ");
      reject("route_entries", "updated_at", 10000);
      reject("route_entries", "active_task_id", "\t");
      reject("route_entries", "sticky_until", -1);
      reject("route_entries", "updated_at", "never");
      reject("route_entries", "node_id", "../node");
      db.exec("UPDATE route_entries SET target_kind='router_session', binding_type='permanent_thread', route_key='cli:reply:msg:1', active_task_id=NULL, sticky_until=NULL");
      reject("route_entries", "active_task_id", "..");
      reject("route_entries", "sticky_until", 9999);
      reject("route_entries", "updated_at", Infinity);
      reject("task_ledger", "status", "paused", /CHECK constraint failed: status IN/);
      reject("task_ledger", "engine", "other", /CHECK constraint failed: engine IN/);
      reject("task_ledger", "task_id", "unsafe/id");
      reject("task_ledger", "task_id", "CoM1.txt");
      reject("task_ledger", "node_id", "foo.");
      reject("task_ledger", "goal", "\t ");
      reject("task_ledger", "workspace_ref", "");
      reject("task_ledger", "constraints_json", "[1]");
      reject("task_ledger", "memory_hints_json", "{}");
      reject("task_ledger", "artifact_refs_json", "invalid json");
      reject("mailbox_events", "consumed", 2, /CHECK constraint failed: consumed IN/);
      reject("mailbox_events", "direction", "other", /CHECK constraint failed: direction IN/);
      reject("mailbox_events", "payload_json", "{");
      reject("eval_traces", "route_mode", "other", /CHECK constraint failed: route_mode IN/);
      reject("eval_traces", "outcome", "other", /CHECK constraint failed: outcome IN/);
      reject("eval_traces", "engine", "other", /CHECK constraint failed: engine IN/);
      for (const ratio of [-0.01, 1.01]) {
        reject("eval_traces", "cache_hit_ratio", ratio, /CHECK constraint failed: cache_hit_ratio/);
      }
      for (const column of ["input_tokens", "output_tokens", "cache_read_tokens", "hook_blocks", "human_steers"]) {
        reject("eval_traces", column, -1, new RegExp(`CHECK constraint failed: ${column}`));
        reject("eval_traces", column, 0.5);
        reject("eval_traces", column, "many");
        reject("eval_traces", column, Number.MAX_SAFE_INTEGER + 1);
      }
      reject("eval_traces", "cost_usd", -1);
      reject("eval_traces", "cost_usd", Infinity);
    } finally {
      db.close();
    }
  });
});

describe("cli", () => {
  const cliPath = fileURLToPath(new URL("./cli.js", import.meta.url));

  function runCli(envDir: string, args: string[]) {
    const capture = createTempDir("pa-cli-output-");
    const stdout = path.join(capture, "stdout");
    const stderr = path.join(capture, "stderr");
    const out = fs.openSync(stdout, "w");
    const err = fs.openSync(stderr, "w");
    try {
      const child = spawnSync(process.execPath, [cliPath, ...args], {
        env: { ...process.env, HOLT_DATA_DIR: envDir },
        stdio: ["ignore", out, err],
      });
      assert.ifError(child.error);
      assert.equal(child.signal, null);
      return {
        status: child.status,
        stdout: fs.readFileSync(stdout, "utf8"),
        stderr: fs.readFileSync(stderr, "utf8"),
      };
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
  }

  it("uses the environment and both flag forms to initialize the selected directory", () => {
    const root = createTempDir("pa-cli-");
    const env = path.join(root, "environment");
    const flag = path.join(root, "flag with spaces");
    const separate = path.join(root, "separate");
    for (const [expected, args] of [
      [flag, [`--data-dir=${flag}`]], [separate, ["--data-dir", separate]], [env, []],
    ] as const) {
      assert.equal(fs.existsSync(env), false);
      const result = runCli(env, [...args]);
      assert.equal(result.status, 0, result.stderr);
      const parsed = JSON.parse(result.stdout) as InitDataResult;
      assert.equal(parsed.paths.rootDir, expected);
      assert.equal(parsed.walMode, "wal");
      assert.equal(parsed.tables.length, 29);
      assert.equal(parsed.dbInitialized, true);
      assert.ok(fs.statSync(path.join(expected, "holt.sqlite")).isFile());
      assert.ok(fs.statSync(path.join(expected, "skills", "personal")).isDirectory());
    }
  });

  it("rejects missing or blank values before creating the fallback directory", () => {
    const env = path.join(createTempDir("pa-cli-invalid-"), "fallback");
    for (const args of [["--data-dir"], ["--data-dir", "   "], ["--data-dir="], ["--data-dir", "--other"]]) {
      const result = runCli(env, args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Error: Missing value for --data-dir/);
      assert.equal(result.stdout, "");
      assert.equal(fs.existsSync(env), false);
    }
  });
});
