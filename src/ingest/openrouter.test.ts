import { describe, expect, test } from "bun:test";
import { isRealIsoDate } from "./openrouter";

describe("isRealIsoDate", () => {
  test("rejects impossible calendar dates", () => {
    expect(isRealIsoDate("2026-02-31")).toBe(false);
    expect(isRealIsoDate("2026-02-29")).toBe(false);
    expect(isRealIsoDate("2026-04-31")).toBe(false);
    expect(isRealIsoDate("2026-13-01")).toBe(false);
  });

  test("accepts real calendar dates", () => {
    expect(isRealIsoDate("2026-02-28")).toBe(true);
    expect(isRealIsoDate("2024-02-29")).toBe(true);
    expect(isRealIsoDate("2026-04-07")).toBe(true);
  });
});
