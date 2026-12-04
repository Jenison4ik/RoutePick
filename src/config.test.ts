import { expect, test } from "bun:test";
import { httpsUrl } from "./config.ts";

test("validating every prefix of a typed HTTPS address does not throw", () => {
  const address = "https://[2001:db8::1]:8443/subscription";
  for (let length = 0; length < address.length; length++) {
    const prefix = address.slice(0, length);
    expect(() => httpsUrl.safeParse(prefix)).not.toThrow();
  }
  for (const invalid of ["h", "https:", "https://", "https://[2001:", "example.com", "https://user:pass@example.com/"]) {
    expect(httpsUrl.safeParse(invalid).success).toBe(false);
  }
  expect(httpsUrl.parse(address)).toBe(address);
});
