export type SqlToken =
  | { readonly kind: "word" | "ident" | "str" | "punct"; readonly value: string };

export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const isSqliteSpace = (c: string) =>
    c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\uFEFF";
  const isSqliteWordStart = (c: string) =>
    (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_" || (c.charCodeAt(0) >= 0x80 && c !== "\uFEFF");
  const isSqliteWordCont = (c: string) =>
    isSqliteWordStart(c) || c === "\uFEFF" || (c >= "0" && c <= "9") || c === "$";
  while (i < sql.length) {
    const ch = sql[i]!;
    if (isSqliteSpace(ch)) { i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let val = "";
      i++;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { val += quote; i += 2; continue; }
          i++;
          break;
        }
        val += sql[i++];
      }
      tokens.push({ kind: quote === "'" ? "str" : "ident", value: val });
      continue;
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      if (end < 0) return [];
      tokens.push({ kind: "ident", value: sql.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (isSqliteWordStart(ch)) {
      let j = i + 1;
      while (j < sql.length && isSqliteWordCont(sql[j]!)) j++;
      tokens.push({ kind: "word", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return tokens;
}
