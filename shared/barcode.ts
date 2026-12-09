// Barcode rules shared by the scanner (browser) and the Worker.
//
// Snack packets carry GTIN barcodes: EAN-13 in the UK and Europe, EAN-8 on
// small packs, and UPC-A (12 digits) on American imports. The same product can
// be printed as UPC-A or as EAN-13 with a leading 0, so every code is stored in
// one shape: 8 digits for EAN-8, otherwise 13.

/**
 * Cleans up a scanned or typed barcode, or returns null when it isn't a real
 * one. Spaces and dashes are dropped, the length must be a GTIN length, and
 * the last digit (the check digit) must add up.
 */
export function normalizeBarcode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let code = raw.replace(/[\s-]/g, "");
  if (!/^\d+$/.test(code)) return null;
  if (code.length === 14 && code.startsWith("0")) code = code.slice(1); // GTIN-14 with no packaging digit
  if (code.length === 12) code = `0${code}`; // UPC-A is EAN-13 with a leading 0
  if (code.length !== 8 && code.length !== 13) return null;
  if (/^0+$/.test(code)) return null;
  return checkDigitOk(code) ? code : null;
}

/**
 * The GTIN check digit: from the right, ignoring the check digit itself, the
 * digits are weighted 3, 1, 3, 1… and the check digit tops the sum up to a
 * multiple of 10. It catches a misread digit or two swapped neighbours.
 */
export function checkDigitOk(code: string): boolean {
  const digits = code.split("").map(Number);
  const check = digits.pop()!;
  let sum = 0;
  digits.reverse().forEach((d, i) => (sum += d * (i % 2 === 0 ? 3 : 1)));
  return (10 - (sum % 10)) % 10 === check;
}

/** The formats the scanner looks for (names from the Barcode Detection API). */
export const SNACK_BARCODE_FORMATS = ["ean_13", "ean_8", "upc_a"] as const;
