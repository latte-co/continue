// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import styleCss from "./style.css?inline";

describe("application shell geometry", () => {
  it("sizes the app from the root percentage chain instead of dynamic viewport units", () => {
    const rootRule = styleCss.match(/html,\s*body,\s*#root\s*\{([^}]*)\}/);
    const appRule = styleCss.match(/(?:^|\})\s*\.app\s*\{([^}]*)\}/);

    expect(rootRule?.[1]).toMatch(/height:\s*100%/);
    expect(appRule?.[1]).toMatch(/height:\s*100%/);
    expect(appRule?.[1]).not.toMatch(/height:\s*100(?:dvh|vh|svh|lvh)/);
  });
});
