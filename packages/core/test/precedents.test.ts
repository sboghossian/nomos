/**
 * `precedents_like(...)` — typed corpus retrieval primitive. Mirrors the
 * `extract<T>` pattern: without a host-injected resolver, the expression
 * evaluates to an empty list. With one bound, the resolver returns ranked
 * `{source, primary, date, similarity}` records.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  check,
  evaluateExpression,
  envFromJson,
  parse,
  type FactDecl,
  type PrecedentResolver,
} from "../src/index.js";

function loadProgram(name: string) {
  const src = readFileSync(
    new URL(`./fixtures/${name}.nomos`, import.meta.url),
    "utf8",
  );
  const parsed = parse(src);
  if (!parsed.ast) {
    const errs = [...parsed.lexErrors, ...parsed.parseErrors]
      .map((e) => e.message)
      .join("; ");
    throw new Error(`parse failed: ${errs}`);
  }
  const result = check(parsed.ast);
  return { ast: parsed.ast, diagnostics: result.diagnostics };
}

describe("precedents_like — parsing & checking", () => {
  it("parses without errors and binds rule + corpus name", () => {
    const { ast, diagnostics } = loadProgram("precedents");
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const fact = ast.declarations.find(
      (d): d is FactDecl =>
        d.kind === "FactDecl" && d.name === "analogous_cases",
    );
    expect(fact).toBeDefined();
    expect(fact!.value.kind).toBe("PrecedentsExpr");
    if (fact!.value.kind === "PrecedentsExpr") {
      expect(fact!.value.ruleName).toBe("non_compete_enforceable");
      expect(fact!.value.corpus).toBe("cass_soc");
    }
  });

  it("flags an unknown rule name", () => {
    const src = `type X { y: Float }
fact c = precedents_like(missing_rule, x)`;
    const parsed = parse(src);
    expect(parsed.ast).not.toBeNull();
    const result = check(parsed.ast!);
    expect(
      result.diagnostics.some(
        (d) =>
          d.severity === "error" && /precedents_like.*missing_rule/.test(d.message),
      ),
    ).toBe(true);
  });
});

describe("precedents_like — runtime", () => {
  it("returns empty list without a resolver bound", () => {
    const { ast } = loadProgram("precedents");
    const fact = ast.declarations.find(
      (d): d is FactDecl =>
        d.kind === "FactDecl" && d.name === "analogous_cases",
    )!;
    const env = envFromJson({ clause: { duration: 18 } }, "2026-04-18");
    const v = evaluateExpression(fact.value, env);
    expect(v).toEqual({ kind: "list", value: [] });
  });

  it("invokes the host resolver and shapes matches as objects", () => {
    const { ast } = loadProgram("precedents");
    const fact = ast.declarations.find(
      (d): d is FactDecl =>
        d.kind === "FactDecl" && d.name === "analogous_cases",
    )!;
    const seen: { ruleName: string; corpus: string | null }[] = [];
    const resolver: PrecedentResolver = (req) => {
      seen.push({ ruleName: req.ruleName, corpus: req.corpus });
      return [
        {
          source: "cass_soc",
          primary: "00-45135",
          date: "2002-07-10",
          similarity: 0.91,
        },
        {
          source: "cass_soc",
          primary: "11-12345",
          date: "2011-03-22",
          similarity: 0.78,
        },
      ];
    };
    const env = {
      ...envFromJson({ clause: { duration: 18 } }, "2026-04-18"),
      precedentResolver: resolver,
    };
    const v = evaluateExpression(fact.value, env);
    expect(seen).toEqual([
      { ruleName: "non_compete_enforceable", corpus: "cass_soc" },
    ]);
    expect(v.kind).toBe("list");
    if (v.kind !== "list") return;
    expect(v.value).toHaveLength(2);
    const first = v.value[0]!;
    expect(first.kind).toBe("object");
    if (first.kind !== "object") return;
    expect(first.value["source"]).toEqual({
      kind: "string",
      value: "cass_soc",
    });
    expect(first.value["similarity"]).toEqual({
      kind: "number",
      value: 0.91,
    });
    expect(first.value["date"]).toEqual({
      kind: "date",
      value: "2002-07-10",
    });
  });
});
