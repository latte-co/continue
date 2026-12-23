import { expect, test } from "@playwright/test";
import { MockWorkbenchHost } from "./mockTauri";

const focusTargets = ["body", "#root", ".app"] as const;

test("keeps the workbench shell fixed when focus reveals offscreen content", async ({
  page,
}) => {
  const host = new MockWorkbenchHost();
  await host.install(page);
  await page.goto("/");

  const composer = page.getByLabel("任务输入");
  await expect(composer).toBeVisible();

  for (const selector of focusTargets) {
    const result = await page.evaluate(async (containerSelector) => {
      const root = document.getElementById("root");
      const app = document.querySelector(".app");
      const containers = [
        document.scrollingElement,
        document.body,
        root,
        app,
      ].filter((element): element is Element => element !== null);
      for (const container of containers) container.scrollTop = 0;
      window.scrollTo(0, 0);

      const topbar = document.querySelector(".main > .topbar");
      const initialTop = topbar?.getBoundingClientRect().top ?? null;
      const container = document.querySelector(containerSelector);
      if (!container) throw new Error(`Missing ${containerSelector}`);
      const target = document.createElement("button");
      target.type = "button";
      target.textContent = "offscreen focus target";
      target.style.cssText = `position:absolute;left:24px;top:${window.innerHeight + 160}px`;
      container.appendChild(target);
      target.focus();
      target.scrollIntoView({ block: "nearest" });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );

      const metrics = {
        active: document.activeElement === target,
        document: document.scrollingElement?.scrollTop ?? 0,
        body: document.body.scrollTop,
        root: root?.scrollTop ?? 0,
        app: app?.scrollTop ?? 0,
        topbar: topbar?.getBoundingClientRect().top ?? null,
        initialTop,
      };
      target.remove();
      for (const outer of containers) outer.scrollTop = 0;
      window.scrollTo(0, 0);
      return metrics;
    }, selector);

    expect(result.active, selector).toBe(true);
    expect(result, selector).toMatchObject({
      document: 0,
      body: 0,
      root: 0,
      app: 0,
      topbar: result.initialTop,
    });
  }
});
