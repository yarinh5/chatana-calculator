/** Preserve the entered decimal when converting percentages such as 53.3 to 0.533. */
export function attendanceRatio(percent: number): number {
  const [digits, exponent = "0"] = String(percent).split("e");
  return Number(`${digits}e${Number(exponent) - 2}`);
}

/**
 * Nearest whole person, with ties rounded up. Multiply the decimal ratio as an
 * integer fraction: 150 × 0.57 is exactly 85.5, not 85.49999999999999.
 * Never add a tolerance that also rounds values just below a tie upwards.
 */
export function forecastAttendees(invited: number, ratio: number): number {
  // Preserve the calculator's intermediate numeric edits. Saved projections
  // and simulations validate integer counts and the rate before calling this.
  if (!Number.isSafeInteger(invited) || invited < 0 || !(ratio >= 0 && ratio <= 1))
    return Math.round(invited * ratio);
  const [coefficient, exponent = "0"] = String(ratio).split("e");
  const [units, decimals = ""] = coefficient.split(".");
  const denominator = 10n ** BigInt(decimals.length - Number(exponent));
  const numerator = BigInt(invited) * BigInt(units + decimals);
  return Number((numerator + denominator / 2n) / denominator);
}
