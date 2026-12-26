import {
  READ_CHECK_ANSWER,
  type OrchestrationV2TurnItem,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import { mSource, msg, type M } from "gt-i18n";

export function userInputRequestQuestions(item: OrchestrationV2TurnItem | undefined) {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

/**
 * What a read check's row says, or null for a real question. A reply typed into one from an older
 * app reads like any answered question.
 */
export function readCheckLabel(
  item: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>,
  resolve: M = mSource,
): string | null {
  if (item.readCheck !== true) return null;
  const title = item.questions[0]?.header ?? "";
  if (item.questionAnswer === undefined) {
    return item.status === "waiting"
      ? resolve(msg`Waiting for you to read: ${{ title }}`)
      : resolve(msg`No longer needs reading: ${{ title }}`);
  }
  return Object.values(item.questionAnswer.answers).every((answer) => answer === READ_CHECK_ANSWER)
    ? resolve(msg`You read: ${{ title }}`)
    : null;
}

export function noneSelectedLabel(resolve: M = mSource) {
  return resolve(msg("None selected"));
}

export function getQuestionAnswerHistory(
  answer: UserInputAttachmentAnswerPayload,
  questions: ReturnType<typeof userInputRequestQuestions>,
  resolve: M = mSource,
) {
  const entries = questionAnswerEntries(answer, questions).map(({ noneSelected, ...entry }) => ({
    ...entry,
    text: noneSelected ? noneSelectedLabel(resolve) : entry.text,
  }));
  const preview =
    entries
      .map((entry) => entry.text)
      .filter(Boolean)
      .join(" · ") ||
    entries.flatMap((entry) => entry.attachments.map((file) => file.name)).join(", ");
  return { entries, preview: preview.replace(/\s+/g, " ").trim() };
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}
