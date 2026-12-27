import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { claudeLastCompactionOffset } from "./claudeCompactionOffset.ts";

const boundary = (uuid: string) =>
  JSON.stringify({ type: "system", subtype: "compact_boundary", uuid });
const text = (content: string) => JSON.stringify({ type: "user", content });
// Tool output that holds a boundary as data, and text that quotes one.
const lookalikes = [
  JSON.stringify({ type: "user", toolUseResult: { type: "system", subtype: "compact_boundary" } }),
  text(boundary("quoted")),
];

it.effect("finds the last compaction whatever the chunks cut through", () =>
  Effect.gen(function* () {
    const cases = [
      { lines: [text("a"), text("b"), ...lookalikes], last: undefined },
      { lines: [boundary("only")], last: boundary("only") },
      {
        lines: [boundary("1"), text("ä€😀".repeat(9)), boundary("2"), ...lookalikes, text("end")],
        last: boundary("2"),
      },
    ];
    for (const { lines, last } of cases) {
      for (const ending of ["", "\n"]) {
        const bytes = Buffer.from(lines.join("\n") + ending);
        const expected = last === undefined ? 0 : bytes.indexOf(last);
        for (let chunk = 1; chunk <= bytes.length + 1; chunk++) {
          const offset = yield* claudeLastCompactionOffset(
            bytes.length,
            (start, length) => Effect.succeed(bytes.subarray(start, start + length)),
            chunk,
          );
          assert.equal(offset, expected);
        }
      }
    }
  }),
);
