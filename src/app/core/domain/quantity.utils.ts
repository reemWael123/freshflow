export type QuantityValidationResult =
  | { readonly valid: true; readonly value: number }
  | { readonly valid: false; readonly reason: string };

/**
 * Explicit numeric quantity validator that distinguishes valid zero (`0`)
 * from missing (`undefined`/`null`), non-finite (`NaN`, `Infinity`, `-Infinity`),
 * and negative values without silently coercing corrupted inputs to `0`.
 */
export function validateNonNegativeQuantity(
  value: unknown,
  fieldLabel: string
): QuantityValidationResult {
  if (value === undefined || value === null) {
    return {
      valid: false,
      reason: `${fieldLabel} is required and missing.`
    };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      valid: false,
      reason: `${fieldLabel} must be a finite number (received ${String(value)}).`
    };
  }
  if (value < 0) {
    return {
      valid: false,
      reason: `${fieldLabel} cannot be negative (received ${value}).`
    };
  }
  return { valid: true, value };
}

/**
 * Validates a strictly positive (> 0) finite numeric quantity.
 */
export function validatePositiveQuantity(
  value: unknown,
  fieldLabel: string
): QuantityValidationResult {
  const base = validateNonNegativeQuantity(value, fieldLabel);
  if (!base.valid) {
    return base;
  }
  if (base.value <= 0) {
    return {
      valid: false,
      reason: `${fieldLabel} must be greater than zero (received ${base.value}).`
    };
  }
  return base;
}
