export type AutoExecutionOutcome = "landed" | "reverted" | "pending" | "blocked" | "failed";

export type AutoRunState = {
  queue: string[];
  index: number;
  status: "running" | "stopped" | "complete";
  message: string;
};

export const advanceAutoRun = (
  current: AutoRunState | null,
  candidateId: string,
  outcome: AutoExecutionOutcome,
  detail?: string,
): AutoRunState | null => {
  if (current?.status !== "running" || current.queue[current.index] !== candidateId) return current;
  if (outcome !== "landed") {
    const reason = detail ? ` ${detail}` : "";
    return {
      ...current,
      status: "stopped",
      message: `Stopped after ${outcome}.${reason}`,
    };
  }

  const nextIndex = current.index + 1;
  if (nextIndex >= current.queue.length) {
    return {
      ...current,
      index: nextIndex,
      status: "complete",
      message: `All ${current.queue.length} wallet-approved route${current.queue.length === 1 ? "" : "s"} completed.`,
    };
  }

  return {
    ...current,
    index: nextIndex,
    message: `Preparing route ${nextIndex + 1} of ${current.queue.length}; approve the next wallet prompt separately.`,
  };
};
