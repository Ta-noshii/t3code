import {
  PINBOARD_MAX_COMMITS,
  PINBOARD_MAX_ITEMS,
  OrchestratorMcpFailure,
  type PinboardCard,
  type PinboardItem,
} from "@t3tools/contracts";
import { livePinboardCards, nextPinboardUpdatedAt } from "@t3tools/shared/pinboard";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type { Tool } from "effect/ai";

import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { PINBOARD_TOOL_NAME, PinboardToolkit } from "./tools.ts";

type Params = Tool.Parameters<(typeof PinboardToolkit.tools)[typeof PINBOARD_TOOL_NAME]>;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const readBoard = ServerSettings.ServerSettingsService.pipe(
  Effect.flatMap((settings) => settings.getSettings),
  Effect.map((settings) => settings.pinboard ?? []),
  Effect.mapError(unavailable),
);

const newItemId = Effect.fn("Pinboard.newItemId")(function* (taken: ReadonlyArray<PinboardItem>) {
  const random = yield* SecureRandom.SecureRandom;
  while (true) {
    const id = (yield* random.uuidV4()).slice(0, 8);
    if (!taken.some((item) => item.id === id)) return id;
  }
});

const appendItems = Effect.fn("Pinboard.appendItems")(function* (
  items: ReadonlyArray<PinboardItem>,
  texts: ReadonlyArray<string>,
) {
  if (items.length + texts.length > PINBOARD_MAX_ITEMS) {
    return yield* invalid(`A card holds at most ${PINBOARD_MAX_ITEMS} items.`);
  }
  const next = [...items];
  for (const text of texts) next.push({ id: yield* newItemId(next), text, done: false });
  return next;
});

function appendCommits(current: ReadonlyArray<string> | undefined, added: ReadonlyArray<string>) {
  const commits = [...(current ?? [])];
  for (const sha of added) if (!commits.includes(sha)) commits.push(sha);
  return commits.slice(-PINBOARD_MAX_COMMITS);
}

/** Copies the editable fields given; an empty note clears it. */
function withFields(card: PinboardCard, input: Params): PinboardCard {
  const { note, ...withoutNote } = card;
  const kept = input.note === undefined && note !== undefined ? { note } : {};
  return {
    ...withoutNote,
    ...kept,
    ...(input.note ? { note: input.note } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.status !== undefined && card.kind === "work" ? { status: input.status } : {}),
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.repository !== undefined ? { repository: input.repository } : {}),
    ...(input.commits !== undefined ? { commits: appendCommits(card.commits, input.commits) } : {}),
  };
}

function findOpenWorkCard(board: ReadonlyArray<PinboardCard>, input: Params) {
  if (input.branch === undefined) return undefined;
  return livePinboardCards(board).find(
    (card) =>
      card.kind === "work" &&
      card.status !== "released" &&
      card.branch === input.branch &&
      (input.repository === undefined ||
        card.repository === undefined ||
        card.repository === input.repository),
  );
}

const save = Effect.fn("Pinboard.save")(function* (card: PinboardCard) {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const saved = yield* serverSettings
    .updateSettings({ pinboard: [card] })
    .pipe(Effect.mapError(unavailable));
  const stored = saved.pinboard?.find((entry) => entry.id === card.id) ?? card;
  return { cards: [stored] };
});

const handlePinboard = Effect.fn("Pinboard.handle")(function* (input: Params) {
  const board = yield* readBoard;
  if (input.action === "list") {
    const live = livePinboardCards(board);
    return {
      cards:
        input.status === undefined ? live : live.filter((card) => card.status === input.status),
    };
  }

  const now = yield* Clock.currentTimeMillis;
  if (input.action === "add_card") {
    const kind = input.kind ?? "work";
    const existing = kind === "work" ? findOpenWorkCard(board, input) : undefined;
    if (existing !== undefined) {
      return yield* save({
        ...withFields(existing, input),
        items: yield* appendItems(existing.items, input.items ?? []),
        updatedAt: nextPinboardUpdatedAt(now, existing),
      });
    }
    if (input.title === undefined) return yield* invalid("add_card needs a title.");
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const random = yield* SecureRandom.SecureRandom;
    const base: PinboardCard = {
      id: yield* random.uuidV4(),
      kind,
      title: input.title,
      ...(kind === "work" ? { status: "in_progress" as const } : {}),
      ...(scope.thread
        ? { thread: { environmentId: scope.environmentId, threadId: scope.thread.threadId } }
        : {}),
      items: [],
      createdAt: now,
      updatedAt: now,
    };
    return yield* save({
      ...withFields(base, input),
      items: yield* appendItems([], input.items ?? []),
    });
  }

  if (input.cardId === undefined) return yield* invalid(`${input.action} needs a cardId.`);
  const card = livePinboardCards(board).find((entry) => entry.id === input.cardId);
  if (card === undefined) return yield* invalid("No card with that id. Use list.");
  const updatedAt = nextPinboardUpdatedAt(now, card);

  switch (input.action) {
    case "update_card":
      return yield* save({ ...withFields(card, input), updatedAt });
    case "add_items":
      if (!input.items?.length) return yield* invalid("add_items needs items.");
      return yield* save({
        ...card,
        items: yield* appendItems(card.items, input.items),
        updatedAt,
      });
    case "set_item": {
      const item = card.items.find((entry) => entry.id === input.itemId);
      if (item === undefined) return yield* invalid("No item with that itemId on this card.");
      if (input.done === undefined && input.text === undefined) {
        return yield* invalid("set_item needs done or text.");
      }
      const next = {
        ...item,
        ...(input.done !== undefined ? { done: input.done } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
      };
      return yield* save({
        ...card,
        items: card.items.map((entry) => (entry.id === item.id ? next : entry)),
        updatedAt,
      });
    }
    case "remove_card":
      return yield* save({ ...card, deleted: true, updatedAt });
  }
});

const handlers = {
  [PINBOARD_TOOL_NAME]: McpToolAccess.actsAsCaller(handlePinboard),
} satisfies McpToolAccess.Handlers<typeof PinboardToolkit.tools>;

export const layer = McpToolAccess.toLayer(PinboardToolkit, handlers);
