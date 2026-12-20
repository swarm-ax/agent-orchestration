import type { DagObject, DagSpec } from "./dag.ts";

export type BatchDispatchParams = {
  readonly items: readonly DagObject[];
  readonly maxIterations?: number;
};

export function postImplTemplate(params: DagObject): DagSpec {
  return {
    steps: [
      { id: "handback", operation: "handback", args: params, outputs: ["outcome"] },
      {
        id: "failure",
        operation: "failure",
        args: params,
        when: { op: "equals", value: "$handback.outcome", operand: "failed" },
      },
      {
        id: "scope",
        operation: "scope",
        args: params,
        when: { op: "notEquals", value: "$handback.outcome", operand: "failed" },
        outputs: ["inScope"],
      },
      {
        id: "select",
        operation: "select",
        args: { ...params, inScope: "$scope.inScope" },
        when: { op: "equals", value: "$handback.outcome", operand: "ready" },
        outputs: ["reviewer"],
      },
      {
        id: "pack",
        operation: "review-pack",
        args: { reviewer: "$select.reviewer" },
        when: { op: "equals", value: "$handback.outcome", operand: "ready" },
      },
    ],
  };
}

export function batchDispatchTemplate(params: BatchDispatchParams): DagSpec {
  const maxIterations = params.maxIterations ?? 16;
  return {
    maxIterations,
    steps: [
      {
        id: "dispatch",
        operation: "dispatch",
        args: { item: "$item" },
        for_each: { items: params.items, maxIterations },
      },
    ],
  };
}

export function postReviewTemplate(params: DagObject): DagSpec {
  return {
    steps: [
      { id: "review", operation: "review-action", args: params, outputs: ["action"] },
      {
        id: "land",
        operation: "land-check",
        args: params,
        when: { op: "equals", value: "$review.action", operand: "land" },
      },
    ],
  };
}

export function resolveTemplate(name: string, params: DagObject | BatchDispatchParams): DagSpec {
  switch (name) {
    case "@post-impl":
      return postImplTemplate(params);
    case "@batch-dispatch": {
      if (!Array.isArray(params.items)) throw new Error("@batch-dispatch requires an items array");
      return batchDispatchTemplate(params as BatchDispatchParams);
    }
    case "@post-review":
      return postReviewTemplate(params);
    default:
      throw new Error(`Unknown pipe template: ${name}`);
  }
}
