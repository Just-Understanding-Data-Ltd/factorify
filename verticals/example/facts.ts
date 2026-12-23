import { Schema } from "effect";

/** What the researcher finds. The workflow asks for it and the review page shows it, so it is in a file that both a worker and a browser can load. */
export const Facts = Schema.Struct({ facts: Schema.Array(Schema.String) });
