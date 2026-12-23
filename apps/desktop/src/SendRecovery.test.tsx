// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useIndependentSendConfirmation } from "./SendRecovery";

function Harness() {
  const { confirmIndependentSend, independentSendDialog } =
    useIndependentSendConfirmation();
  return (
    <>
      <button
        onClick={() => {
          void confirmIndependentSend().then((confirmed) => {
            document.body.dataset.confirmed = String(confirmed);
          });
        }}
      >
        request
      </button>
      {independentSendDialog}
    </>
  );
}

afterEach(() => {
  cleanup();
  delete document.body.dataset.confirmed;
});

describe("independent send confirmation", () => {
  it("cancels without authorizing a new request identity", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "request" }));
    expect(screen.getByRole("dialog").textContent).toContain(
      "可能产生第二次 Agent 任务",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "返回核对" }));
    });
    expect(document.body.dataset.confirmed).toBe("false");
  });

  it("resolves once with explicit confirmation", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "request" }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "确认作为新消息发送" }),
      );
    });
    expect(document.body.dataset.confirmed).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
