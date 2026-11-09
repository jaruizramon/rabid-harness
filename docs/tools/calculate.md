# calculate

> Deterministic arithmetic: evaluate an expression over slider positions, or solve one equation or a small equation system for named unknowns.

## Source

- Entry: `packages/coding-agent/src/tools/calculate.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/calculate.md`
- Registration: `packages/coding-agent/src/tools/index.ts` (`BUILTIN_TOOLS`) and `tools/builtin-names.ts`.

## Inputs

| Field       | Required                     | Meaning                                                                                                                                        |
| ----------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `formula`   | one of `formula`/`equations` | Expression evaluated per slider combination, or an equation (`lhs = rhs`) when `solveFor` is set. A bare expression means `= 0` in solve mode. |
| `equations` | one of `formula`/`equations` | 1–8 equations, one per unknown, for a system. Requires `solveFor`.                                                                             |
| `solveFor`  | no                           | Unknown name, or an array of unknown names. Requires an equation; without it the tool performs a sweep.                                        |
| `values`    | no                           | Fixed known values, available to the expression or equations.                                                                                  |
| `guess`     | no                           | Initial values for nonlinear solving. A single-equation guess also selects the nearest root.                                                   |
| `sliders`   | no                           | Up to 8 axes; each is `{ name, values }` or `{ name, from, to, step }`. The first slider is the outermost axis.                                |
| `compare`   | no                           | Second sweep expression; adds `compare`, `delta` and `ratio` columns. Sweep-only.                                                              |
| `unit`      | no                           | Label for the sweep result column (default `result`). Sweep-only.                                                                              |
| `precision` | no                           | Decimal places, 0–12 (default 6).                                                                                                              |
| `maxRows`   | no                           | Row cap, default 2,000, hard limit 5,000.                                                                                                      |

Expression grammar: `+ - * / % ^`, parentheses, the functions `abs ceil exp floor log max min pow round sign sqrt`, and the constants `pi` / `e`. `^` is right-associative and binds tighter than unary minus, so `-2^2 = -4`.

## Behaviour

### Sweep

- Axes expand in declaration order; rows are emitted as a mixed-radix product, so output order is stable and reproducible.
- Missing `step` defaults to 1. Ranges are inclusive and computed with a 1e-9 tolerance so `0 to 1 step 0.1` yields exactly 11 positions.
- A name that is neither a slider, a fixed value, nor a constant is an error, never silently `NaN`.
- A fixed expression with no free variables (`formula: "40.18 + 35"`, no sliders) evaluates to a single row; use this instead of doing arithmetic in your head.

### Solve

- `solveFor: "A"` with `formula: "P = F / A"` and `values: {F: 1000, P: 200}` yields `A = 5`.
- A slider is a known quantity: the tool solves once per row, so `sigma = M*c/I` with a `sigma` slider produces an `I` column per row.
- `equations` plus an array `solveFor` solves a system; the count of equations must equal the count of unknowns.
- One unknown may still be solved with a single equation only. Extra equations are rejected rather than silently ignored.
- Linear equations and linear systems are solved directly. A single nonlinear equation uses damped Newton from deterministic starts; nonlinear systems use damped Newton from `guess` (default 1 per unknown).
- A single equation may have multiple real roots. They are returned comma-separated, sorted ascending; `guess` narrows the result to the root nearest the guess.
- Solving is numeric: a near-root is required, but no real root, a singular system, or an equation satisfied for every value is an error.
- `compare` and `unit` apply to sweeps only.

## Errors

Returned as `isError` text: invalid syntax, unknown name/function, wrong arity, empty or oversized slider, `to < from`, non-positive step, a sweep wider than the cap, an equation without `solveFor`, an unknown that is neither known nor solved, an equation/unknown count mismatch, a singular system, and no real root.
