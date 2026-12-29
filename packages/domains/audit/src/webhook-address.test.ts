import { describe, expect, it } from "@effect/vitest";
import { isMetadataAddress, isPublicAddress, readWebhookAddress } from "./webhook-address";

/** An address of the network that carriers and tailnets share, put together so that this file spells none of a tailnet out. */
const shared = (second: number, third: number, fourth: number): string => [100, second, third, fourth].join(".");

describe("an address of the public internet", () => {
  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "100.63.255.255",
    "100.128.0.1",
    "169.253.1.1",
    "192.167.1.1",
    "223.255.255.254",
    "2606:4700:4700::1111",
    "2a00:1450:4001:81b::200e",
    // An IPv4 address of the public internet, written as IPv6.
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    "64:ff9b::8.8.8.8",
    "2002:808:808::1",
  ])("is %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    // This machine.
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "0.1.2.3",
    "::1",
    "::",
    // Private networks.
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.10",
    "fc00::1",
    "fd12:3456:789a::1",
    // Carriers and tailnets.
    shared(64, 0, 1),
    shared(127, 255, 255),
    // Link-local, where clouds keep the metadata of a machine.
    "169.254.169.254",
    "169.254.0.1",
    "fe80::1",
    "fe80::a9fe:a9fe",
    "fec0::1",
    // Kept for other uses.
    "192.0.0.8",
    "192.0.2.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "ff02::1",
    "2001:db8::1",
    "2001::1",
    "100::1",
    "3fff::1",
    "3fff:fff:ffff::1",
    "5f00::1",
    // By which the machines of one cloud reach their host.
    "168.63.129.16",
    // The IPv4-translated form, of whatever address: it is routed nowhere.
    "::ffff:0:127.0.0.1",
    "::ffff:0:a9fe:a9fe",
    "::ffff:0:8.8.8.8",
    // An IPv4 address that is none of the public internet, written as IPv6 in every way there is.
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:a9fe:a9fe",
    "::ffff:169.254.169.254",
    "0:0:0:0:0:ffff:c0a8:0101",
    "::127.0.0.1",
    "::7f00:1",
    "::10.1.2.3",
    "::8.8.8.8",
    "64:ff9b::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::1",
    "2002:7f00:1::1",
    "2002:a9fe:a9fe::1",
    "2002:c0a8:101::",
    // With a zone, which says which interface of this machine.
    "fe80::1%eth0",
    "2606:4700:4700::1111%en0",
    // No address at all.
    "",
    "localhost",
    "example.com",
    "8.8.8",
    "8.8.8.8.8",
    "08.8.8.8",
    "0x8.8.8.8",
    "134744072",
    "1.1.1.1 ",
    ":::1",
    "::ffff:999.1.1.1",
  ])("is not %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("the address of a webhook", () => {
  const refusalOf = (address: string, allowPrivate = false) => {
    const read = readWebhookAddress(address, allowPrivate);
    return typeof read === "string" ? read : undefined;
  };

  it("is read as the host that a call would go to", () => {
    expect(readWebhookAddress("https://Hooks.Example.com./in?x=1", false)).toMatchObject({ host: "hooks.example.com", isAddress: false });
    expect(readWebhookAddress("http://93.184.216.34:8080/in", false)).toMatchObject({ host: "93.184.216.34", isAddress: true });
    expect(readWebhookAddress("https://[2606:4700:4700::1111]/in", false)).toMatchObject({ host: "2606:4700:4700::1111", isAddress: true });
  });

  // @spec INV-DISPATCH-124
  it.each([
    "http://localhost/hook",
    "http://LOCALHOST:8080/hook",
    "http://localhost./hook",
    // As many dots at the end as one likes: it is the same name.
    "http://localhost../hook",
    "http://db.internal.../hook",
    "http://api.localhost/hook",
    "http://printer.local/hook",
    "http://db.internal/hook",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://nas.lan/hook",
    "http://router.home.arpa/hook",
    // A name without a dot is one of this network.
    "http://intranet/hook",
    "http://127.0.0.1/hook",
    "http://127.1/hook",
    "http://0/hook",
    "http://0.0.0.0:4320/v1/health",
    "http://10.0.0.5/hook",
    "http://192.168.0.1/hook",
    "http://169.254.0.7/hook",
    `http://${shared(100, 100, 100)}/hook`,
    // The same machine as a number: decimal, hexadecimal, octal, and with parts left out.
    "http://2130706433/hook",
    "http://0x7f000001/hook",
    "http://0x7f.0.0.1/hook",
    "http://017700000001/hook",
    "http://0177.0.0.1/hook",
    "http://[::1]/hook",
    "http://[::]/hook",
    "http://[::ffff:127.0.0.1]/hook",
    "http://[::ffff:7f00:1]/hook",
    "http://[::ffff:0:7f00:1]/hook",
    "http://[0:0:0:0:0:ffff:7f00:1]/hook",
    "http://[::127.0.0.1]/hook",
    "http://[64:ff9b::7f00:1]/hook",
    "http://[2002:7f00:1::]/hook",
    "http://[fe80::1]/hook",
    "http://[fd00::1]/hook",
  ])("may not be %s, which leads to this machine or a private network", (address) => {
    expect(refusalOf(address)).toContain("leads to this machine or a private network");
    expect(refusalOf(address)).toContain("FACTORIFY_WEBHOOK_PRIVATE_ADDRESSES=1");
    // Unless the control plane was started to allow it, for a receiver beside it.
    expect(refusalOf(address, true)).toBeUndefined();
  });

  // @spec INV-DISPATCH-124
  it.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://169.254.170.2/v2/credentials",
    "http://168.63.129.16/machine",
    `http://${shared(100, 100, 200)}/latest/meta-data/`,
    // The same as a number, and written as IPv6 in the ways that lead there.
    "http://2852039166/latest/meta-data/",
    "http://0xa9fea9fe/",
    "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
    "http://[::ffff:0:a9fe:a9fe]/latest/meta-data/",
    "http://[64:ff9b::a9fe:a9fe]/latest/meta-data/",
    "http://[2002:a9fe:a9fe::]/latest/meta-data/",
    "http://[fd00:ec2::254]/latest/meta-data/",
  ])("may never be %s, where a cloud tells a machine about itself, whatever is allowed", (address) => {
    for (const allowPrivate of [false, true]) {
      expect(refusalOf(address, allowPrivate), String(allowPrivate)).toMatch(/is where a cloud tells a machine about itself, its keys among it\. A webhook is never sent there$/);
    }
  });

  it("knows where a cloud tells a machine about itself from the addresses beside it", () => {
    for (const address of ["169.254.169.254", "169.254.170.2", "168.63.129.16", shared(100, 100, 200), "fd00:ec2::254", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe"]) {
      expect(isMetadataAddress(address), address).toBe(true);
    }
    for (const address of ["169.254.169.253", "169.254.0.1", "127.0.0.1", "10.0.0.1", shared(100, 100, 100), "fd00:ec2::253", "8.8.8.8", "", "metadata.google.internal"]) {
      expect(isMetadataAddress(address), address).toBe(false);
    }
  });

  it.each([
    ["not an address", "is no address"],
    ["", "is no address"],
    ["//example.com/hook", "is no address"],
    ["ftp://example.com/hook", "over http or https, not ftp"],
    ["file:///etc/passwd", "over http or https, not file"],
    ["gopher://example.com:70/_x", "over http or https, not gopher"],
    ["javascript:alert(1)", "over http or https, not javascript"],
    ["https://user:secret@example.com/hook", "Leave the user name and the password out"],
    ["https://token@example.com/hook", "Leave the user name and the password out"],
    // What looks like the host is the user name, and the call would go to the other.
    ["https://example.com@127.0.0.1/hook", "Leave the user name and the password out"],
  ])("may not be %j, whatever is allowed", (address, why) => {
    expect(refusalOf(address)).toContain(why);
    expect(refusalOf(address, true)).toContain(why);
  });

  it("never tells a password back", () => {
    expect(refusalOf("https://user:hunter2@example.com/hook")).not.toContain("hunter2");
  });
});
