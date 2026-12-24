import { expect, it } from "vite-plus/test";

import { trackImageLoad, waitForImageLoad } from "./imageLoads";

it("waits until every view of an image has settled", async () => {
  const first = trackImageLoad("image");
  const second = trackImageLoad("image");
  const events: string[] = [];
  const waiting = waitForImageLoad("image").then(() => events.push("settled"));

  first();
  first();
  await waitForImageLoad("other");
  expect(events).toEqual([]);

  second();
  await waiting;
  expect(events).toEqual(["settled"]);
  await waitForImageLoad("image");
});
