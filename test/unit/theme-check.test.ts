import { describe, expect, it } from "vitest";
import { checkTheme, type ThemeGiven } from "../../src/themes/check.js";
import { font, PNG, png } from "../helpers/themeFiles.js";

const b64 = (b: Buffer) => b.toString("base64");
const withLogo = (bytes: Buffer) => () =>
  checkTheme({ format: 1, name: "T", brand: { logo: "l" } }, { l: b64(bytes) });
const withFont = (bytes: Buffer) => () =>
  checkTheme({ format: 1, name: "T", font: { family: "F", files: [{ src: "f" }] } }, { f: b64(bytes) });

describe("checking a theme", () => {
  it("keeps what was set and leaves out what wasn't", () => {
    expect(checkTheme({ format: 1, name: " Plain " }, {})).toEqual({
      theme: { format: 1, name: "Plain" },
      files: [],
    });
  });

  it("keeps a file named twice once", () => {
    const given: ThemeGiven = { format: 1, name: "T", brand: { logo: "a", logoDark: "b", icon: "a" } };
    expect(checkTheme(given, { a: b64(PNG), b: b64(PNG) }).files).toHaveLength(1);
  });

  it("refuses pictures that aren't small PNG or WebP ones", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>');
    expect(withLogo(svg)).toThrow("PNG or WebP");
    expect(withLogo(Buffer.from("ffd8ffc0000b080001000101011100ffd9", "hex"))).toThrow("PNG or WebP");
    expect(withLogo(png(1025, 1))).toThrow("1024 pixels");
    expect(withLogo(png(0, 1))).toThrow("no size");
    expect(withLogo(Buffer.concat([PNG, Buffer.alloc(512 * 1024)]))).toThrow("512 KB");
  });

  it("refuses fonts that aren't small WOFF2 ones", () => {
    expect(withFont(font(100))).not.toThrow();
    expect(withFont(PNG)).toThrow("WOFF2");
    expect(withFont(font(100, 0, 0x74746366))).toThrow("WOFF2");
    expect(withFont(Buffer.concat([font(100), Buffer.alloc(4)]))).toThrow("WOFF2");
    expect(withFont(font(300 * 1024 + 1))).toThrow("300 KB");
  });

  it("refuses files that are missing, spare, of the wrong kind or not in base64", () => {
    const logo: ThemeGiven = { format: 1, name: "T", brand: { logo: "l" } };
    expect(() => checkTheme(logo, {})).toThrow("not in files");
    expect(() => checkTheme({ ...logo, brand: { logo: "constructor" } }, {})).toThrow("not in files");
    expect(() => checkTheme(logo, { l: b64(PNG), x: b64(PNG) })).toThrow("x is not used");
    expect(() => checkTheme(logo, { l: "%%%%" })).toThrow("base64");
    expect(() => checkTheme(logo, { l: "" })).toThrow("empty");
    expect(() =>
      checkTheme({ ...logo, font: { family: "F", files: [{ src: "l" }] } }, { l: b64(PNG) }),
    ).toThrow("no font");
  });

  it("refuses more than 2 MB together", () => {
    const names = ["logo", "logoDark", "icon"] as const;
    const files: Record<string, string> = {};
    for (const [i, n] of names.entries())
      files[n] = b64(Buffer.concat([PNG, Buffer.alloc(511 * 1024, i + 1)]));
    for (let i = 0; i < 4; i++) files[`f${i}`] = b64(font(300 * 1024, i + 1));
    expect(() =>
      checkTheme(
        {
          format: 1,
          name: "T",
          brand: { logo: "logo", logoDark: "logoDark", icon: "icon" },
          font: { family: "F", files: [0, 1, 2, 3].map((i) => ({ src: `f${i}` })) },
        },
        files,
      ),
    ).toThrow("2 MB together");
  });

  it("refuses names with line breaks or marks that turn text around", () => {
    expect(() => checkTheme({ format: 1, name: "a\nb" }, {})).toThrow("control characters");
    expect(() => checkTheme({ format: 1, name: "T", brand: { name: "a\u202eb" } }, {})).toThrow("control");
    expect(() => checkTheme({ format: 1, name: "a\ud800" }, {})).toThrow("control");
    expect(() => checkTheme({ format: 1, name: "\u200b" }, {})).toThrow("empty");
    expect(() => checkTheme({ format: 1, name: "  " }, {})).toThrow("empty");
  });
});
