import { expect, test } from "bun:test";
import { DEFAULT_RELAY_URL, connectionBase, directAddress, relayPairLink } from "../src/connection";

test("direct connection builds a safe IPv4 or IPv6 base address", () => {
  expect(directAddress("192.168.1.10", "7420", false)).toBe("http://192.168.1.10:7420");
  expect(directAddress("2001:db8::1", "443", true)).toBe("https://[2001:db8::1]");
  for (const host of ["user@host", "host/surprise", "https://host", "[::1]:7420"]) {
    expect(() => directAddress(host, "7420", false)).toThrow();
  }
  for (const port of ["0", "65536", "1e2", ""]) expect(() => directAddress("127.0.0.1", port, false)).toThrow();
});

test("Relay pairing retains the HTTPS prefix without keeping the one-time code in the base", () => {
  expect(connectionBase(`${DEFAULT_RELAY_URL}/`)).toBe(DEFAULT_RELAY_URL);
  expect(relayPairLink(`${DEFAULT_RELAY_URL}/#pair=abcd2345`)).toEqual({ base: DEFAULT_RELAY_URL, code: "ABCD2345" });
  for (const url of [
    "https://example.test/#pair=ABCD2345",
    "http://example.test/relay/#pair=ABCD2345",
    "https://user@example.test/relay/#pair=ABCD2345",
    "https://example.test/relay/?pair=ABCD2345",
  ]) expect(() => relayPairLink(url)).toThrow();
});
