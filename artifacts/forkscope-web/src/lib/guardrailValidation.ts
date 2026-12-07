export interface NumericGuardrailField {
  key: string;
  label: string;
  step?: string;
  min?: number;
  max?: number;
}

export const isValidExecutorAddress = (address: string): boolean => {
  const normalized = address.trim();
  return normalized === "" || /^0x[0-9a-fA-F]{40}$/.test(normalized);
};

export const validateGuardrailForm = (
  form: Record<string, string>,
  fields: readonly NumericGuardrailField[],
): string | null => {
  if (!isValidExecutorAddress(form.executor_address || "")) {
    return "Executor contract must be a valid 20-byte Ethereum address";
  }

  for (const field of fields) {
    const raw = (form[field.key] || "").trim();
    if (!raw) continue;

    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      return `${field.label} must be a finite, non-negative number`;
    }
    if (field.min !== undefined && value < field.min) {
      return `${field.label} must be at least ${field.min}`;
    }
    if (field.max !== undefined && value > field.max) {
      return `${field.label} must be no more than ${field.max}`;
    }
    if (field.step === "1" && !Number.isInteger(value)) {
      return `${field.label} must be a whole number`;
    }
  }

  const minTrade = Number(form.min_trade_eth || 0);
  const maxTrade = Number(form.max_trade_weth || 0);
  if (minTrade > 0 && maxTrade > 0 && minTrade > maxTrade) {
    return "Min trade size cannot exceed max trade size";
  }

  return null;
};
