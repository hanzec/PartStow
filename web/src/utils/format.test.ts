import { describe, expect, it } from "vitest";
import {
  formatMinor,
  formatMoney,
  formatSpendMap,
  isValidSku,
  normalizeSkuInput,
  parseMajorToMinor,
} from "./format";

describe("format utilities", () => {
  it("formats 6-decimal CNY money strings cleanly without losing precision", () => {
    expect(formatMoney("1.750000")).toBe("¥1.75");
    expect(formatMoney("0.015000")).toBe("¥0.015");
    expect(formatMoney("0.333333")).toBe("¥0.333333");
    expect(formatMoney("10.000000")).toBe("¥10.00");
    expect(formatMoney("-3.500000")).toBe("-¥3.50");
    expect(formatMoney(null)).toBe("—");
  });

  it("formats and parses asset minor currency integers accurately", () => {
    expect(formatMinor(5000, "CNY")).toBe("¥50.00");
    expect(formatMinor(505, "USD")).toBe("$5.05");
    expect(formatSpendMap({ CNY: 8000 })).toBe("¥80.00");
    expect(formatSpendMap({})).toBe("¥0.00");
    expect(parseMajorToMinor("50")).toBe(5000);
    expect(parseMajorToMinor("50.10")).toBe(5010);
    expect(parseMajorToMinor("0.05")).toBe(5);
    expect(parseMajorToMinor("12.345")).toBeNull();
    expect(parseMajorToMinor("-1")).toBeNull();
  });

  it("normalizes and validates LCSC C-numbers", () => {
    expect(normalizeSkuInput(" c25804 ")).toBe("C25804");
    expect(isValidSku("c42")).toBe(true);
    expect(isValidSku("123")).toBe(false);
    expect(isValidSku("C")).toBe(false);
  });
});
