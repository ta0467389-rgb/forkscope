import type { ForkValidationResponse } from "../types";

const count = (value: unknown): number | null => (
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null
);

export const getForkValidationMetrics = (history?: ForkValidationResponse | null) => {
  const reportedValidated = count(history?.validated);
  const freshValidated = count(history?.fresh_validated);
  const historicalValidated = count(history?.historical_validated);
  const hasCompleteBreakdown = freshValidated !== null && historicalValidated !== null;
  const landedTotal = hasCompleteBreakdown
    ? freshValidated + historicalValidated
    : reportedValidated;

  return {
    landedTotal,
    reportedValidated,
    freshValidated,
    historicalValidated,
    hasCompleteBreakdown,
    hasCountMismatch: hasCompleteBreakdown
      && reportedValidated !== null
      && reportedValidated !== landedTotal,
  };
};
