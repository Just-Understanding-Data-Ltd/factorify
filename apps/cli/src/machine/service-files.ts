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
  /** Where launchd puts what it prints. systemd has its journal. */
  readonly log: string;
}

const MARK = "Written by factorify install";
const encodeMarker = Schema.encodeSync(Schema.fromJsonString(Marker));
const decodeMarker = Schema.decodeUnknownOption(Schema.fromJsonString(Marker));

const markerOf = ({ role, checkout, envFile }: InstalledService): string =>
  // An XML comment may not hold two dashes in a row.
  `${MARK} ${encodeMarker({ role, checkout, envFile }).replaceAll("--", "-\\u002d")}`;

/** What a service file of ours says, or undefined for any other. */
export const readServiceFile = (text: string): typeof Marker.Type | undefined =>
  Option.getOrUndefined(decodeMarker(new RegExp(`${MARK} (\\{.*\\})`).exec(text)?.[1]));

const SCRIPT: Readonly<Record<Role, ReadonlyArray<string>>> = {
  "control-plane": ["apps/control-plane/src/index.ts"],
  worker: ["apps/cli/src/factorify-cli.ts", "worker", "start"],
};

const commandOf = ({ node, envFile, role }: InstalledService): ReadonlyArray<string> => [node, `--env-file=${envFile}`, "--import", "tsx", ...SCRIPT[role]];

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** ProcessType: otherwise macOS slows down the processor and the disk for whatever a worker starts. */
const launchdFile = (id: string, service: InstalledService): string =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${markerOf(service)} -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(id)}</string>
  <key>ProgramArguments</key>
  <array>
${commandOf(service).map((part) => `    <string>${xml(part)}</string>`).join("\n")}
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
  <string>${xml(service.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(service.log)}</string>
</dict>
</plist>
`;

/** One word of a systemd setting: in quotes when it needs them, and with nothing in it that systemd would fill in. */
const word = (text: string): string => {
  const plain = text.replaceAll("%", "%%");
  return /^[\w@%+=:,./-]+$/.test(plain) ? plain : `"${plain.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
};

const systemdFile = (service: InstalledService): string =>
  `# ${markerOf(service)}
[Unit]
Description=Factorify ${service.role}

[Service]
WorkingDirectory=${service.checkout.replaceAll("%", "%%")}
Environment=${word(`PATH=${service.path}`)}
ExecStart=${commandOf(service).map((part) => word(part.replaceAll("$", "$$$$"))).join(" ")}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;

export const serviceFile = (platform: string, id: string, service: InstalledService): string => (platform === "darwin" ? launchdFile(id, service) : systemdFile(service));
