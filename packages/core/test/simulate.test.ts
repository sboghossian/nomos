/**
 * Counterfactual replay — sweeps fact axes through the resolver and reports
 * decision boundaries. Nomos's structural answer to "LLMs can't reason about
 * causation" — we don't ask, we sweep.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  check,
  envFromJson,
  parse,
  simulate,
  type SimulateDecl,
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
  check(parsed.ast);
  const sim = parsed.ast.declarations.find(
    (d): d is SimulateDecl => d.kind === "SimulateDecl",
  );
  if (!sim) throw new Error("no simulate decl");
  return { ast: parsed.ast, sim };
}

describe("simulate — single axis (duration sweep)", () => {
  it("five samples produced, decision flips between 24 and 25", () => {
    const { ast, sim } = loadProgram("simulate_duration");
    const baseEnv = envFromJson(
      {
        clause: {
          duration: 18,
          scope: { reasonable: true },
          compensation_pct: 0.35,
        },
      },
      "2026-04-18",
    );
    const r = simulate(ast, sim, baseEnv);
    expect(r.target).toBe("non_compete_enforceable");
    expect(r.samples).toHaveLength(5);
    const verdicts = r.samples.map((s) => s.verdict);
    expect(verdicts).toEqual(["true", "true", "true", "false", "false"]);
    expect(r.boundaries).toHaveLength(1);
    expect(r.boundaries[0]!.path).toEqual(["clause", "duration"]);
    expect(r.boundaries[0]!.flip.from.value).toEqual({
      kind: "number",
      value: 24,
    });
    expect(r.boundaries[0]!.flip.to.value).toEqual({
      kind: "number",
      value: 25,
    });
    expect(r.boundaries[0]!.flip.from.verdict).toBe("true");
    expect(r.boundaries[0]!.flip.to.verdict).toBe("false");
  });
});

describe("simulate — two-axis Cartesian product", () => {
  it("3×2 sweep yields 6 samples; boundaries on each axis tracked separately", () => {
    const { ast, sim } = loadProgram("simulate_2axis");
    const baseEnv = envFromJson(
      { clause: { duration: 18, compensation_pct: 0.35 } },
      "2026-04-18",
    );
    const r = simulate(ast, sim, baseEnv);
    expect(r.samples).toHaveLength(6);

    // At comp=0.40: durations 18,24 → true; 30 → false. One flip.
    // At comp=0.20: all false (compensation requirement fails). No flips.
    const durationBoundaries = r.boundaries.filter(
      (b) => b.path.join(".") === "clause.duration",
    );
    expect(durationBoundaries).toHaveLength(1);

    // At duration=18: comp 0.20→0.40 flips false→true. Same at 24.
    // At duration=30: stays false (duration fails). No flip.
    const compBoundaries = r.boundaries.filter(
      (b) => b.path.join(".") === "clause.compensation_pct",
    );
    expect(compBoundaries.length).toBeGreaterThanOrEqual(2);
    for (const b of compBoundaries) {
      expect(b.holdingConstant).toHaveLength(1);
      expect(b.holdingConstant[0]!.path).toEqual(["clause", "duration"]);
    }
  });
});

describe("simulate — preserves the base environment", () => {
  it("does not mutate baseEnv.facts between samples", () => {
    const { ast, sim } = loadProgram("simulate_duration");
    const facts = {
      clause: {
        duration: 18,
        scope: { reasonable: true },
        compensation_pct: 0.35,
      },
    };
    const baseEnv = envFromJson(facts, "2026-04-18");
    simulate(ast, sim, baseEnv);
    // Re-evaluate using baseEnv — should still get the original duration.
    const clause = baseEnv.facts.get("clause");
    expect(clause?.kind).toBe("object");
    if (clause?.kind === "object") {
      expect(clause.value["duration"]).toEqual({ kind: "number", value: 18 });
    }
  });
});
