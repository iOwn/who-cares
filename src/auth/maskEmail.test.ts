import { describe, expect, it } from "vitest";
import { maskEmail } from "./maskEmail";

describe("maskEmail (issue #213)", () => {
  it("keeps the first character of the local part and the domain", () => {
    expect(maskEmail("alex@example.com")).toBe("a***@example.com");
  });

  it("masks a one-character local part the same way, so its length stays hidden", () => {
    expect(maskEmail("a@example.com")).toBe("a***@example.com");
  });

  it("hides a plus-alias and ignores surrounding whitespace", () => {
    expect(maskEmail(" alex+home@example.com ")).toBe("a***@example.com");
  });

  it("keeps an astral first character whole", () => {
    expect(maskEmail("😀lex@example.com")).toBe("😀***@example.com");
  });

  it.each([
    "",
    "   ",
    "@",
    "alex",
    "alex@",
    "@example.com",
    "alex@home@example.com",
    "alex@example.com\nforged log line",
  ])("collapses malformed input %j to *** without echoing it", (input) => {
    expect(maskEmail(input)).toBe("***");
  });
});
