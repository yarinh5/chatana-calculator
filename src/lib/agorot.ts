/** Parse decimal digits, without rounding a fraction of an agora into a saved price. */
export function parseAgorot(value: string): number {
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) return NaN;
  const [whole, fraction = ""] = value.split(".");
  const amount = Number(whole + fraction.padEnd(2, "0"));
  return Number.isSafeInteger(amount) ? amount : NaN;
}

export function wholeAgorot(value: number): number | null {
  const amount = parseAgorot(String(value));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function canStoreAgorot(amount: number): boolean {
  return Number.isSafeInteger(amount) && wholeAgorot(amount / 100) === amount;
}
