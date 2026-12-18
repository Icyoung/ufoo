"use strict";

const { sensitive, safeText, fileRisk } = require("../../../src/coordination/reviews/commitSafety");

const rustTests = body => "#[cfg(test)]\nmod tests {\n    #[test]\n    fn sample() {\n        " + body + "\n    }\n}\n";
const jsTest = body => "test('input validation', () => {\n  " + body + "\n});\n";
const patch = body => "diff --git a/f b/f\n@@ -0,0 +1,1 @@\n" + body.replace(/^/gm, "+");

describe("review credential screening", () => {
  test.each([
    ["wire.rs", 'let message = format!(\n    r#"{{"token":"{}"}}"#,\n    key\n);'],
    ["wire.rs", 'let message = format!(r#"{{"token":"{key}"}}"#);'],
    ["wire.rs", rustTests('let input = Input { token: "x".repeat(64), };')],
    ["validation.rs", rustTests('let data = json!({"token":"a".repeat(32), "other": {"token":"secret"}});')],
    ["docs/protocol.md", 'Example: `{"token":"…"}` or `{"token":"..."}`.'],
    ["schema.test.js", jsTest("assert.equal(validate({...valid, token: 'extra'}), undefined);")],
    ["test/schema.js", jsTest("const invalid = {...record, token: 'hidden'};")],
  ])("recognizes concrete examples in %s without withholding the entire file", (file, text) => {
    expect(sensitive(text, file)).toBe(false);
    expect(sensitive(patch(text), file)).toBe(false);
    expect(safeText(patch(text), file)).toContain("diff --git");
    expect(sensitive(text)).toBe(true);
  });

  test.each([
    ["wire.rs", 'let config = Config { token: "secret", };'],
    ["wire.rs", 'let data = json!({"token":"{}"});'],
    ["wire.rs", rustTests('let data = json!({"token":"secret", "token":"ab6t"});')],
    ["wire.rs", rustTests('let data = json!({"token":"x".repeat(64), "password":"s"});')],
    ["wire.rs", rustTests('let data = json!({"access_token":"secret"});')],
    ["wire.rs", rustTests('let data = json!({"token":"secret"});') + 'fn client() {\n    let x = json!({"token":"secret"});\n}'],
    ["schema.test.js", "const entry = {token:'hidden'};"],
    ["schema.js", jsTest("assert.equal(validate({...valid, token: 'extra'}), undefined);")],
    ["schema.test.js", jsTest("assert.equal(validate({...valid, token: 'x7M9'}), undefined);")],
    ["schema.test.js", jsTest("const record = {token: 'arbitrary'};")],
    ["docs/example.md", '`{"token":"…"}` followed by `{"token":"s9"}`.'],
    ["docs/example.md", '`{"token":"…"}` Bearer abcdefghijklmnop'],
    ["test/config.ini", "token=q!7"],
    ["docs/config.md", "-----BEGIN PRIVATE KEY-----"],
    ["config.json", '{"token":"…"}'],
    ["settings.js", "const token = 'example';"],
  ])("keeps credential protection in %s even alongside fixtures", (file, text) => {
    expect(sensitive(text, file)).toBe(true);
    expect(sensitive(patch(text), file)).toBe(true);
    expect(safeText(text, file)).toBe("[REDACTED]");
  });

  test("keeps credential file exclusions independent of content", () => {
    for (const name of [".env", "test/.env.sample", ".ssh/config", "secrets.yaml", "id_rsa", "docs/example.pem"]) {
      expect(fileRisk(name)).toBe("sensitive");
    }
  });

  test("a removed test scope cannot authorize a new token literal", () => {
    const change = 'diff --git a/a.rs b/a.rs\n@@ -1,3 +1,2 @@\n-#[cfg(test)]\n-mod tests {\n+mod client {\n+    let data = json!({"token":"secret"});\n';
    expect(sensitive(change, "a.rs")).toBe(true);
  });
});
