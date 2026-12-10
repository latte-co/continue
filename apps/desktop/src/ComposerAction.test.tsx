// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ComposerAction } from "./ComposerAction";
import styleCss from "./style.css?inline";

afterEach(cleanup);

it("renders pixel-aligned even icon sizes across send, stop, and sending states", () => {
  const { rerender } = render(<ComposerAction />);
  const sendSvg = screen
    .getByRole("button", { name: "发送任务" })
    .querySelector("svg");
  expect(sendSvg?.getAttribute("width")).toBe("16");
  expect(sendSvg?.getAttribute("height")).toBe("16");

  rerender(<ComposerAction active />);
  const stopBtn = screen.getByRole("button", { name: "停止任务" });
  expect(stopBtn.className).toBe("send stop");
  const stopSvg = stopBtn.querySelector("svg");
  expect(stopSvg?.getAttribute("width")).toBe("12");
  expect(stopSvg?.getAttribute("height")).toBe("12");
  expect(stopSvg?.hasAttribute("rx")).toBe(false);

  rerender(<ComposerAction sending />);
  const sendingSvg = screen
    .getByRole("button", { name: "正在发送任务" })
    .querySelector("svg");
  expect(sendingSvg?.getAttribute("width")).toBe("16");
  expect(sendingSvg?.getAttribute("height")).toBe("16");
});

it("does not apply an inset dark well border to the stop button", () => {
  const stopRule = styleCss.match(/\.send\.stop\s*\{[^}]*\}/);
  expect(stopRule).not.toBeNull();
  expect(stopRule?.[0]).not.toContain("--shadow-well");
});
