// One line of a spreadsheet file. A cell a spreadsheet would run as a formula
// gets a ' before it: some of these words were typed by drivers, customers and
// strangers. The data files hold every value exactly.
const RUNS = /^[=+\-@\t\r]/;
// A number, or a phone number, starts like a formula and is none.
const HARMLESS = /^[+-]?[\d\s().-]+$/;

const cell = (v: string | number | null): string => {
  if (v === null) return "";
  let s = String(v);
  if (RUNS.test(s) && !HARMLESS.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

export const csvLine = (cells: ReadonlyArray<string | number | null>) => `${cells.map(cell).join(",")}\r\n`;
// Tells Excel the file is UTF-8.
export const CSV_START = "\ufeff";
