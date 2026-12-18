/** Masked secret match metadata returned by `scanSecrets`. */
export interface SecretFinding {
  rule: string;
  matchPreview: string;
  index: number;
}

/** Redaction outcome returned by `redactSecrets`. */
export interface RedactSecretsResult {
  redacted: string;
  findingsCount: number;
  rulesTriggered: string[];
}

interface SecretSpan {
  rule: string;
  index: number;
  replaceStart: number;
  replaceEnd: number;
  rawSecret: string;
}

// Earlier rules win ties for the same value. matchAll clones the global regexes.
const SIMPLE_VENDOR_RULES = [
  ["anthropic_api_key", /(?<![\w-])sk-ant-[\w-]{16,}(?![\w-])/g],
  ["openai_api_key", /(?<![\w-])sk-(?!ant-)[\w-]{20,}(?![\w-])/g],
  ["github_pat", /(?<!\w)github_pat_\w{20,}(?!\w)/g],
  ["github_token", /(?<!\w)gh[pousr]_[A-Za-z0-9]{20,}(?!\w)/g],
  ["aws_access_key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g],
  ["slack_token", /(?<![\w-])xox[bpars]-[0-9A-Za-z-]{16,}(?![\w-])/g],
  ["google_api_key", /(?<![\w-])AIza[\w-]{35}(?![\w-])/g],
  ["telegram_bot_token", /(?:(?<![\w:])|(?<=\/bot))\d{8,12}:[\w-]{30,}(?![\w-])/g],
  ["feishu_webhook", /(?<=https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/)[\w-]{16,}/gi],
] as const;

const REPEATED_PLACEHOLDER_RE = /^([xX*._-])\1+$/;
const ENV_IGNORED_LITERALS = new Set(["undefined", "null", "true", "false"]);

function maskPreview(raw: string): string {
  if (raw.length > 10) {
    return `${raw.slice(0, 4)}***${raw.slice(-4)}`;
  }
  return "***";
}

function shouldSkipEnvValue(value: string): boolean {
  return !value.trim() ||
    /^(?:\$\w+|\$\{\w+\}|%\w+%|<[^<>]+>|\$?\[REDACTED:\w+\])$/.test(value) ||
    /^(?:process\.env|import\.meta\.env)(?:\.\w+|\[['"]\w+['"]\])$/.test(value) ||
    ENV_IGNORED_LITERALS.has(value.toLowerCase()) ||
    REPEATED_PLACEHOLDER_RE.test(value);
}

function collectCandidateSpans(text: string): SecretSpan[] {
  const candidates: SecretSpan[] = [];
  function add(rule: string, index: number, rawSecret: string, quoteLength = 0) {
    candidates.push({
      rule, index, rawSecret,
      replaceStart: index - quoteLength,
      replaceEnd: index + rawSecret.length + quoteLength,
    });
  }

  // Pair labels in one pass. Repeated unclosed headers must not rescan the tail.
  const markers = /-----(BEGIN|END) ((?:[A-Z0-9 ]{1,48} )?PRIVATE KEY)-----/g;
  let header: RegExpExecArray | undefined;
  for (const marker of text.matchAll(markers)) {
    if (marker[1] === "BEGIN") {
      header = marker;
    } else if (header && header[2] === marker[2]) {
      add("pem_private_key", header.index, text.slice(header.index, marker.index + marker[0].length));
      header = undefined;
    }
  }

  for (const [rule, regex] of SIMPLE_VENDOR_RULES) {
    for (const match of text.matchAll(regex)) add(rule, match.index, match[0]);
  }

  const bearer = /(?<!\w)Bearer[ \t]+([\w.~+\/=-]{16,})/gi;
  for (const match of text.matchAll(bearer)) {
    const raw = match[1]!;
    const token = raw.replace(/\.$/, "");
    if (token.length >= 16 && !shouldSkipEnvValue(token)) {
      add("bearer_token", match.index + match[0].length - raw.length, token);
    }
  }

  // Require field context for opaque Feishu values. App IDs and ordinary
  // a-/t-/u- identifiers alone are not credentials.
  const feishu = /(?<!\w)["']?(?:(?:feishu|lark)_?)?(?:app_?secret|encrypt_?key|verification_?token|(?:app|tenant|user)_?access_?token)["']?[ \t]*[:=](?!=)[ \t]*["']?([\w.+\/=-]{8,})/gi;
  for (const match of text.matchAll(feishu)) {
    const value = match[1]!;
    if (!shouldSkipEnvValue(value) && !/^(?:process\.env|import\.meta\.env)$/.test(value)) {
      add("feishu_secret", match.index + match[0].length - value.length, value);
    }
  }

  // Keep whitespace horizontal, and stop unquoted values at shell/query
  // separators. Quoted values may contain spaces, # and escaped quotes.
  const env = /(?<!\w)(?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|SECRET_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY|ACCESS_KEY|ENCRYPT_KEY)[ \t]*=(?!=)[ \t]*((?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s"'`#;,&|])+)/g;
  for (const match of text.matchAll(env)) {
    const literal = match[1]!;
    const quoted = (literal.startsWith('"') || literal.startsWith("'")) && literal.at(-1) === literal[0];
    const value = quoted ? literal.slice(1, -1) : literal;
    if (value.length < 8 || shouldSkipEnvValue(value)) continue;
    if (!quoted && (shouldSkipEnvValue(value.replace(/(?<![.)])[.)]+$/, "")) ||
        /^[\w$.]+\(\)$/.test(value))) continue;
    const offset = match.index + match[0].length - literal.length;
    add("env_secret", offset + Number(quoted), value, Number(quoted));
  }

  return candidates;
}

function resolveNonOverlappingSpans(candidates: SecretSpan[]): SecretSpan[] {
  // Prefer the widest value, then the more specific rule for identical
  // values (ignoring env quotes). Merge partial overlaps to avoid leaks.
  candidates.sort((a, b) => a.index - b.index || b.rawSecret.length - a.rawSecret.length);
  const accepted: SecretSpan[] = [];
  for (const span of candidates) {
    const previous = accepted.at(-1);
    if (!previous || span.replaceStart >= previous.replaceEnd) {
      accepted.push(span);
    } else if (span.index + span.rawSecret.length > previous.replaceEnd) {
      previous.replaceEnd = span.replaceEnd;
    }
  }
  return accepted;
}

/** Scans text for secrets and returns masked findings ordered by index. */
export function scanSecrets(text: string): SecretFinding[] {
  const spans = resolveNonOverlappingSpans(collectCandidateSpans(text));
  return spans.map((span) => ({
    rule: span.rule,
    matchPreview: maskPreview(span.rawSecret),
    index: span.index,
  }));
}

/** Returns true if any secret pattern matches the input text. */
export function containsSecret(text: string): boolean {
  return collectCandidateSpans(text).length > 0;
}

/** Redacts all detected secrets from text and reports triggered rules. */
export function redactSecrets(text: string): RedactSecretsResult {
  const spans = resolveNonOverlappingSpans(collectCandidateSpans(text));
  if (spans.length === 0) {
    return {
      redacted: text,
      findingsCount: 0,
      rulesTriggered: [],
    };
  }

  let cursor = 0;
  let redacted = "";
  const rulesSeen = new Set<string>();

  for (const span of spans) {
    redacted += text.slice(cursor, span.replaceStart);
    redacted += `[REDACTED:${span.rule}]`;
    cursor = span.replaceEnd;
    rulesSeen.add(span.rule);
  }
  redacted += text.slice(cursor);

  return {
    redacted,
    findingsCount: spans.length,
    rulesTriggered: [...rulesSeen],
  };
}
