/** What a run was asked for, what it made of that, and what was said about it. */
import { Option, Schema } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { type Annotation, ArtifactSchema, type Remarks, type ReviewFile, type ReviewStep, type ReviewSubject } from "../protocol";
import { Section } from "./controls";
import { Attached } from "./attachments";
import { FileLink, sizeOf, storedName } from "./media";

const artifactIn = Schema.decodeUnknownOption(ArtifactSchema);

/** Whether anything is filled in: a score of null, an empty text or list, and an unticked box are not. */
export const isFilledIn = (value: Schema.Json | Remarks | undefined): boolean =>
  typeof value === "object" && value !== null ? Object.values(value).some(isFilledIn) : value !== null && value !== undefined && value !== "" && value !== false;

/** What a reviewer said, with nothing in it that they left empty. */
export const remarksOf = (
  said: { readonly note: string; readonly tags: ReadonlyArray<string> },
  data: Remarks["data"],
  attachments: NonNullable<Remarks["attachments"]> = [],
): Remarks => {
  const note = said.note.trim();
  return { ...(note ? { note } : {}), ...(said.tags.length > 0 ? { tags: said.tags } : {}), ...(data ? { data } : {}), ...(attachments.length > 0 ? { attachments } : {}) };
};

/** The address of a file on some machine or in storage, which nobody can open as it is. */
const STORED = /^(?!https?:)\w+:\/\/\S/;

/** A file by its name: a link to it when it is among `files`. Where another one is kept is nobody's business. */
const FileNamed = <M>(h: Html.H<M>, uri: string, bytes: number | null, files: ReadonlyArray<ReviewFile>) => {
  const file = files.find(({ name }) => uri.endsWith(`/${name}`));
  if (file) return FileLink(h, file);
  return h.span.class("break-words").children(storedName(uri), bytes !== null && h.span.class("text-xs text-muted-foreground").children(` ${sizeOf(bytes)}`));
};

/** Any value, to read: text, a list, or names with what they hold. A file is told by its name, and is a link when it is among `files`. */
export const Value = <M>(h: Html.H<M>, value: Schema.Json, files: ReadonlyArray<ReviewFile> = []): View.Content<M> => {
  if (typeof value === "string" && STORED.test(value)) return FileNamed(h, value, null, files);
  if (value === null || typeof value !== "object") return h.span.class("whitespace-pre-wrap break-words").children(value === null ? "-" : String(value));
  const items = Object.values(value);
  if (items.length === 0) return h.span.class("text-muted-foreground").children("none");
  if (Array.isArray(value)) return h.ul.class("list-disc space-y-1 pl-4").children(items.map((item, index) => h.li.key(`${index}`).children(Value(h, item, files))));
  const artifact = artifactIn(value);
  if (Option.isSome(artifact)) return FileNamed(h, artifact.value.uri, artifact.value.bytes, files);
  return h.dl.class("space-y-1").children(
    Object.entries(value).map(([name, item]) =>
      h.div.key(name).class("flex flex-wrap gap-x-2").children(h.dt.class("text-muted-foreground").children(name), h.dd.class("min-w-0").children(Value(h, item, files))),
    ),
  );
};

/** What a step made, read with its schema; null when the step has not finished or made something else. */
export const stepValue = <A>({ steps }: Pick<ReviewSubject, "steps">, name: string, schema: Schema.Decoder<A>): A | null =>
  Option.getOrNull(Option.flatMap(Option.fromNullishOr(steps.find((step) => step.name === name)), ({ value }) => Schema.decodeUnknownOption(schema)(value)));

/**
 * The page's own fields as they were last saved without deciding, to carry on with; null when an answer was
 * given since, or they do not fit the schema. For a page's `init`.
 */
export const savedFields = <A>({ annotations: [last] }: Pick<ReviewSubject, "annotations">, schema: Schema.Decoder<A>): A | null =>
  last?.verdict === "note" ? Option.getOrNull(Schema.decodeUnknownOption(schema)(last.data)) : null;

/** Every score the run was given, with how each criterion did. */
export const Scores = <M>(h: Html.H<M>, steps: ReadonlyArray<ReviewStep>) => {
  const judged = steps.filter(({ score }) => score !== null);
  if (judged.length === 0) return null;
  return Section(h, "Scores").children(
    judged.map(({ name, score, blockers, criteria }) =>
      h.div.key(name).class("space-y-1").children(
        h.p.children(`${name}: ${score}/100${blockers ? `, ${blockers} must be fixed` : ""}`),
        criteria.length > 0 &&
          h.ul.class("space-y-1 pl-4").children(
            criteria.map(({ id, score: points, passed, evidence }) =>
              h.li.key(id).class(passed ? "text-muted-foreground" : "text-rose-400").children(`${id}: ${points}${passed ? "" : " (not passed)"}${evidence ? `. ${evidence}` : ""}`),
            ),
          ),
      ),
    ),
  );
};

/** Each step, closed until it is pressed, with what it made. */
export const Steps = <M>(h: Html.H<M>, { files, steps }: Pick<ReviewSubject, "files" | "steps">) =>
  steps.length > 0 &&
  Section(h, "Steps").children(
    steps.map(({ name, value, error }) =>
      h.details.key(name).children(
        h.summary.class("cursor-pointer").children(error ? `${name} (failed)` : name),
        h.div.class("max-h-96 overflow-y-auto p-2").children(error ? error.message : Value(h, value, files)),
      ),
    ),
  );

const VERDICTS: Readonly<Record<Annotation["verdict"], string>> = {
  good: "Approved",
  bad: "Rejected",
  rewind: "Sent back",
  note: "Note",
  better: "Better than another",
  worse: "Worse than another",
  same: "No different from another",
};

/** What people said about the run before, newest first. */
export const Earlier = <M>(h: Html.H<M>, annotations: ReadonlyArray<Annotation>) =>
  annotations.length > 0 &&
  Section(h, "Said before").children(
    annotations.map(({ id, verdict, reviewer, note, tags, data, attachments, createdAt }) =>
      h.article.key(id).class("space-y-1").children(
        h.p.children(h.strong.children(VERDICTS[verdict]), ` by ${reviewer}, `, h.time.attr("datetime", createdAt).children(new Date(createdAt).toLocaleString())),
        note !== null && h.p.class("whitespace-pre-wrap break-words").children(note),
        tags.length > 0 && h.p.class("text-muted-foreground").children(tags.join(", ")),
        isFilledIn(data) && Value(h, Object.fromEntries(Object.entries(data).filter(([, value]) => isFilledIn(value)))),
        attachments.length > 0 && Attached(h, attachments),
      ),
    ),
  );
