export function parseDevBootstrapRowVersion(value: unknown, errorCode: string): number {
  if (
    (typeof value !== "number" && (typeof value !== "string" || !/^-?\d+$/u.test(value))) ||
    !Number.isSafeInteger(Number(value))
  )
    throw new Error(errorCode);
  return Number(value);
}
