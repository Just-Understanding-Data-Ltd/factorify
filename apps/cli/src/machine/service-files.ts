/** The files that make launchd or systemd keep Factorify running. They hold no settings: those are in an env file. */
import { Option, Schema } from "effect";
import type { Role } from "./processes";

/** What a file of ours says of itself in a comment, so that it is known again. */
const Marker = Schema.Struct({
  role: Schema.Literals(["control-plane", "worker"]),
  /** The checkout that it runs from. */
  checkout: Schema.String,
  /** Where its settings and tokens are. */
  envFile: Schema.String,
});

export interface InstalledService extends Schema.Schema.Type<typeof Marker> {
  /** The Node that runs it. */
  readonly node: string;
  /** Where its tools and agents are found. Both launchd and systemd give a service next to none. */
  readonly path: string;
}

const MARK = "Written by factorify install";
const encodeMarker = Schema.encodeSync(Schema.fromJsonString(Marker));
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Marker));

const markerOf = ({ role, checkout, envFile }: typeof Marker.Type): string =>
  // An XML comment may not hold two dashes in a row.
  `${MARK} ${encodeMarker({ role, checkout, envFile }).replaceAll("--", "-\\u002d")}`;

/** What a service file of ours says, or undefined for any other. */
export const readServiceFile = (text: string): typeof Marker.Type | undefined =>
  Option.getOrUndefined(decodeMarker(new RegExp(`${MARK} (\\{.*\\})`).exec(text)?.[1]));

const SCRIPT: Readonly<Record<Role, ReadonlyArray<string>>> = {
  "control-plane": ["apps/control-plane/src/index.ts"],
  worker: ["apps/cli/src/factorify-cli.ts", "worker", "start"],
};

const argsOf = ({ envFile, role }: typeof Marker.Type): ReadonlyArray<string> => [`--env-file=${envFile}`, "--import", "tsx", ...SCRIPT[role]];

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * `log` is the file that gets what it prints.
 * ProcessType: otherwise macOS slows down the processor and the disk for whatever a worker starts.
 */
export const launchdFile = (id: string, service: InstalledService, log: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${markerOf(service)} -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(id)}</string>
  <key>ProgramArguments</key>
  <array>
${[service.node, ...argsOf(service)].map((part) => `    <string>${xml(part)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(service.checkout)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(service.path)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ExitTimeOut</key>
  <integer>20</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;

/** One word of a systemd setting: in quotes when it needs them, and with nothing in it that systemd would fill in. */
const word = (text: string): string => {
  const plain = text.replaceAll("%", "%%");
  return /^[\w@%+=:,./-]+$/.test(plain) ? plain : `"${plain.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
};

/** One word of a command, where a dollar sign would stand for a variable as well. */
const argument = (text: string): string => word(text.replaceAll("$", "$$$$"));

/** `path` and `node` are words of a systemd setting already. KillMode: otherwise systemd stops the agents with the worker, and their steps fail. */
const unitOf = (ours: typeof Marker.Type, path: string, node: string): string =>
  `# ${markerOf(ours)}
[Unit]
Description=Factorify ${ours.role}

[Service]
WorkingDirectory=${ours.checkout.replaceAll("%", "%%")}
Environment=${path}
ExecStart=${[node, ...argsOf(ours).map(argument)].join(" ")}
Restart=always
RestartSec=10
KillMode=mixed

[Install]
WantedBy=default.target
`;

export const systemdFile = (service: InstalledService): string => unitOf(service, word(`PATH=${service.path}`), argument(service.node));

/** What to write in place of a unit from before KillMode was in it. Undefined when there is nothing to renew, or somebody changed it. */
export const renewedUnit = (text: string): string | undefined => {
  const ours = readServiceFile(text);
  const [, path, node] = /^Environment=(.*)\nExecStart=("(?:[^"\\]|\\.)*"|\S+) /m.exec(text) ?? [];
  if (ours === undefined || path === undefined || node === undefined) return undefined;
  const unit = unitOf(ours, path, node);
  return text === unit.replace("KillMode=mixed\n", "") ? unit : undefined;
};
