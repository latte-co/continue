// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  contrastRatio,
  defaultAppearance,
  presets,
  themeTokens,
} from "./appearance";
import { terminalTheme } from "./terminalTheme";

it.each(["light", "dark"] as const)(
  "keeps ANSI normal and bright colors readable and preset-aligned across all 12 %s themes",
  (mode) => {
    const seenRedByPreset = new Set<string>();
    for (const preset of Object.values(presets[mode])) {
      const theme = { ...defaultAppearance()[mode], ...preset };
      const tokens = themeTokens(theme);
      const element = document.createElement("div");
      Object.entries(tokens).forEach(([key, value]) =>
        element.style.setProperty(key, value),
      );
      const palette = terminalTheme(element.style);
      const colors = Object.entries(palette).filter(
        ([key]) =>
          ![
            "background",
            "foreground",
            "cursor",
            "selectionBackground",
          ].includes(key),
      );
      expect(colors).toHaveLength(16);
      for (const [, color] of colors) {
        expect(
          contrastRatio(color as string, theme.background),
        ).toBeGreaterThanOrEqual(4.5);
      }
      if (typeof palette.red === "string") {
        seenRedByPreset.add(palette.red.toUpperCase());
      }
      expect(tokens["--color-hover"]).not.toBe(tokens["--color-selected"]);
      expect(
        contrastRatio(
          tokens["--color-placeholder"],
          tokens["--color-composer"],
        ),
      ).toBeGreaterThanOrEqual(4.5);
    }
    // Presets drive distinct theme-authentic ANSI palettes instead of one static array.
    expect(seenRedByPreset.size).toBeGreaterThan(4);
  },
);
