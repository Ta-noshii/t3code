import { EnvironmentId, type OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../state/threads", () => ({ threadFamilies: {} }));

import { SubagentProgressStrips } from "./SubagentProgressStrips";

const subagent = (id: string, title: string, segments: string) =>
  ({
    id: ThreadId.make(id),
    title,
    progressSummary: {
      title: `${title} steps`,
      total: segments.length,
      done: [...segments].filter((s) => s === "d").length,
      failed: 0,
      skipped: 0,
      running: [...segments].filter((s) => s === "r").length,
      segments,
      updatedAt: "2026-12-05T10:00:00.000Z",
    },
  }) as unknown as OrchestrationV2ThreadShell;

it("sums the subagents' trackers in the collapsed header", async () => {
  await page.viewport(375, 300);
  await using screen = await render(
    <div className="p-4">
      <SubagentProgressStrips
        environmentId={EnvironmentId.make("env")}
        subagents={[subagent("a", "Sprites", "ddrpp"), subagent("b", "Audio", "dddr")]}
      />
    </div>,
  );
  const header = screen.getByRole("button", {
    name: "Subagents: 5 of 9 finished across 2",
  });
  await expect.element(header).toHaveTextContent("Subagents5/92");
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  await header.click();
  await expect
    .element(screen.getByRole("button", { name: /^Sprites, Sprites steps: 2 of 5 finished/ }))
    .toBeVisible();
});
