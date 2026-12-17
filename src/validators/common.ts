/**
 * Common validation utilities
 *
 * Provides helpers for generating field validation errors.
 */

/** Field error type */
export interface FieldError {
  code: string
  message: string
}

/** Validation error map type */
export type ValidationErrors = Record<string, { _errors: FieldError[] }>

/**
 * Parses JSON with every number replaced by its source text, so unquoted
 * Snowflakes keep all digits. Node 24's JSON reviver source preserves the
 * tokens while JSON.parse validates the complete syntax, structure, escaping
 * and duplicate-key semantics.
 * @param rawJson - JSON source text
 * @returns Parsed value, or undefined for invalid JSON
 */
export function parseJsonNumbersAsText(rawJson: string): unknown {
  try {
    return JSON.parse(
      rawJson,
      (_key: string, value: unknown, context?: { source: string }) =>
        typeof value === 'number' ? context?.source : value
    ) as unknown
  } catch {
    return undefined
  }
}

/**
 * Generates a string max-length validation error.
 * @param maxLength - Maximum length
 * @returns Field error object
 */
export function maxLengthError(maxLength: number): FieldError {
  return {
    code: 'BASE_TYPE_MAX_LENGTH',
    message: `Must be ${maxLength} or fewer in length.`,
  }
}

/**
 * Generates a required field error.
 * @returns Field error object
 */
export function requiredError(): FieldError {
  return {
    code: 'BASE_TYPE_REQUIRED',
    message: 'This field is required.',
  }
}

/**
 * Generates a type error.
 * @param expectedType - Expected type
 * @returns Field error object
 */
export function typeError(expectedType: string): FieldError {
  return {
    code: 'BASE_TYPE_BAD_TYPE',
    message: `Value must be of type ${expectedType}.`,
  }
}
