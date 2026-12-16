/**
 * Calibrated abstention: UNDETERMINED verdict with structured reasons.
 *
 * Three cases: equal-priority conflict, missing fact / null extraction,
 * and no temporal authority. Each one is a place where the resolver used
 * to silently render `false`; now it explicitly says "I don't know" with
 * a machine-readable reason and the implicated names.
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
  if (!parsed.ast) throw new Error("parse failed");
  check(parsed.ast);
  const query = parsed.ast.declarations.find((d) => d.kind === "QueryDecl");
  if (!query || query.kind !== "QueryDecl") throw new Error("no query");
  const env = envFromJson(inputs ?? {}, query.asOf ?? "2026-04-18");
  return evaluate(parsed.ast, query, env);
}

describe("verdict shape", () => {
  it("clean true verdict on the canonical non_compete fixture", () => {
    const r = loadFixture("non_compete_fr", {
      parties: [{ name: "Alice", role: "employee" }],
      party: { name: "Alice", role: "employee" },
      clause: {
        duration: 18,
        scope: { reasonable: true },
        compensation_pct: 0.35,
      },
    });
    expect(r.verdict).toBe("true");
    expect(r.undetermined).toBeUndefined();
  });

  it("clean false verdict when a require fails on bound facts", () => {
    const r = loadFixture("non_compete_fr", {
      parties: [{ name: "Alice", role: "employee" }],
      party: { name: "Alice", role: "employee" },
      clause: {
        duration: 18,
        scope: { reasonable: true },
        compensation_pct: 0.12,
      },
    });
    expect(r.verdict).toBe("false");
    expect(r.undetermined).toBeUndefined();
  });
});

describe("UNDETERMINED — equal_priority_conflict", () => {
  it("two priority-50 rules disagreeing on the same target → abstain", () => {
    const r = loadFixture("equal_priority_clash", {
      contract: { is_consumer: true, is_employee: true, signed: true },
    });
    expect(r.verdict).toBe("undetermined");
    expect(r.undetermined?.reason).toBe("equal_priority_conflict");
    expect(r.undetermined?.implicates).toEqual(
      expect.arrayContaining(["clause_enforceable", "consumer_block"]),
    );
  });
});

describe("UNDETERMINED — null_extraction / missing_fact", () => {
  it("an unbound extracted fact → null_extraction", () => {
    const r = loadFixture("missing_fact", {});
    expect(r.verdict).toBe("undetermined");
    expect(r.undetermined?.reason).toBe("null_extraction");
    expect(r.undetermined?.implicates).toEqual(["clause"]);
  });
});

describe("UNDETERMINED — no_temporal_authority", () => {
  it("queried before any rule's from-date → abstain", () => {
    const r = loadFixture("no_temporal_authority", { clause: { ok: true } });
    expect(r.verdict).toBe("undetermined");
    expect(r.undetermined?.reason).toBe("no_temporal_authority");
    expect(r.undetermined?.implicates).toContain("reform_only");
  });
});
