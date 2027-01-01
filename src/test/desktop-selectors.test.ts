// @vitest-environment node
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { load } from "cheerio";

// WebdriverIO uses Cheerio for static DOM queries. Its selector dependencies
// consume domutils both as ESM and through require(), outside the WebView.
const require = createRequire(import.meta.url);
const commonJS: typeof import("cheerio") = require("cheerio");

describe.each([["ES modules", load], ["CommonJS", commonJS.load]] as const)(
  "desktop selectors under %s",
  (_, parse) => {
    it("supports traversal, nested selectors and positional filters", () => {
      const $ = parse("<ul><li>A</li><li class='selected'><b>B</b></li><li>C</li></ul>");
      expect($("ul > li:has(b):not(:first-child)").text()).toBe("B");
      expect($("li:eq(1)").prev().text()).toBe("A");
      expect($("li").filter(".selected").next().text()).toBe("C");
      expect($("li").not(":first").text()).toBe("BC");
    });
  },
);
