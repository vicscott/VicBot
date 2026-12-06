import { afterEach, expect, test } from "bun:test";
import { pairingAddresses, pairingOffer } from "../src/pairing";

const previous = process.env.VICBOT_PUBLIC_URL;
afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_PUBLIC_URL;
  else process.env.VICBOT_PUBLIC_URL = previous;
});

test("a loopback-only host warns instead of showing an unreachable QR", async () => {
  const { addresses, warning } = pairingAddresses({
    host: "127.0.0.1",
    port: 7420,
    extraHosts: [],
    publicUrl: "",
    requestUrl: "http://127.0.0.1:7420/",
    interfaces: {},
  });
  expect(addresses).toMatchObject([{ url: "http://127.0.0.1:7420", reachable: false }]);
  expect(warning).toContain("只监听本机");
  const offer = await pairingOffer({ url: "http://127.0.0.1:7420/", headers: { get: () => null } }, { code: "ABCD2345", expiresAt: Date.now() + 1000 });
  expect(offer.pairUrl).toBeNull();
  expect(offer.qrDataUrl).toBeNull();
});

test("a wildcard host exposes LAN IPv4 addresses and a QR link with the code in the fragment", async () => {
  const interfaces = {
    en0: [{ address: "192.168.1.5", family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "x", cidr: "192.168.1.5/24" }],
  } as unknown as ReturnType<typeof import("node:os").networkInterfaces>;
  const { addresses, warning } = pairingAddresses({
    host: "0.0.0.0",
    port: 7420,
    extraHosts: [],
    publicUrl: "",
    requestUrl: "http://127.0.0.1:7420/",
    interfaces,
  });
  expect(addresses.find((a) => a.url === "http://192.168.1.5:7420")).toMatchObject({ reachable: true, secure: false });
  expect(warning).toContain("HTTP");
});

test("a configured HTTPS public URL wins and produces a scannable PNG data URL", async () => {
  process.env.VICBOT_PUBLIC_URL = "https://vicbot.example.test/";
  const offer = await pairingOffer({ url: "http://127.0.0.1:7420/", headers: { get: () => null } }, { code: "ABCD2345", expiresAt: 123 });
  expect(offer.addresses[0]).toMatchObject({ url: "https://vicbot.example.test", secure: true, reachable: true });
  expect(offer.pairUrl).toBe("https://vicbot.example.test/#pair=ABCD2345");
  expect(offer.qrDataUrl).toStartWith("data:image/png;base64,");
  expect(offer.expiresAt).toBe(123);
});

test("an allowed host with an explicit scheme is not duplicated or downgraded", () => {
  const { addresses } = pairingAddresses({
    host: "127.0.0.1",
    port: 7420,
    extraHosts: ["https://phone.example.test"],
    publicUrl: "",
    requestUrl: "http://127.0.0.1:7420/",
    interfaces: {},
  });
  expect(addresses.filter((a) => a.url === "https://phone.example.test")).toHaveLength(1);
  expect(addresses.find((a) => a.url === "https://phone.example.test")).toMatchObject({ kind: "allowed", secure: true, reachable: true });
});
