/** The settings and tokens of a service that Factorify installs: in a file that only its owner can read, and never in the service's own. */
import { join } from "node:path";
import { Effect } from "effect";
import { refuse } from "../commands/command";
import { writeFile } from "./files";
import type { Machine } from "./machine";
import type { Role, Settings } from "./processes";

const SHARED = [
  "FACTORIFY_WORKER_TOKEN",
  "FACTORIFY_ARTIFACTS_ROOT",
  "FACTORIFY_CONFIG_PATH",
  "FACTORIFY_VERTICALS_DIR",
  "R2_ACCOUNT_ID",
  "R2_BUCKET",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
];

/** What each reads from its environment, as docs/SETTINGS.md explains. */
export const SETTINGS: Readonly<Record<Role, ReadonlyArray<string>>> = {
  "control-plane": [
    "FACTORIFY_BIND_HOST",
    "FACTORIFY_PORT",
    "FACTORIFY_ALLOWED_HOSTS",
    "FACTORIFY_SQLITE_PATH",
    "FACTORIFY_OPERATOR_TOKEN",
    "FACTORIFY_SECRETS_KEY",
    "FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES",
    "RESEND_API_KEY",
    ...SHARED,
  ],
  worker: ["FACTORIFY_CONTROL_PLANE_URL", "FACTORIFY_QUEUES", "FACTORIFY_WORKER_NAME", "FACTORIFY_WORKER_ID", "FACTORIFY_HOST_SLUG", "FACTORIFY_BLOCKED_MS", "FACTORIFY_MACHINE_DIR", "ELEVENLABS_API_KEY", ...SHARED],
};

export const envFileOf = ({ home }: Machine, role: Role, name: string | undefined): string =>
  join(home, ".config/factorify", `${role}${name === undefined ? "" : `-${name}`}.env`);

/** A value as Node reads it back from an env file. Undefined when no quotes are left to put around it. */
const written = (value: string): string | undefined => {
  if (/^[\w@%+=:,./~-]*$/.test(value)) return value;
  const quote = ["'", "`", '"'].find((one) => !value.includes(one));
  return quote && `${quote}${value}${quote}`;
};

/** Writes a new file with these settings. One that is there stays as it is. */
export const writeEnvFile = Effect.fnUntraced(function* (path: string, comment: string, settings: Settings) {
  const lines = [comment];
  for (const [name, value = ""] of Object.entries(settings)) {
    const text = written(value);
    if (text === undefined) return yield* refuse(`${name} has every kind of quotes in it, which no such file can hold.`);
    lines.push(`${name}=${text}`);
  }
  yield* writeFile(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
});
