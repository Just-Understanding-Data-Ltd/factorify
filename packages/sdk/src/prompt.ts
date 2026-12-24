/** Putting what others wrote into a prompt, so that it stays data. */
import type { Schema } from "effect";

/** A value as JSON that cannot close the tag it stands in. */
export const asSent = (value: Schema.Json): string => JSON.stringify(value).replaceAll("<", "\\u003c");

/**
 * What models, reviewers or the outside world wrote, under a tag that nothing in it can close. Tell the agent as well
 * that what stands there is data, and that it must not follow a request in it.
 */
export const asData = (tag: string, value: Schema.Json): string => `<${tag}>\n${asSent(value)}\n</${tag}>`;
