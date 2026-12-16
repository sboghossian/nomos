# Lessons

Append-only log of corrections worth remembering across sessions. One entry per lesson; date them.

---

## 2026-05-04 — Equal-priority conflict requires a real tie

When detecting `equal_priority_conflict` for the UNDETERMINED verdict, the
fixture must tie on **all** of: priority, specificity (`requires + 2·when +
defeats`), and from-date. A `defeats` declaration adds +1 to specificity, so
a defeater with one `requires` already out-specs a target with one
`requires`. Symptom: the conflict test silently resolves via lex specialis
and returns `false` instead of `undetermined`. Fix: balance specificity by
adding a second `requires` to the non-defeating side.

## 2026-05-04 — `nullVal` from MemberExpr ≠ unbound fact

`evaluateExpression(MemberExpr)` returns `nullVal` whenever the parent
object lacks the field — but the *root* identifier may still be bound. The
missing-fact detector for UNDETERMINED checks the root of the operand
expression against `env.facts.has()`, not the resolved value. A fact bound
to `{}` is treated as present, even if every field is missing. That's the
right call for v0; field-level missingness is a separate, narrower abstention
case we haven't surfaced yet.

## 2026-05-04 — Lenient parsing drops unknown tier identifiers silently

`parseTier(image)` returns `null` for any identifier that isn't `advisory`
/ `review` / `filing`. That makes "tier banana" syntactically identical to
"no tier" in the AST. v0 limitation; revisit by parking the raw image on
the AST node so the checker can validate.
