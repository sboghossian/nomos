/**
 * Action tier — embedding hosts use this to decide what level of human
 * verification a verdict needs. Composes by max: rule tier × query tier.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { check, evaluate, envFromJson, parse } from "../src/index.js";

function loadFixture(name: string, inputs?: Record<string, unknown>) {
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
  check(parsed.ast);
  const query = parsed.ast.declarations.find((d) => d.kind === "QueryDecl");
  if (!query || query.kind !== "QueryDecl") throw new Error("no query");
  const env = envFromJson(inputs ?? {}, query.asOf ?? "2026-04-18");
  return { ast: parsed.ast, result: evaluate(parsed.ast, query, env) };
}

describe("tier — defaults", () => {
  it("absent tier on rule and query → effective tier `advisory`", () => {
    const { result } = loadFixture("non_compete_fr", {
      parties: [{ name: "A", role: "employee" }],
      party: { name: "A", role: "employee" },
      clause: {
        duration: 18,
        scope: { reasonable: true },
        compensation_pct: 0.35,
      },
    });
    expect(result.tier).toBe("advisory");
  });
});

describe("tier — rule-level annotation", () => {
  it("rule tagged `tier filing` is parsed and surfaced", () => {
    const { ast, result } = loadFixture("tier_filing", {
      filing: { facts_complete: true, jurisdiction_match: true },
    });
    const rule = ast.declarations.find(
      (d) => d.kind === "RuleDecl" && d.name === "motion_to_dismiss",
    );
    expect(rule && rule.kind === "RuleDecl" ? rule.tier : null).toBe("filing");
    expect(result.tier).toBe("filing");
  });
});

describe("tier — max composition", () => {
  it("advisory rule + review query → review", () => {
    const { ast, result } = loadFixture("tier_query_override", {
      memo: { has_holding: true },
    });
    const query = ast.declarations.find((d) => d.kind === "QueryDecl");
    expect(query && query.kind === "QueryDecl" ? query.tier : null).toBe(
      "review",
    );
    expect(result.tier).toBe("review");
  });
});
