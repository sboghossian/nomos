/**
 * @nomos/core — public entry point.
 */

export { parse, type ParseResult } from "./parser.js";
export { prettyPrint } from "./printer.js";
export {
  check,
  type CheckResult,
  type Diagnostic,
  type SymbolTable,
} from "./checker.js";
export {
  evaluate,
  evaluateExpression,
  envFromJson,
  fromJson,
  simulate,
  type Env,
  type EvalResult,
  type PrecedentMatch,
  type PrecedentRequest,
  type PrecedentResolver,
  type RuleTrace,
  type SimulateBoundary,
  type SimulateResult,
  type SimulateSample,
  type UndeterminedInfo,
  type Value,
} from "./evaluator.js";
export type * from "./ast.js";
