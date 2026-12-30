import { describe, expect, it } from "vitest";
import { momentOf, readTolls, TollCsvError, tagKeyOf, tollMarks } from "../../src/tolls/csv.js";

const NY = "America/New_York";
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe("toll files", () => {
  it("reads an E-ZPass statement: money out below zero, times apart, tags and plates in one column", () => {
    const { charges, payments } = readTolls(
      [
        "Posting Date,Transaction Date,Tag/Plate Number,Agency,Activity,Entry Time,Entry Plaza,Exit Time,Exit Plaza,Class,Amount,Balance",
        '12/05/2026,12/03/2026,00412345678,PTC,TOLL,23:50:10,"New Stanton, PA",01:15:20,Carlisle,5L,($62.40),$137.60',
        "12/05/2026,12/04/2026,TN 77K1234,NJTP,TOLL,-,-,08:05:00,Interchange 7A,5,($21.05),$116.55",
        "12/05/2026,12/04/2026,,,CC REPLENISHMENT,,,,,,$200.00,$316.55",
        "12/06/2026,12/06/2026,,,Monthly service fee,,,,,,($1.00),$315.55",
        "12/07/2026,12/06/2026,00412345678,PTC,ADJUSTMENT,,,09:00:00,Carlisle,5L,$10.00,$325.55",
        ",,,,Total,,,,,,($74.45),",
      ].join("\n"),
      NY,
    );
    expect(charges.map((c) => [c.kind, c.cents, c.exitPlaza])).toEqual([
      ["toll", 6240, "Carlisle"],
      ["toll", 2105, "Interchange 7A"],
      ["fee", 100, null],
      ["toll", -1000, "Carlisle"],
    ]);
    expect(charges[0]).toMatchObject({
      tagNumber: "00412345678",
      plate: null,
      agency: "PTC",
      entryPlaza: "New Stanton, PA",
      occurredOn: "2026-12-03",
      postedOn: "2026-12-05",
      vehicleClass: "5L",
    });
    expect(iso(charges[0]?.occurredAt ?? null)).toBe("2026-12-03T06:15:20.000Z");
    // It went in the evening before it came out.
    expect(iso(charges[0]?.enteredAt ?? null)).toBe("2026-12-03T04:50:10.000Z");
    expect(charges[1]).toMatchObject({ tagNumber: null, plate: "77K1234", plateState: "TN" });
    expect(payments).toEqual([
      { cents: 20000, paidOn: "2026-12-04", reference: null, note: "CC REPLENISHMENT" },
    ]);
  });

  it("reads Bestpass's fields: moments with offsets, coordinates, a fee beside the toll", () => {
    const { charges } = readTolls(
      [
        "transactionId,exitDate,tollPostDate,unit,licensePlate,licenseState,deviceNumber,agency,entryPlazaName,exitPlazaName,chargeAmount,feeAmount,latitude,longitude",
        "981,2026-12-01T04:43:17.437+00:00,2026-12-02T00:00:00+00:00,101,77K1234,TN,0041234,ISTHA,,Plaza 9,14.55,0.35,41.98,-87.87",
      ].join("\n"),
      "America/Chicago",
    );
    expect(charges).toHaveLength(2);
    expect(charges[0]).toMatchObject({
      kind: "toll",
      cents: 1455,
      reference: "981",
      unitNumber: "101",
      tagNumber: "0041234",
      plate: "77K1234",
      occurredOn: "2026-11-30",
      lat: 41.98,
      lng: -87.87,
    });
    expect(charges[1]).toMatchObject({ kind: "fee", cents: 35, reference: "981" });
  });

  it("reads columns it is told, by heading or number, and dates as told", () => {
    const text = "Truck 9;03/12/2026 16:05;12,50\nTruck 9;04/12/2026 16:05;8,00\n";
    const { charges } = readTolls(text, NY, { columns: { unit: 1, date: 2, amount: 3 }, dates: "dmy" });
    expect(charges.map((c) => [c.occurredOn, c.cents, c.unitNumber])).toEqual([
      ["2026-12-03", 1250, "Truck 9"],
      ["2026-12-04", 800, "Truck 9"],
    ]);
    expect(() => readTolls("a,b\n1,2\n", NY)).toThrow(TollCsvError);
    expect(() => readTolls("Date,Tag,Amount\n99/99/2026,1,2\n", NY)).toThrow(/Row 2/);
  });

  it("reads times of day with and without AM and PM", () => {
    const at = (d: string, t = "") => iso(momentOf(d, t, NY)?.at ?? null);
    expect(at("12/03/2026 12:05 AM")).toBe("2026-12-03T05:05:00.000Z");
    expect(at("12/03/2026", "1:05:09 PM")).toBe("2026-12-03T18:05:09.000Z");
    expect(at("12/03/2026", "12/04/2026 1:05 PM")).toBe("2026-12-04T18:05:00.000Z");
    expect(at("2026-12-03T13:05:00-06:00")).toBe("2026-12-03T19:05:00.000Z");
    expect(at("12/03/2026")).toBeNull();
    expect(momentOf("soon", "", NY)).toBeNull();
  });

  it("marks a toll the same in any file, and two alike apart", () => {
    const of = (rows: string[]) =>
      tollMarks(readTolls(["Date,Tag,Exit Plaza,Amount", ...rows].join("\n"), NY).charges);
    const twice = of(["12/03/2026 10:00:10,00412345678,A,5.00", "12/03/2026 10:00:40,00412345678,A,5.00"]);
    expect(new Set(twice).size).toBe(2);
    // Another export: no seconds, the tag without its zeros, the plaza in capitals.
    expect(of(["12/03/2026 10:00,412345678,a,5.00"])).toEqual([twice[0]]);
    expect(tagKeyOf("004 123-45")).toBe("412345");
    const known = (amount: string) =>
      tollMarks(readTolls(`Transaction ID,Date,Tag,Amount\n7,12/03/2026,12345678,${amount}`, NY).charges);
    expect(known("5.00")).toEqual(known("4.50"));
    // Rows numbered from 1 in every file, and two crossings of a day posted apart.
    const rowed = (day: string) =>
      tollMarks(readTolls(`Transaction #,Date,Tag,Amount\n1,${day},12345678,5.00`, NY).charges);
    expect(rowed("12/03/2026")).not.toEqual(rowed("12/04/2026"));
    // Also when somebody named that column as the id, by heading or by number.
    const named = (head: string, id: string | number, nr: string, day: string) =>
      readTolls(`${head}${nr},${day},12345678,5.00`, NY, { columns: { id, date: 2, tag: 3, amount: 4 } })
        .charges[0]?.reference;
    expect(() => named("Nr,Date,Tag,Amount\n", "Nr", "1", "12/03/2026")).toThrow("only numbers the rows");
    expect(() => named("", 1, "00000001", "12/03/2026")).toThrow(TollCsvError);
    expect(() => named("Row ID,Date,Tag,Amount\n", "Row ID", "#1", "12/03/2026")).toThrow(TollCsvError);
    expect(named("Nr,Date,Tag,Amount\n", "Nr", "48213", "12/03/2026")).toBe("48213");
    expect(named("", 1, "17", "12/03/2026")).toBe("17");
    // A clock put right since changes nothing about what the file says.
    const read = (zone: string, time: string) =>
      tollMarks(readTolls(`Date,Tag,Amount\n${time},12345678,5.00`, zone).charges);
    expect(read("America/Chicago", "12/03/2026 23:30")).toEqual(read(NY, "12/03/2026 23:30"));
    expect(read("America/Chicago", "12/03/2026 22:30")).not.toEqual(read(NY, "12/03/2026 23:30"));
    // With an offset too, by day and by minute, and the same toll from either kind.
    const marks = (zone: string, id: string, time: string, turned = false) =>
      tollMarks(
        readTolls(`Transaction ID,Date,Tag,Amount\n${id},${time},12345678,5.00`, zone).charges,
        turned,
      );
    for (const id of ["ABC981", ""]) {
      const exact = marks(NY, id, "2026-12-04T04:30:00+00:00");
      expect(marks("America/Chicago", id, "2026-12-04T04:30:00+00:00")).toEqual(exact);
      expect(marks(NY, id, "12/03/2026 23:30", true)).toEqual(exact);
      expect(marks(NY, id, "2026-12-04T04:30:00+00:00", true)).toEqual(marks(NY, id, "12/03/2026 23:30"));
    }
    const posted = (day: string) =>
      tollMarks(
        readTolls(`Posting Date,Transaction Date,Tag,Amount\n${day},12/03/2026,12345678,5.00`, NY).charges,
      );
    expect(posted("12/05/2026")).not.toEqual(posted("12/09/2026"));
  });

  it("knows which way tolls and payments go, and asks when a file doesn't show it", () => {
    const file = (rows: string[], format = {}) =>
      readTolls(["Date,Tag,Plaza,Type,Amount", ...rows].join("\n"), NY, format);
    const [toll, back] = ["12/03/2026,12345678,A,TOLL,-62.40", "12/04/2026,12345678,A,ADJUSTMENT,10.00"];
    expect(() => file([toll, back])).toThrow(/format.negative/);
    expect(() => file(["12/03/2026,12345678,A,CREDIT,-30.00"])).toThrow(/format.negative/);
    expect(file([toll, back], { negative: true }).charges.map((c) => c.cents)).toEqual([6240, -1000]);
    // A payment shows the way tolls don't go; one returned, a deposit and a fee don't add to it.
    const { charges, payments, negative } = file([
      toll,
      "12/04/2026,-,-,PAYMENT,200.00",
      "12/05/2026,-,-,REPLENISHMENT RETURNED,-200.00",
      "12/05/2026,-,-,Tag deposit,-10.00",
      "12/05/2026,-,-,Payment processing fee,-3.00",
    ]);
    expect(negative).toBe(true);
    expect(payments.map((p) => p.cents)).toEqual([20000, -20000, -1000]);
    expect(charges.map((c) => [c.kind, c.cents, c.plate])).toEqual([
      ["toll", 6240, null],
      ["fee", 300, null],
    ]);
  });

  it("is not misled by a payment written the same way as the tolls", () => {
    const rows = (sign: string) =>
      Array.from({ length: 20 }, (_, i) => `12/03/2026,12345678,P${i},TOLL,${sign}10.00`);
    const read = (lines: string[]) => readTolls(["Date,Tag,Plaza,Type,Amount", ...lines].join("\n"), NY);
    const plus = read([
      ...rows(""),
      "12/04/2026,,,Funds Transfer Payment,500",
      "12/04/2026,12345678,P1,CREDIT,-10",
    ]);
    expect(plus.negative).toBe(false);
    expect(plus.charges.reduce((n, c) => n + c.cents, 0)).toBe(19000);
    expect(plus.payments[0]?.cents).toBe(50000);
    const minus = read([...rows("-"), "12/04/2026,,,Payment,-500"]);
    expect(minus.negative).toBe(true);
    expect(minus.charges.reduce((n, c) => n + c.cents, 0)).toBe(20000);
    expect(minus.payments[0]?.cents).toBe(50000);
  });

  it("tells plates from tags by the heading, and skips blanks and totals", () => {
    const one = (text: string, format = {}) => readTolls(text, NY, format).charges;
    expect(
      one("Date,Transponder Number,Amount\n12/03/2026,1234567,5\nTotal (1 transactions),,5"),
    ).toMatchObject([{ tagNumber: "1234567", plate: null }]);
    expect(
      one("When,What,Cost\n12/03/2026,TN 77K1234,5", { columns: { date: "When", tag: "What", amount: 3 } }),
    ).toMatchObject([{ tagNumber: null, plate: "77K1234", plateState: "TN" }]);
    expect(
      one("When,What,Cost\n12/03/2026,TXTAG-1234567,5", {
        columns: { date: "When", tag: "What", amount: "Cost" },
      }),
    ).toMatchObject([{ tagNumber: "TXTAG-1234567", plate: null }]);
    expect(one("Transaction Date,Posting Date,Tag,Amount\n-,12/05/2026,12345678,5")).toMatchObject([
      { occurredOn: "2026-12-05" },
    ]);
  });
});
