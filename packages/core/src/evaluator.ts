/**
 * Nomos evaluator (v0 — happy path + priority-based defeasibility).
 *
 * Given a parsed Program and an input Environment of fact bindings (JSON),
 * this evaluator:
 *
 *  1. Resolves the query's target rule by name.
 *  2. Finds all rules that might `defeats` the target (candidates).
 *  3. Evaluates each candidate's `when` guard + `requires` clauses.
 *  4. Resolves conflicts by priority: if a higher-priority defeater fires,
 *     the target is considered defeated (value = false, winningRule = defeater).
 *  5. Otherwise evaluates the target rule's requires; if all pass, result = true.
 *  6. Temporal validity: a rule with `from <date>` only applies if the query's
 *     `as of <date>` (or today) is >= that date.
 *  7. Every result carries a provenance chain — authorities, facts used,
 *     defeated rules — so callers can render a proof tree.
 *
 * v0 deliberately keeps specificity and recency out of scope. They arrive in
 * the next pass.
 */

import type {
  BinaryExpr,
  Expression,
  FactDecl,
  PredicateDecl,
  Program,
  QueryDecl,
  RuleDecl,
  SimulateDecl,
  Tier,
} from "./ast.js";

// ─── Values ────────────────────────────────────────────────────────────────

export type Value =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "date"; value: string }
  | { kind: "object"; value: Record<string, Value> }
  | { kind: "list"; value: Value[] }
  | { kind: "null" };

export const nullVal: Value = { kind: "null" };

// ─── Environment ───────────────────────────────────────────────────────────

export interface Env {
  /** Fact bindings, keyed by declaration name. Provided externally as JSON. */
  facts: Map<string, Value>;
  /** The query's `as of` date, or today. ISO YYYY-MM-DD. */
  asOf: string;
  /**
   * User-defined predicates, keyed by name. Populated automatically from
   * the program when `evaluate(...)` runs. `is` and call-expressions look
   * here first before falling back to field access.
   */
  predicates?: Map<string, PredicateDecl>;
  /**
   * Local lexical bindings, used while evaluating a predicate body. The
   * parameter name maps to the substituted argument value. Shadowed by
   * nested predicate calls as you'd expect.
   */
  locals?: Map<string, Value>;
  /**
   * Host-injected resolver for `precedents_like(...)` expressions. Mirrors
   * the LLM-bound pattern of `extract<T>`: without a resolver, the language
   * primitive evaluates to an empty list. The host wires up real corpus
   * retrieval (vector index, BM25, hybrid).
   */
  precedentResolver?: PrecedentResolver;
}

/**
 * The shape a host implements to back `precedents_like(rule, facts) using
 * corpus("name")`. Pure: takes the request, returns ranked precedents.
 *
 * Implementations are expected to be deterministic for a given (rule, facts,
 * corpus) tuple — Nomos's tests rely on that to assert output stability.
 */
export type PrecedentResolver = (req: PrecedentRequest) => PrecedentMatch[];

export interface PrecedentRequest {
  ruleName: string;
  /** Facts being matched, evaluated to runtime Values. */
  facts: Value;
  /** Corpus identifier from `using corpus("...")`. */
  corpus: string | null;
  /** As-of date — useful for filtering decided cases by recency. */
  asOf: string;
}

export interface PrecedentMatch {
  source: string;
  primary: string;
  date: string | null;
  similarity: number;
}

// ─── Result + provenance ───────────────────────────────────────────────────

export interface RuleTrace {
  rule: string;
  satisfied: boolean;
  /**
   * Each requires clause's result + the actual operand values that fed it.
   * `operands` captures the bindings that drove the check — e.g. for
   * `clause.duration <= 24`, operands = [{ expr: "clause.duration", value: 18 },
   * { expr: "24", value: 24 }]. This is what makes "why didn't this rule fire"
   * answerable without re-running.
   */
  requirements: {
    clause: string;
    satisfied: boolean;
    value: Value;
    operands: { expr: string; value: Value }[];
  }[];
  /** Authority citation strings from the rule. */
  authorities: string[];
  /** Reason the rule didn't apply, if applicable (out of temporal range, etc.). */
  skippedReason?: string;
}

export interface EvalResult {
  /**
   * The structured verdict. `"undetermined"` is calibrated abstention — the
   * system declines to commit because the facts or authorities don't support
   * a decision. Always read `verdict` first; `value` is kept for back-compat
   * (`true`/`false` map to bool, `undetermined` maps to bool false).
   */
  verdict: "true" | "false" | "undetermined";
  /** Reason for an `undetermined` verdict. Absent on true/false. */
  undetermined?: UndeterminedInfo;
  /** The final value of the query — true/false for predicate rules. */
  value: Value;
  /** The rule whose verdict carried. */
  winningRule: string | null;
  /** Rules that were defeated by the winner (if any). */
  defeatedRules: string[];
  /** Authorities backing the winning rule. */
  authorities: string[];
  /** Every candidate rule and how it fared — the proof tree, flattened. */
  traces: RuleTrace[];
  /** As-of date used for temporal resolution. */
  asOf: string;
  /**
   * Effective action tier — max of the winning rule's tier and the query's
   * tier (advisory < review < filing). Always defined; defaults to
   * `"advisory"` when neither side declared a tier. Embedding hosts use
   * this to decide what level of human verification a verdict needs.
   */
  tier: Tier;
  /**
   * Why the winner won: human-readable explanation of the defeasibility
   * resolution. Undefined when only one rule fired (no conflict).
   */
  tiebreaker?: TiebreakerExplanation;
}

/**
 * Numeric ranking of action tiers, low → high. Higher tier wins when two
 * tiers compose (rule × query, or two stacked queries in the future).
 */
const TIER_RANK: Record<Tier, number> = {
  advisory: 0,
  review: 1,
  filing: 2,
};

/** Compose two tiers: max wins. Null/undefined collapses to `"advisory"`. */
function maxTier(a: Tier | null | undefined, b: Tier | null | undefined): Tier {
  const ra = a ? TIER_RANK[a] : 0;
  const rb = b ? TIER_RANK[b] : 0;
  if (ra >= rb) return a ?? "advisory";
  return b ?? "advisory";
}

/**
 * Why the resolver couldn't commit to true or false. Each reason is
 * machine-readable so an embedding host can route accordingly.
 *
 *   - `missing_fact`            — a required fact identifier was unbound.
 *   - `null_extraction`         — an extract<T>(...) bridge produced null
 *                                 (LLM not run, or extraction failed).
 *   - `equal_priority_conflict` — two or more fired rules tied on priority,
 *                                 specificity, recency, AND declaration order
 *                                 in a way that signals a genuine clash
 *                                 (different verdicts on the same target).
 *   - `no_temporal_authority`   — the only candidate that could decide was
 *                                 skipped because it's outside the as-of date,
 *                                 and no other rule applies.
 */
export interface UndeterminedInfo {
  reason:
    | "missing_fact"
    | "null_extraction"
    | "equal_priority_conflict"
    | "no_temporal_authority";
  /** A short human-readable explanation suitable for proof-tree rendering. */
  detail: string;
  /** Names of rules / facts implicated in the abstention, when applicable. */
  implicates: string[];
}

export interface TiebreakerExplanation {
  /** Rank-ordered candidates with their scores. */
  candidates: {
    rule: string;
    priority: number;
    specificity: number;
    from: string | null;
    declIndex: number;
  }[];
  /** Which criterion decided the contest: priority, specificity, recency, lex posterior. */
  decidedBy: "priority" | "specificity" | "recency" | "lex-posterior";
  /** Short sentence describing the winning margin. */
  summary: string;
}

// ─── Entry point ───────────────────────────────────────────────────────────

export function evaluate(
  program: Program,
  query: QueryDecl,
  env: Env,
): EvalResult {
  // Collect user-defined predicates once so IsExpr / CallExpr can resolve
  // them. This is cheap — programs have dozens of predicates at most.
  if (!env.predicates) {
    env = { ...env, predicates: new Map() };
    for (const d of program.declarations) {
      if (d.kind === "PredicateDecl") env.predicates!.set(d.name, d);
    }
  }
  // The v0 query shape is a bare identifier referring to a rule name.
  // (Call-syntax queries like `rule(args)` arrive with explicit rule params.)
  const target = resolveQueryTarget(query);
  if (!target) {
    return {
      verdict: "false",
      value: { kind: "bool", value: false },
      winningRule: null,
      defeatedRules: [],
      authorities: [],
      traces: [],
      asOf: env.asOf,
      tier: maxTier(query.tier, null),
    };
  }

  const rules = program.declarations.filter(
    (d): d is RuleDecl => d.kind === "RuleDecl",
  );
  const targetRule = rules.find((r) => r.name === target);
  if (!targetRule) {
    return {
      verdict: "false",
      value: { kind: "bool", value: false },
      winningRule: null,
      defeatedRules: [],
      authorities: [],
      traces: [
        {
          rule: target,
          satisfied: false,
          requirements: [],
          authorities: [],
          skippedReason: `rule "${target}" is not declared`,
        },
      ],
      asOf: env.asOf,
      tier: maxTier(query.tier, null),
    };
  }

  // Candidates: the target rule itself plus any rule that declares
  // `defeats <target>` (defeaters get priority via their priority field).
  const defeaters = rules.filter((r) => r.defeats.includes(target));
  const candidates = [targetRule, ...defeaters];

  const traces: RuleTrace[] = [];
  const fired: { rule: RuleDecl; trace: RuleTrace }[] = [];

  for (const rule of candidates) {
    const trace = evaluateRule(rule, env);
    traces.push(trace);
    if (trace.satisfied && !trace.skippedReason) {
      fired.push({ rule, trace });
    }
  }

  if (fired.length === 0) {
    // Nothing fired. Two cases that warrant `undetermined`:
    //   1. Every candidate was skipped due to temporal scope.
    //   2. A required fact is missing (unbound in env.facts).
    // Otherwise the rule simply didn't apply on these facts → false.
    const allSkipped =
      candidates.length > 0 && traces.every((t) => !!t.skippedReason);
    const allTemporal =
      allSkipped &&
      traces.every((t) =>
        (t.skippedReason ?? "").startsWith("rule valid only from"),
      );
    if (allTemporal) {
      const skipped = traces.map((t) => t.rule);
      return {
        verdict: "undetermined",
        undetermined: {
          reason: "no_temporal_authority",
          detail: `every candidate rule for "${target}" is outside the as-of date ${env.asOf}; no authority applies.`,
          implicates: skipped,
        },
        value: { kind: "bool", value: false },
        winningRule: null,
        defeatedRules: [],
        authorities: [],
        traces,
        asOf: env.asOf,
        tier: maxTier(query.tier, targetRule.tier),
      };
    }

    // Detect missing facts: walk every requirement that failed, find any
    // operand whose expression refers to a fact identifier that isn't bound
    // (or whose member root resolves to null).
    const missing = detectMissingFacts(traces, program, env);
    if (missing.length > 0) {
      const factDecl = program.declarations.find(
        (d): d is FactDecl =>
          d.kind === "FactDecl" && missing.includes(d.name),
      );
      const reason: UndeterminedInfo["reason"] =
        factDecl && factDecl.value.kind === "ExtractExpr"
          ? "null_extraction"
          : "missing_fact";
      return {
        verdict: "undetermined",
        undetermined: {
          reason,
          detail:
            reason === "null_extraction"
              ? `extracted fact ${missing.map((m) => `"${m}"`).join(", ")} is null — LLM extraction unbound or returned null.`
              : `required fact ${missing.map((m) => `"${m}"`).join(", ")} is unbound; cannot evaluate.`,
          implicates: missing,
        },
        value: { kind: "bool", value: false },
        winningRule: null,
        defeatedRules: [],
        authorities: [],
        traces,
        asOf: env.asOf,
        tier: maxTier(query.tier, targetRule.tier),
      };
    }

    return {
      verdict: "false",
      value: { kind: "bool", value: false },
      winningRule: null,
      defeatedRules: [],
      authorities: [],
      traces,
      asOf: env.asOf,
      tier: maxTier(query.tier, targetRule.tier),
    };
  }

  // ─── Defeasibility resolution ───────────────────────────────────────
  //
  // Classical legal maxims, in descending precedence:
  //   1. Priority    — user-declared `priority N`. Higher wins.
  //   2. Specificity — lex specialis. More requires/when/defeats → more specific.
  //   3. Recency     — lex posterior. Later `from` date wins.
  //   4. Decl order  — last-declared wins (final fallback).
  //
  // Each fired candidate gets a composite score, we sort, we record which
  // criterion decided it so the UI can show a proof of the tiebreak itself.

  const ruleIndex = new Map(rules.map((r, i) => [r.name, i]));

  const scored = fired.map(({ rule, trace }) => ({
    rule,
    trace,
    priority: rule.priority,
    specificity: specificityOf(rule),
    from: rule.from,
    declIndex: ruleIndex.get(rule.name) ?? 0,
  }));

  scored.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.specificity !== b.specificity) return b.specificity - a.specificity;
    // Compare `from` lexicographically (ISO dates are lexicographic-sortable).
    // Rules without a `from` get ranked as older (loses the tiebreak).
    const af = a.from ?? "";
    const bf = b.from ?? "";
    if (af !== bf) return bf.localeCompare(af);
    return b.declIndex - a.declIndex;
  });

  const winner = scored[0]!;
  const targetIsWinner = winner.rule.name === target;
  const defeated: string[] = [];
  if (!targetIsWinner && winner.rule.defeats.includes(target)) {
    defeated.push(target);
  }

  // Build the tiebreaker explanation only when there's a real conflict.
  let tiebreaker: TiebreakerExplanation | undefined;
  if (scored.length > 1) {
    const runner = scored[1]!;
    let decidedBy: TiebreakerExplanation["decidedBy"] = "lex-posterior";
    let summary = "";
    if (winner.priority !== runner.priority) {
      decidedBy = "priority";
      summary = `"${winner.rule.name}" priority ${winner.priority} beats "${runner.rule.name}" priority ${runner.priority}.`;
    } else if (winner.specificity !== runner.specificity) {
      decidedBy = "specificity";
      summary = `lex specialis — "${winner.rule.name}" is more specific (${winner.specificity} signals) than "${runner.rule.name}" (${runner.specificity}).`;
    } else if ((winner.from ?? "") !== (runner.from ?? "")) {
      decidedBy = "recency";
      summary = `lex posterior — "${winner.rule.name}" (from ${winner.from ?? "—"}) is more recent than "${runner.rule.name}" (from ${runner.from ?? "—"}).`;
    } else {
      summary = `tied on priority/specificity/recency — last-declared wins: "${winner.rule.name}".`;
    }
    tiebreaker = {
      candidates: scored.map((s) => ({
        rule: s.rule.name,
        priority: s.priority,
        specificity: s.specificity,
        from: s.from,
        declIndex: s.declIndex,
      })),
      decidedBy,
      summary,
    };
  }

  // Equal-priority conflict: two or more rules fired, they disagree on the
  // verdict (target vs defeater), AND they tied through every defeasibility
  // criterion except declaration order. Declaration order alone is not a
  // defensible legal answer — abstain.
  let verdict: "true" | "false" | "undetermined" = targetIsWinner
    ? "true"
    : "false";
  let undetermined: UndeterminedInfo | undefined;
  if (scored.length > 1) {
    const winnerVerdict = winner.rule.name === target;
    const otherFiredDisagrees = scored
      .slice(1)
      .some(({ rule }) => (rule.name === target) !== winnerVerdict);
    if (otherFiredDisagrees) {
      const runner = scored[1]!;
      const tiedAllButDecl =
        winner.priority === runner.priority &&
        winner.specificity === runner.specificity &&
        (winner.from ?? "") === (runner.from ?? "");
      if (tiedAllButDecl) {
        verdict = "undetermined";
        undetermined = {
          reason: "equal_priority_conflict",
          detail: `"${winner.rule.name}" and "${runner.rule.name}" tied on priority, specificity, and from-date; declaration order alone decided — not a defensible legal answer.`,
          implicates: [winner.rule.name, runner.rule.name],
        };
      }
    }
  }

  const result: EvalResult = {
    verdict,
    value: { kind: "bool", value: verdict === "true" },
    winningRule: winner.rule.name,
    defeatedRules: defeated,
    authorities: winner.trace.authorities,
    traces,
    asOf: env.asOf,
    tier: maxTier(query.tier, winner.rule.tier),
  };
  if (undetermined) result.undetermined = undetermined;
  if (tiebreaker) result.tiebreaker = tiebreaker;
  return result;
}

/**
 * Walk the failed-requirement operands and surface fact identifiers that
 * resolved to null because they're unbound in the env. We only report a fact
 * as "missing" if (a) it's the root of the failing operand expression and
 * (b) it isn't in env.facts.
 *
 * Note: this is intentionally conservative — a fact bound to an explicit
 * null-shaped object is still considered "present" and won't trigger
 * abstention.
 */
function detectMissingFacts(
  traces: RuleTrace[],
  program: Program,
  env: Env,
): string[] {
  const factNames = new Set(
    program.declarations
      .filter((d) => d.kind === "FactDecl")
      .map((d) => (d as FactDecl).name),
  );
  const missing = new Set<string>();
  for (const t of traces) {
    for (const req of t.requirements) {
      if (req.satisfied) continue;
      for (const op of req.operands) {
        // The operand's `expr` field is a snippet like "clause.duration" or
        // "party". Take the root identifier (before any "."), and if it's a
        // declared fact and not in env.facts, flag it.
        const root = op.expr.split(".")[0]!.split("[")[0]!.trim();
        if (!factNames.has(root)) continue;
        if (env.facts.has(root)) continue;
        missing.add(root);
      }
    }
  }
  return [...missing];
}

/**
 * Specificity score — a rough proxy for "how narrow is this rule".
 * More signals → higher specificity → wins lex-specialis tiebreaks.
 *
 *   requires clause      +1 each
 *   when guard           +2 (a hard precondition on context)
 *   defeats declaration  +1 each (explicit override signals specificity)
 */
function specificityOf(rule: RuleDecl): number {
  return rule.requires.length + (rule.when ? 2 : 0) + rule.defeats.length;
}

// ─── Rule evaluation ───────────────────────────────────────────────────────

function evaluateRule(rule: RuleDecl, env: Env): RuleTrace {
  const base: RuleTrace = {
    rule: rule.name,
    satisfied: false,
    requirements: [],
    authorities: rule.authorities.map((a) => a.canonical),
  };

  // Temporal validity: if the rule has a `from` date, skip when the query
  // is before it.
  if (rule.from && env.asOf < rule.from) {
    return {
      ...base,
      skippedReason: `rule valid only from ${rule.from}; query as of ${env.asOf}`,
    };
  }

  // `when` guard. If present, must evaluate to truthy.
  if (rule.when) {
    const guardOperands = operandsOf(rule.when, env);
    const guardValue = evaluateExpression(rule.when, env);
    if (!isTruthy(guardValue)) {
      return {
        ...base,
        skippedReason: `when-guard failed`,
        requirements: [
          {
            clause: snippet(rule.when),
            satisfied: false,
            value: guardValue,
            operands: guardOperands,
          },
        ],
      };
    }
  }

  // requires clauses — all must pass.
  const requirements: RuleTrace["requirements"] = [];
  let allSatisfied = true;
  for (const req of rule.requires) {
    const operands = operandsOf(req, env);
    const v = evaluateExpression(req, env);
    const ok = isTruthy(v);
    requirements.push({
      clause: snippet(req),
      satisfied: ok,
      value: v,
      operands,
    });
    if (!ok) allSatisfied = false;
  }

  return {
    ...base,
    satisfied: allSatisfied,
    requirements,
  };
}

/**
 * Capture the operand values that a boolean expression depends on, so the
 * proof tree can surface concrete values next to failing requirements.
 * For `clause.duration <= 24` with duration=12, returns:
 *   [{ expr: "clause.duration", value: 12 }, { expr: "24", value: 24 }]
 *
 * Literals are included for symmetry — they're easy to eyeball and avoid
 * asymmetric rendering. `&&` / `||` recurse into both sides (useful for
 * compound conditions). `is` captures only the subject.
 */
function operandsOf(
  expr: Expression,
  env: Env,
): { expr: string; value: Value }[] {
  switch (expr.kind) {
    case "BinaryExpr":
      if (expr.op === "&&" || expr.op === "||") {
        return [...operandsOf(expr.left, env), ...operandsOf(expr.right, env)];
      }
      return [
        { expr: snippet(expr.left), value: evaluateExpression(expr.left, env) },
        {
          expr: snippet(expr.right),
          value: evaluateExpression(expr.right, env),
        },
      ];
    case "IsExpr":
      return [
        {
          expr: snippet(expr.subject),
          value: evaluateExpression(expr.subject, env),
        },
      ];
    case "UnaryExpr":
      // Show what we're negating, plus its truthiness.
      return operandsOf(expr.operand, env);
    case "IdentExpr":
    case "MemberExpr":
    case "IndexExpr":
    case "CallExpr":
      return [{ expr: snippet(expr), value: evaluateExpression(expr, env) }];
    default:
      return [];
  }
}

// ─── Expression evaluator ──────────────────────────────────────────────────

export function evaluateExpression(expr: Expression, env: Env): Value {
  switch (expr.kind) {
    case "NumberLit":
      return { kind: "number", value: expr.value };
    case "StringLit":
      return { kind: "string", value: expr.value };
    case "BoolLit":
      return { kind: "bool", value: expr.value };
    case "DateLit":
      return { kind: "date", value: expr.value };
    case "DurationLit":
      // Canonical runtime representation: months as a number, so Duration
      // comparisons (`clause.duration <= 24`) Just Work.
      return { kind: "number", value: expr.months };

    case "IdentExpr": {
      // Local (predicate parameter) wins over facts.
      const local = env.locals?.get(expr.name);
      if (local) return local;
      const f = env.facts.get(expr.name);
      if (f) return f;
      // Unbound identifier → null (with a trace-friendly shape).
      return nullVal;
    }

    case "MemberExpr": {
      const obj = evaluateExpression(expr.object, env);
      if (obj.kind !== "object") return nullVal;
      return obj.value[expr.property] ?? nullVal;
    }

    case "IndexExpr": {
      const obj = evaluateExpression(expr.object, env);
      const idx = evaluateExpression(expr.index, env);
      if (obj.kind === "list" && idx.kind === "number") {
        return obj.value[idx.value] ?? nullVal;
      }
      if (obj.kind === "object" && idx.kind === "string") {
        return obj.value[idx.value] ?? nullVal;
      }
      return nullVal;
    }

    case "CallExpr": {
      // User-defined predicates: reasonable_scope(x) -> run body with
      // param bound to evaluateExpression(x).
      if (expr.callee.kind === "IdentExpr") {
        const pred = env.predicates?.get(expr.callee.name);
        if (pred && expr.args.length > 0) {
          const argVal = evaluateExpression(expr.args[0]!, env);
          return invokePredicate(pred, argVal, env);
        }
      }
      // Otherwise (authority citations, unknown calls) — not yet invoked.
      return nullVal;
    }

    case "BinaryExpr":
      return evaluateBinary(expr, env);

    case "UnaryExpr": {
      // Only negation for now; extend when we add unary minus etc.
      const inner = evaluateExpression(expr.operand, env);
      return { kind: "bool", value: !isTruthy(inner) };
    }

    case "IsExpr": {
      // `x is <name>` — resolve <name> first as a user-defined predicate,
      // then fall back to boolean field access on the subject object.
      const subj = evaluateExpression(expr.subject, env);
      const pred = env.predicates?.get(expr.predicate);
      if (pred) {
        return invokePredicate(pred, subj, env);
      }
      if (subj.kind === "object") {
        const v = subj.value[expr.predicate];
        return { kind: "bool", value: v ? isTruthy(v) : false };
      }
      return { kind: "bool", value: false };
    }

    case "ExtractExpr":
      // Not runnable without an LLM. Evaluator expects the *value* to already
      // be bound in env.facts by the host; if we get here, the host didn't
      // bind it and we return null.
      return nullVal;

    case "PrecedentsExpr": {
      const factsValue = evaluateExpression(expr.facts, env);
      if (!env.precedentResolver) {
        return { kind: "list", value: [] };
      }
      const matches = env.precedentResolver({
        ruleName: expr.ruleName,
        facts: factsValue,
        corpus: expr.corpus,
        asOf: env.asOf,
      });
      return {
        kind: "list",
        value: matches.map(matchToValue),
      };
    }
  }
}

function matchToValue(m: PrecedentMatch): Value {
  return {
    kind: "object",
    value: {
      source: { kind: "string", value: m.source },
      primary: { kind: "string", value: m.primary },
      date:
        m.date !== null
          ? { kind: "date", value: m.date }
          : { kind: "null" },
      similarity: { kind: "number", value: m.similarity },
    },
  };
}

/**
 * Invoke a user-defined predicate by substituting its parameter with
 * `arg` and evaluating the body. A fresh `locals` map is created so
 * recursive calls don't clobber each other.
 */
function invokePredicate(pred: PredicateDecl, arg: Value, env: Env): Value {
  const locals = new Map<string, Value>(env.locals ?? []);
  locals.set(pred.param, arg);
  const result = evaluateExpression(pred.body, { ...env, locals });
  // Coerce non-bool results to bool so predicates always return a boolean.
  return result.kind === "bool"
    ? result
    : { kind: "bool", value: isTruthy(result) };
}

function evaluateBinary(expr: BinaryExpr, env: Env): Value {
  const left = evaluateExpression(expr.left, env);
  const right = evaluateExpression(expr.right, env);

  if (expr.op === "&&")
    return { kind: "bool", value: isTruthy(left) && isTruthy(right) };
  if (expr.op === "||")
    return { kind: "bool", value: isTruthy(left) || isTruthy(right) };

  const l = numeric(left);
  const r = numeric(right);

  if (expr.op === "==")
    return { kind: "bool", value: equalValues(left, right) };
  if (expr.op === "!=")
    return { kind: "bool", value: !equalValues(left, right) };
  if (l !== null && r !== null) {
    if (expr.op === "<=") return { kind: "bool", value: l <= r };
    if (expr.op === ">=") return { kind: "bool", value: l >= r };
    if (expr.op === "<") return { kind: "bool", value: l < r };
    if (expr.op === ">") return { kind: "bool", value: l > r };
  }
  return { kind: "bool", value: false };
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function numeric(v: Value): number | null {
  if (v.kind === "number") return v.value;
  return null;
}

function equalValues(a: Value, b: Value): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "number" && b.kind === "number") return a.value === b.value;
  if (a.kind === "string" && b.kind === "string") return a.value === b.value;
  if (a.kind === "bool" && b.kind === "bool") return a.value === b.value;
  if (a.kind === "date" && b.kind === "date") return a.value === b.value;
  return false;
}

function isTruthy(v: Value): boolean {
  switch (v.kind) {
    case "bool":
      return v.value;
    case "number":
      return v.value !== 0;
    case "string":
      return v.value.length > 0;
    case "list":
      return v.value.length > 0;
    case "object":
      return Object.keys(v.value).length > 0;
    case "date":
      return true;
    case "null":
      return false;
  }
}

/** Short human-readable snippet of an expression (for traces). */
function snippet(expr: Expression): string {
  switch (expr.kind) {
    case "NumberLit":
      return String(expr.value);
    case "StringLit":
      return JSON.stringify(expr.value);
    case "BoolLit":
      return String(expr.value);
    case "DateLit":
      return expr.value;
    case "DurationLit":
      return `${expr.rawValue}.${expr.unit}${expr.rawValue === 1 ? "" : "s"}`;
    case "IdentExpr":
      return expr.name;
    case "MemberExpr":
      return `${snippet(expr.object)}.${expr.property}`;
    case "BinaryExpr":
      return `${snippet(expr.left)} ${expr.op} ${snippet(expr.right)}`;
    case "IsExpr":
      return `${snippet(expr.subject)} is ${expr.predicate}`;
    case "CallExpr":
      return `${snippet(expr.callee)}(…)`;
    case "IndexExpr":
      return `${snippet(expr.object)}[${snippet(expr.index)}]`;
    case "UnaryExpr":
      return `${expr.op}${snippet(expr.operand)}`;
    case "ExtractExpr":
      return `extract<…>`;
    case "PrecedentsExpr":
      return `precedents_like(${expr.ruleName}, …)`;
  }
}

function resolveQueryTarget(query: QueryDecl): string | null {
  const e = query.expression;
  if (e.kind === "IdentExpr") return e.name;
  if (e.kind === "CallExpr" && e.callee.kind === "IdentExpr")
    return e.callee.name;
  return null;
}

// ─── JSON → Value ──────────────────────────────────────────────────────────

/**
 * Convert a plain-JSON value to a Nomos `Value`. Used to load fact bindings
 * from `.input.json` files.
 */
export function fromJson(json: unknown): Value {
  if (json === null || json === undefined) return nullVal;
  if (typeof json === "boolean") return { kind: "bool", value: json };
  if (typeof json === "number") return { kind: "number", value: json };
  if (typeof json === "string") {
    // Try to detect ISO dates.
    if (/^\d{4}-\d{2}-\d{2}$/.test(json)) return { kind: "date", value: json };
    return { kind: "string", value: json };
  }
  if (Array.isArray(json)) {
    return { kind: "list", value: json.map(fromJson) };
  }
  if (typeof json === "object") {
    const out: Record<string, Value> = {};
    for (const [k, v] of Object.entries(json as object)) out[k] = fromJson(v);
    return { kind: "object", value: out };
  }
  return nullVal;
}

/**
 * Load a plain object of fact bindings into an Env.
 */
export function envFromJson(
  bindings: Record<string, unknown>,
  asOf: string,
): Env {
  const facts = new Map<string, Value>();
  for (const [name, value] of Object.entries(bindings)) {
    facts.set(name, fromJson(value));
  }
  return { facts, asOf };
}

// ─── Simulate (counterfactual replay) ──────────────────────────────────────

export interface SimulateSample {
  /** The perturbations applied for this sample, in axis order. */
  perturbations: { path: string[]; value: Value }[];
  /** The verdict + winning rule for this perturbed run. */
  verdict: EvalResult["verdict"];
  winningRule: string | null;
  /**
   * Reason the resolver abstained, if `verdict === "undetermined"`. Useful
   * for spotting "which inputs make us unable to decide" — sometimes more
   * actionable than the boundary itself.
   */
  undetermined?: UndeterminedInfo;
}

export interface SimulateBoundary {
  /** Which axis flipped — by dotted path. */
  path: string[];
  /** The pair of adjacent values whose verdicts differ. */
  flip: {
    from: { value: Value; verdict: EvalResult["verdict"] };
    to: { value: Value; verdict: EvalResult["verdict"] };
  };
  /**
   * The other-axis context held constant for this flip. Empty if there's
   * only one axis.
   */
  holdingConstant: { path: string[]; value: Value }[];
}

export interface SimulateResult {
  target: string;
  asOf: string;
  axes: { path: string[]; values: Value[] }[];
  samples: SimulateSample[];
  boundaries: SimulateBoundary[];
}

/**
 * Run a `simulate` block: sweep its axes' Cartesian product against the base
 * environment, evaluating the target rule under each perturbation. Reports
 * every sample plus any decision boundaries (adjacent samples on a single
 * axis that flipped). This is Nomos's structural answer to "LLMs can't
 * reason about causation" — we don't ask, we sweep.
 *
 * Multiple axes form a Cartesian product; sample count grows multiplicatively.
 * Callers are responsible for keeping axes' value lists short.
 */
export function simulate(
  program: Program,
  decl: SimulateDecl,
  baseEnv: Env,
): SimulateResult {
  const asOf = decl.asOf ?? baseEnv.asOf;
  const axesEvaluated = decl.axes.map((axis) => ({
    path: axis.path,
    values: axis.values.map((expr) =>
      evaluateExpression(expr, { ...baseEnv, asOf }),
    ),
  }));

  const samples: SimulateSample[] = [];
  for (const combo of cartesian(axesEvaluated)) {
    const perturbedFacts = applyPerturbations(baseEnv.facts, combo);
    const env: Env = { facts: perturbedFacts, asOf };
    const synthQuery = synthesizeQuery(decl.target, asOf);
    const r = evaluate(program, synthQuery, env);
    const sample: SimulateSample = {
      perturbations: combo,
      verdict: r.verdict,
      winningRule: r.winningRule,
    };
    if (r.undetermined) sample.undetermined = r.undetermined;
    samples.push(sample);
  }

  return {
    target: decl.target,
    asOf,
    axes: axesEvaluated,
    samples,
    boundaries: detectBoundaries(axesEvaluated, samples),
  };
}

/** Cartesian product over the axes; preserves per-axis ordering. */
function cartesian(
  axes: { path: string[]; values: Value[] }[],
): { path: string[]; value: Value }[][] {
  if (axes.length === 0) return [[]];
  const [head, ...rest] = axes;
  const tail = cartesian(rest);
  const out: { path: string[]; value: Value }[][] = [];
  for (const v of head!.values) {
    for (const t of tail) {
      out.push([{ path: head!.path, value: v }, ...t]);
    }
  }
  return out;
}

/**
 * Apply a list of perturbations to a copy of the base facts. Each
 * perturbation is a (dotted-path, value) pair; we deep-clone the path so the
 * baseline isn't mutated.
 */
function applyPerturbations(
  baseFacts: Map<string, Value>,
  perturbations: { path: string[]; value: Value }[],
): Map<string, Value> {
  // Cheap deep clone of the relevant root facts only.
  const next = new Map<string, Value>(baseFacts);
  for (const { path, value } of perturbations) {
    const [root, ...rest] = path;
    if (!root) continue;
    if (rest.length === 0) {
      next.set(root, value);
      continue;
    }
    const cloned = cloneObject(next.get(root) ?? { kind: "object", value: {} });
    setDeep(cloned, rest, value);
    next.set(root, cloned);
  }
  return next;
}

function cloneObject(v: Value): Value {
  if (v.kind !== "object") return { kind: "object", value: {} };
  const out: Record<string, Value> = {};
  for (const [k, sub] of Object.entries(v.value)) {
    out[k] = sub.kind === "object" ? cloneObject(sub) : sub;
  }
  return { kind: "object", value: out };
}

function setDeep(target: Value, path: string[], value: Value): void {
  if (target.kind !== "object") return;
  const [head, ...rest] = path;
  if (!head) return;
  if (rest.length === 0) {
    target.value[head] = value;
    return;
  }
  const child = target.value[head];
  const nextChild: Value =
    child && child.kind === "object"
      ? child
      : { kind: "object", value: {} as Record<string, Value> };
  if (nextChild.kind === "object") {
    target.value[head] = nextChild;
    setDeep(nextChild, rest, value);
  }
}

/**
 * Detect adjacent verdict flips per axis. For each axis, group samples by
 * the values held constant on the *other* axes; within each group, walk the
 * axis's value list in order and emit a boundary wherever the verdict
 * changes between neighbors.
 */
function detectBoundaries(
  axes: { path: string[]; values: Value[] }[],
  samples: SimulateSample[],
): SimulateBoundary[] {
  const boundaries: SimulateBoundary[] = [];
  for (let axisIdx = 0; axisIdx < axes.length; axisIdx++) {
    const axis = axes[axisIdx]!;
    const otherIdxs = axes.map((_, i) => i).filter((i) => i !== axisIdx);
    const groups = groupBySignature(samples, otherIdxs);
    for (const group of groups.values()) {
      const ordered = orderByAxis(group, axisIdx, axis.values);
      for (let i = 1; i < ordered.length; i++) {
        const prev = ordered[i - 1]!;
        const cur = ordered[i]!;
        if (prev.verdict !== cur.verdict) {
          boundaries.push({
            path: axis.path,
            flip: {
              from: {
                value: prev.perturbations[axisIdx]!.value,
                verdict: prev.verdict,
              },
              to: {
                value: cur.perturbations[axisIdx]!.value,
                verdict: cur.verdict,
              },
            },
            holdingConstant: otherIdxs.map((i) => ({
              path: axes[i]!.path,
              value: cur.perturbations[i]!.value,
            })),
          });
        }
      }
    }
  }
  return boundaries;
}

function groupBySignature(
  samples: SimulateSample[],
  axisIdxs: number[],
): Map<string, SimulateSample[]> {
  const out = new Map<string, SimulateSample[]>();
  for (const s of samples) {
    const sig = axisIdxs
      .map((i) => valueSignature(s.perturbations[i]!.value))
      .join("|");
    if (!out.has(sig)) out.set(sig, []);
    out.get(sig)!.push(s);
  }
  return out;
}

function orderByAxis(
  group: SimulateSample[],
  axisIdx: number,
  values: Value[],
): SimulateSample[] {
  const indexOf = new Map<string, number>();
  values.forEach((v, i) => indexOf.set(valueSignature(v), i));
  return [...group].sort((a, b) => {
    const ia = indexOf.get(valueSignature(a.perturbations[axisIdx]!.value)) ?? 0;
    const ib = indexOf.get(valueSignature(b.perturbations[axisIdx]!.value)) ?? 0;
    return ia - ib;
  });
}

function valueSignature(v: Value): string {
  switch (v.kind) {
    case "number":
    case "string":
    case "date":
      return `${v.kind}:${v.value}`;
    case "bool":
      return `bool:${v.value}`;
    case "null":
      return "null";
    case "list":
    case "object":
      return JSON.stringify(v);
  }
}

/** Build a synthetic QueryDecl for a target rule name + as-of date. */
function synthesizeQuery(target: string, asOf: string): QueryDecl {
  const span = {
    startLine: 0,
    startColumn: 0,
    endLine: 0,
    endColumn: 0,
    startOffset: 0,
    endOffset: 0,
  };
  return {
    kind: "QueryDecl",
    span,
    expression: { kind: "IdentExpr", span, name: target },
    asOf,
    tier: null,
  };
}
