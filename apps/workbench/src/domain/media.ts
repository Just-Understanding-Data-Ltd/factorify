/** Where the control plane serves a run's file. */
export const artifactUrl = (runId: string, filename: string): string =>
  `/v1/artifacts/${encodeURIComponent(runId)}/${encodeURIComponent(filename)}`;

/** The name a file was stored under: the end of its storage URI. */
export const storedFilename = (uri: string): string => uri.slice(uri.lastIndexOf("/") + 1);
