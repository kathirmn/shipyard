/** All money is integer micro-dollars. $3.00 = 3_000_000. */
export const MICROS_PER_DOLLAR = 1_000_000;
export function dollarsToMicros(dollars: number): number {
  return Math.round(dollars * MICROS_PER_DOLLAR);
}
export function formatMicros(micros: number): string {
  const neg = micros < 0;
  const abs = Math.abs(micros);
  const whole = Math.floor(abs / MICROS_PER_DOLLAR);
  const frac = String(abs % MICROS_PER_DOLLAR).padStart(6, "0").slice(0, 2);
  return `${neg ? "-" : ""}$${whole}.${frac}`;
}
export function assertMicros(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`invalid micro-dollar amount: ${n}`);
  return n;
}
