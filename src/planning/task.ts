import type {Task, TaskSpec} from '../contracts/index.ts';

// The same initial state is used for planned, additional and re-priced work.
export function createTask(spec: TaskSpec): Task {
  return {
    instance: spec.agent,
    instructions: [],
    requiredInputs: [],
    attachmentTokens: 0,
    model: null,
    cost: 0,
    ...spec
  };
}
