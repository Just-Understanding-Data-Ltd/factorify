/**
 * A run id is used as a folder name, an R2 key segment and a URL path segment, so it must
 * start with a letter or digit: "." and ".." would resolve to the parent folder or key prefix,
 * and a leading "-" reads as a flag.
 */
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;

export const SAFE_RUN_ID_RULE = "1-96 letters, digits, '.', '_' or '-', starting with a letter or digit";

export const isSafeRunId = (id: string): boolean => SAFE_RUN_ID_RE.test(id);
