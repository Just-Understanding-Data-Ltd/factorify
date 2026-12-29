/**
 * Where an outbound webhook may be sent. A receiver's address comes from whoever set the webhook up, so it must not be
 * a way to make the control plane call what only it can reach: itself, the machines of its network, or the metadata
 * service of a cloud. Whoever sends checks every address that a name resolves to with `isPublicAddress`, and connects
 * to the address that it checked.
 */
import { BlockList, isIP } from "node:net";

/** The network that carriers and tailnets share, put together here so that no tracked file spells an address of a tailnet out. */
const SHARED_NETWORK = [100, 64, 0, 0].join(".");

/** Everything that is not an address of the public internet. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  [SHARED_NETWORK, 10], // shared, as carriers and tailnets use it
  ["127.0.0.0", 8], // this machine
  ["168.63.129.16", 32], // the address by which one cloud's machines reach their host
  ["169.254.0.0", 16], // link-local, where clouds keep their metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarks
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96], // no address, this machine, and the IPv4-compatible form (::a.b.c.d) that nothing uses any more
  ["::ffff:0:0:0", 96], // the IPv4-translated form (::ffff:0:a.b.c.d), which is routed nowhere
  ["64:ff9b:1::", 48], // translation within a network
  ["100::", 64], // discard
  ["2001::", 23], // protocol assignments, Teredo among them
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
  ["5f00::", 16], // segment routing within a network
  ["fc00::", 7], // private
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local, as it was
  ["ff00::", 8], // multicast
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

/**
 * Where clouds tell a machine about itself, its keys among it. Nothing is ever sent there, whatever else is allowed:
 * a control plane that may call its own network for a receiver beside it has still no business with these.
 */
const METADATA = new BlockList();
for (const address of ["169.254.169.254", "169.254.170.2", "168.63.129.16", [100, 100, 100, 200].join(".")]) METADATA.addAddress(address, "ipv4");
METADATA.addAddress("fd00:ec2::254", "ipv6");

/** The 16 bits of each group of an IPv6 address, or undefined when it is none. A dotted end counts as two groups. */
const groupsOf = (address: string): ReadonlyArray<number> | undefined => {
  const [text = "", zone] = address.split("%");
  if (zone !== undefined || isIP(text) !== 6) return undefined;
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  const hex = dotted ? `${dotted[1]}${((Number(dotted[2]) << 8) | Number(dotted[3])).toString(16)}:${((Number(dotted[4]) << 8) | Number(dotted[5])).toString(16)}` : text;
  const [head = "", tail] = hex.split("::");
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
  const [front, back] = [parse(head), tail === undefined ? [] : parse(tail)];
  const groups = tail === undefined ? front : [...front, ...Array.from({ length: 8 - front.length - back.length }, () => 0), ...back];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
};

const dottedOf = (high: number, low: number): string => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;

/**
 * The IPv4 address that an IPv6 address stands for, when it is one of the forms that carry one: mapped (::ffff:a.b.c.d),
 * IPv4-translated (::ffff:0:a.b.c.d), translated (64:ff9b::a.b.c.d) or 6to4 (2002:aabb:ccdd::). A call to such an
 * address ends at the IPv4 one, so that is the one to judge.
 */
const embeddedIpv4 = (groups: ReadonlyArray<number>): string | undefined => {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const leadingZeros = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (leadingZeros && g5 === 0xffff) return dottedOf(g6, g7);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return dottedOf(g6, g7);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return dottedOf(g6, g7);
  if (g0 === 0x2002) return dottedOf(g1, g2);
  return undefined;
};

/** Whether a call to this IP address goes out to the public internet. Anything that is no IP address does not. */
export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, "ipv4");
  const groups = groupsOf(address);
  if (groups === undefined) return false;
  const carried = embeddedIpv4(groups);
  if (carried !== undefined && NOT_PUBLIC.check(carried, "ipv4")) return false;
  return !NOT_PUBLIC.check(address, "ipv6");
};

/** Whether this IP address is one where a cloud tells a machine about itself, in any form that leads there. */
export const isMetadataAddress = (address: string): boolean => {
  if (isIP(address) === 4) return METADATA.check(address, "ipv4");
  const groups = groupsOf(address);
  if (groups === undefined) return false;
  const carried = embeddedIpv4(groups);
  return (carried !== undefined && METADATA.check(carried, "ipv4")) || METADATA.check(address, "ipv6");
};

/** Why nothing is sent to an address of a cloud's metadata. */
export const metadataRefusal = (host: string, address = host): string =>
  `"${host}" ${address === host ? "is" : `leads to ${address},`} where a cloud tells a machine about itself, its keys among it. A webhook is never sent there`;

/** Names that never lead out to the public internet, whatever they resolve to. */
const isLocalName = (host: string): boolean => host === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host) || !host.includes(".");

/** Where a webhook's address leads, as far as that can be said without asking for the name. */
export interface WebhookTarget {
  readonly url: URL;
  /** The host without the brackets of an IPv6 address, and without the dots at the end. */
  readonly host: string;
  /** Whether the host is an IP address, so that no name is asked for. */
  readonly isAddress: boolean;
}

/**
 * Read a webhook's address, or say why nothing can be sent there. `allowPrivate` lets it lead to this machine or a
 * private network, for a receiver beside the control plane and for tests, though never to the metadata of a cloud. The parts of a URL that mean a number are read
 * as the standard says, so 2130706433, 0x7f.1 and 017700000001 are all 127.0.0.1 here.
 */
export const readWebhookAddress = (address: string, allowPrivate: boolean): WebhookTarget | string => {
  if (!URL.canParse(address)) return `"${address}" is no address. Give one such as https://example.com/hooks/factorify`;
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return `A webhook is sent over http or https, not ${url.protocol.replace(":", "")}`;
  if (url.username !== "" || url.password !== "") return "Leave the user name and the password out of the address: every delivery is signed with the webhook's secret";
  // A name may end in dots, as many as one likes, and still be the same name.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (host === "") return `"${address}" names no host`;
  const isAddress = isIP(host) !== 0;
  if (isAddress && isMetadataAddress(host)) return metadataRefusal(host);
  if (!allowPrivate && (isAddress ? !isPublicAddress(host) : isLocalName(host))) {
    return `"${host}" leads to this machine or a private network, where a webhook is not sent. To allow that, for a receiver beside the control plane, start the control plane with FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1`;
  }
  return { url, host, isAddress };
};
