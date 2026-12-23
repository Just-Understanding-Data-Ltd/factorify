/** The kinds of file that work is made as. Whoever writes a factory, the worker and the control plane call them by the same media types. */

/** What names a media type: `kind/format`, in small letters. */
export const MEDIA_TYPE = /^[a-z0-9][\w.+-]{0,63}\/[a-z0-9][\w.+-]{0,127}$/;

/** How the names of files of each type end, the usual way first. */
const ENDINGS = {
  "video/mp4": ["mp4"],
  "video/webm": ["webm"],
  "video/quicktime": ["mov"],
  "audio/mpeg": ["mp3"],
  "audio/wav": ["wav"],
  "audio/mp4": ["m4a"],
  "audio/ogg": ["ogg"],
  "audio/flac": ["flac"],
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
  "image/gif": ["gif"],
  "image/svg+xml": ["svg"],
  "text/markdown": ["md"],
  "text/plain": ["txt"],
  "text/html": ["html", "htm"],
  "text/csv": ["csv"],
  "application/json": ["json"],
  "application/xml": ["xml"],
  "application/yaml": ["yaml", "yml"],
  "application/pdf": ["pdf"],
  "application/epub+zip": ["epub"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
  "application/zip": ["zip"],
  "model/gltf-binary": ["glb"],
  "model/stl": ["stl"],
} as const;

export type CommonFileType = keyof typeof ENDINGS;

const TYPES = new Map<string, string>(Object.entries(ENDINGS).flatMap(([type, endings]) => endings.map((ending) => [ending, type])));

/** What a file's name says it is. */
export const mimeTypeOf = (name: string): string => TYPES.get(/\.(\w+)$/.exec(name)?.[1]?.toLowerCase() ?? "") ?? "application/octet-stream";

/** The file that the text of a factory's workflow is kept in: of the type the factory makes, when that is written as text, and else Markdown. */
export const textFileOf = (outputType: string): { readonly mimeType: string; readonly ending: string } => {
  const [, dataFormat] = /[/+](json|xml|yaml)$/.exec(outputType) ?? [];
  const mimeType = outputType.startsWith("text/") || dataFormat !== undefined ? outputType : "text/markdown";
  const [, ending] = Object.entries(ENDINGS).find(([type]) => type === mimeType) ?? [];
  return { mimeType, ending: ending?.[0] ?? dataFormat ?? "txt" };
};
