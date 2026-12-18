export { resolveDataPaths, type HoltDataPaths } from "./paths.js";
export {
  scanSecrets,
  containsSecret,
  redactSecrets,
  type SecretFinding,
  type RedactSecretsResult,
} from "./secret-guard.js";
export { initDataDir, type InitDataResult } from "./init-data.js";
