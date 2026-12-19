import { describe, expect, it } from "vitest";

import i18n from "./index";
import enChat from "./locales/en/chat.json";
import enCommon from "./locales/en/common.json";
import enErrors from "./locales/en/errors.json";
import enHome from "./locales/en/home.json";
import enSettings from "./locales/en/settings.json";
import arChat from "./locales/ar/chat.json";
import arCommon from "./locales/ar/common.json";
import arErrors from "./locales/ar/errors.json";
import arHome from "./locales/ar/home.json";
import arSettings from "./locales/ar/settings.json";

type Catalog = { [key: string]: string | Catalog };

const NAMESPACES: Record<string, { en: Catalog; ar: Catalog }> = {
  common: { en: enCommon, ar: arCommon },
  settings: { en: enSettings, ar: arSettings },
  chat: { en: enChat, ar: arChat },
  home: { en: enHome, ar: arHome },
  errors: { en: enErrors, ar: arErrors },
};

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

function flatten(catalog: Catalog, prefix = ""): Record<string, string> {
  return Object.entries(catalog).reduce<Record<string, string>>(
    (acc, [key, value]) => {
      if (typeof value === "string") {
        acc[`${prefix}${key}`] = value;
      } else {
        Object.assign(acc, flatten(value, `${prefix}${key}.`));
      }
      return acc;
    },
    {},
  );
}

// Arabic has six CLDR plural categories, so each English plural group is
// expanded in the Arabic catalog. Compare keys once the suffix is stripped.
const baseKey = (key: string) => key.replace(PLURAL_SUFFIX, "");
const baseKeys = (flat: Record<string, string>) =>
  [...new Set(Object.keys(flat).map(baseKey))].sort();

// Placeholders other than the count variable must match English in every
// plural form. The count may be omitted from zero/one/two forms, where Arabic
// grammar uses a noun form without a numeral.
const nonCountPlaceholders = (text: string) =>
  (text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? [])
    .map((p) => p.replace(/\s/g, ""))
    .filter((p) => p !== "{{count}}")
    .sort();

describe("Arabic locale", () => {
  it.each(Object.entries(NAMESPACES))(
    "%s has the same keys as English once plural forms are grouped",
    (_namespace, { en, ar }) => {
      expect(baseKeys(flatten(ar))).toEqual(baseKeys(flatten(en)));
    },
  );

  it.each(Object.entries(NAMESPACES))(
    "%s has all six Arabic plural forms for every English plural group",
    (_namespace, { en, ar }) => {
      const arKeys = new Set(Object.keys(flatten(ar)));
      const forms = ["zero", "one", "two", "few", "many", "other"];
      for (const key of Object.keys(flatten(en))) {
        if (!key.endsWith("_one")) continue;
        const group = key.slice(0, -"_one".length);
        for (const form of forms) {
          expect(arKeys.has(`${group}_${form}`), `${group}_${form}`).toBe(true);
        }
      }
    },
  );

  it.each(Object.entries(NAMESPACES))(
    "%s keeps placeholders from English in every plural form",
    (_namespace, { en, ar }) => {
      const enFlat = flatten(en);
      const arFlat = flatten(ar);
      for (const [key, value] of Object.entries(arFlat)) {
        expect(value.trim(), key).not.toBe("");
        if (!PLURAL_SUFFIX.test(key)) {
          expect(nonCountPlaceholders(value), key).toEqual(
            nonCountPlaceholders(enFlat[key]),
          );
          if (enFlat[key].includes("{{count}}")) {
            expect(value, key).toContain("{{count}}");
          }
          continue;
        }
        // Plural variants. The English source is the _other form. Numeral
        // placeholders are the only ones Arabic may omit, and only in the
        // zero/one/two forms where Arabic grammar drops the numeral.
        const enOther = enFlat[`${baseKey(key)}_other`];
        const numerals = new Set(["{{count}}", "{{credits}}"]);
        const placeholdersOf = (text: string) =>
          new Set(text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []);
        const enSet = placeholdersOf(enOther);
        const arSet = placeholdersOf(value);
        for (const placeholder of arSet) {
          expect(enSet.has(placeholder), `${key}: ${placeholder}`).toBe(true);
        }
        if (/_(few|many|other)$/.test(key)) {
          for (const placeholder of enSet) {
            expect(arSet.has(placeholder), `${key}: ${placeholder}`).toBe(true);
          }
        } else {
          const requiredInZeroOneTwo = [...enSet].filter(
            (placeholder) => !numerals.has(placeholder),
          );
          for (const placeholder of requiredInZeroOneTwo) {
            expect(arSet.has(placeholder), `${key}: ${placeholder}`).toBe(true);
          }
        }
      }
    },
  );

  it("registers every Arabic namespace with i18next and uses RTL-safe text", async () => {
    await i18n.changeLanguage("ar");
    try {
      expect(i18n.t("save", { ns: "common" })).toBe("حفظ");
      expect(i18n.t("title", { ns: "settings" })).toBe("الإعدادات");
      expect(i18n.t("newChat", { ns: "chat" })).toBe("محادثة جديدة");
      expect(i18n.t("openInNewWindow", { ns: "home" })).toBe(
        "فتح في نافذة جديدة",
      );
      expect(i18n.t("unknown", { ns: "errors" })).toBe("حدث خطأ غير معروف");
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("resolves Arabic plural categories", async () => {
    await i18n.changeLanguage("ar");
    try {
      expect(i18n.t("itemCount", { count: 0 })).toBe("لا توجد عناصر");
      expect(i18n.t("itemCount", { count: 1 })).toBe("عنصر واحد");
      expect(i18n.t("itemCount", { count: 2 })).toBe("عنصران");
      expect(i18n.t("itemCount", { count: 3 })).toBe("3 عناصر");
      expect(i18n.t("itemCount", { count: 11 })).toBe("11 عنصرًا");
      expect(i18n.t("itemCount", { count: 100 })).toBe("100 عنصر");
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});
