import { dispatchObjectives } from "../objectives";
import { submit } from "../engine/tasks";

export function pumpObjectives(now = Date.now()) {
  return dispatchObjectives(
    (objective, stage) =>
      submit(
        stage.goal,
        { fresh: true, mode: "unattended" },
        { scope: "full", device: "local" },
        {
          meta: {
            objectiveId: objective.id,
            stageKey: stage.key,
            project: objective.project,
            deliveryCoverage: "1",
            readChoices: "[]",
            packs: "[]",
          },
          contract: {
            constraints: stage.criteria,
            artifacts: [],
            acceptance: [
              {
                id: "objective",
                kind: "judge",
                rubric:
                  "Check the complete stage against its acceptance criteria and overall objective. Reject drift to a different topic, a status report instead of the requested output, or a parent that merely lists completed parts. Verify every input contribution independently.",
              },
            ],
          },
          plan: {
            route: "explore",
            effort: "standard",
            shape: "single",
            web: false,
            chat: false,
            research: false,
            knowledgeOnly: false,
          },
        },
      ),
    now,
  );
}
