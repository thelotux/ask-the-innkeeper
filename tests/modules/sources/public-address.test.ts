import { expect, test } from "bun:test";
import { isPublicAddress } from "@modules/sources";

test.each([
  ["93.184.216.34", true],
  ["172.32.0.1", true],
  ["2606:2800:220:1:248:1893:25c8:1946", true],
  ["127.0.0.1", false],
  ["10.1.2.3", false],
  ["172.16.0.1", false],
  ["192.168.1.1", false],
  // Cloud metadata.
  ["169.254.169.254", false],
  ["100.64.0.1", false],
  ["0.0.0.0", false],
  ["224.0.0.1", false],
  ["::1", false],
  ["::", false],
  ["fe80::1", false],
  ["fd00::1", false],
  // IPv4 addresses written as IPv6.
  ["::ffff:127.0.0.1", false],
  ["64:ff9b::a00:1", false],
  ["2002:7f00:1::", false],
  ["trattoria.it", false],
])("%s è pubblico: %p", (address, expected) => {
  expect(isPublicAddress(address)).toBe(expected);
});
