import { go } from "../../core/router";
import { addressOf, conversationOfTask, titleOf } from "../../core/store";

/** A `#t…` pointer in written text opens the Task it names, with that Task's title. */
export const toTask = Object.assign(
  (id: string) => go(...addressOf(conversationOfTask(id))),
  { label: (id: string) => titleOf(conversationOfTask(id)) },
);
