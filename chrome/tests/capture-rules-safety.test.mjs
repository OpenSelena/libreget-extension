import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_REGEX_RULES,
  MAX_REGEX_LENGTH,
  compileRegexRules,
  validateRegexSafety,
} from "../src/capture-rules.js";

test("validateRegexSafety allows all shipped default rules", () => {
  for (const rule of DEFAULT_REGEX_RULES) {
    assert.equal(validateRegexSafety(rule.pattern), null, rule.pattern);
  }
  const compiled = compileRegexRules(DEFAULT_REGEX_RULES);
  assert.ok(compiled.every((r) => r.enabled && r.regex instanceof RegExp && !r.error));
});

test("compileRegexRules rejects catastrophic nested quantifiers and oversized patterns", () => {
  const cases = [
    "(a+)+$",
    "((a+))+",
    "((a|a))+$",
    "(?:(a|aa))+$",
    "(a?a?)+$",
    "(a?b?)*$",
    "(\\w?\\w?)+!",
    "(a?){30}a{30}",
    "(?=(a+))\\1+",
    "a{1,5}{1,5}",
    "(a*)*",
    "([^x]+)+",
    "(a|aa)+",
    "(\\w+){2,}",
    "a".repeat(MAX_REGEX_LENGTH + 1),
  ];
  for (const pattern of cases) {
    assert.ok(validateRegexSafety(pattern) !== null, `expected reject: ${pattern.slice(0, 30)}`);
    const [compiled] = compileRegexRules([{ pattern, flags: "i", action: "accept", enabled: true }]);
    assert.equal(compiled.enabled, false);
    assert.equal(compiled.regex, null);
    assert.ok(compiled.error);
  }
});
