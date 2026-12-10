import { describe, expect, test } from "bun:test";
import { displayMathBody } from "../ui/markdown";

describe("display math boundaries", () => {
  test("recognizes the truncated LaTeX that used to stall paragraph rendering", () => {
    const line = "$$\\text{LCOH}=\\frac{50\\times(2000\\cdot\\text{CRF}+60)}{h}+50\\times p$$…";
    expect(displayMathBody(line)).toBe("\\text{LCOH}=\\frac{50\\times(2000\\cdot\\text{CRF}+60)}{h}+50\\times p");
  });

  test("recognizes complete single-line math and ASCII ellipsis truncation", () => {
    expect(displayMathBody("$$E=mc^2$$")).toBe("E=mc^2");
    expect(displayMathBody("$$E=mc^2$$...")).toBe("E=mc^2");
    expect(displayMathBody("before $$E=mc^2$$")).toBeNull();
    expect(displayMathBody("$$E=mc^2")).toBeNull();
  });
});
