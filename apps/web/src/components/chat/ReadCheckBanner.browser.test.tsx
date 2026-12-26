import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import type { ThreadPendingReadCheck } from "@t3tools/client-runtime/state/thread-requests";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { readCheckBannerItem } from "./ReadCheckBanner";

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

const readCheck = (id: string, title: string, text: string): ThreadPendingReadCheck => ({
  requestId: RuntimeRequestId.make(id),
  createdAt: "2026-12-26T20:00:00.000Z",
  title,
  text,
  answers: { answer: "read" },
});

function Banner({ onConfirm }: { onConfirm: (id: string) => void }) {
  const [readChecks, setReadChecks] = useState([
    readCheck(
      "plan",
      "The map now starts in the north",
      "I moved the start to the **north gate**, because the south ramp clips through the lift.\n\n- Trainers 3 and 4 move with it\n- Your trick list from 14:20 stays as it was",
    ),
    readCheck("risk", "Old saves can't load", "Saves from before today don't open in this build."),
  ]);
  const item = readCheckBannerItem({
    readChecks,
    respondingRequestIds: [],
    disabled: false,
    cwd: undefined,
    threadRef,
    onConfirm: (confirmed) => {
      onConfirm(confirmed.requestId);
      setReadChecks((current) => current.filter((entry) => entry !== confirmed));
    },
  });
  return (
    <div className="bg-background p-6" style={{ width: 720 }} data-testid="banner">
      {item ? <ComposerBannerStack items={[item]} detached /> : <p>Nothing to read</p>}
    </div>
  );
}

it("shows one message in full at a time and moves on once it is confirmed", async () => {
  const onConfirm = vi.fn();
  await using screen = await render(<Banner onConfirm={onConfirm} />);
  await expect.element(screen.getByText("Trainers 3 and 4 move with it")).toBeVisible();
  await expect.element(screen.getByText("1 more to read")).toBeVisible();
  expect(screen.getByText("Old saves can't load").query()).toBeNull();

  await screen.getByRole("button", { name: "I've read it" }).click();
  await expect.element(screen.getByText("Old saves can't load")).toBeVisible();
  await screen.getByRole("button", { name: "I've read it" }).click();

  await expect.element(screen.getByText("Nothing to read")).toBeVisible();
  expect(onConfirm.mock.calls).toEqual([["plan"], ["risk"]]);
});
