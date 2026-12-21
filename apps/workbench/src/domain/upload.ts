/**
 * Request shape for a run attachment upload. The file name travels only in the URL-encoded
 * query: HTTP header values must be Latin-1, so a name such as a macOS screenshot's (U+202F
 * before AM/PM), CJK or emoji made fetch throw before anything was sent.
 */
export const attachmentUploadRequest = (
  runId: string,
  file: { readonly name: string; readonly type: string },
): { readonly path: string; readonly headers: Readonly<Record<string, string>> } => ({
  path: `/v1/runs/${encodeURIComponent(runId)}/attachments?filename=${encodeURIComponent(file.name)}`,
  headers: { "Content-Type": file.type || "application/octet-stream" },
});
