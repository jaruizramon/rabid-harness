Deterministic arithmetic: a parameter sweep, or solve equations for unknowns.

**Solving takes an equation, not an expression.** An equation has `=` and a named unknown in
`solveFor`; a bare expression is evaluated, never solved. If the call is rejected for an equation,
the fix is usually to add `solveFor` (or drop the `=` to evaluate).

Sweep: `formula` is evaluated once per combination of slider positions, in declaration order (first slider outermost). `values` supplies fixed knowns, so a formula with no free variables still evaluates. `compare` adds a second expression plus `delta` and `ratio` columns.

Solve: give `formula` as an equation (`lhs = rhs`), not a bare expression; an expression with `solveFor` is read as `expression = 0`. Omit `= rhs` to mean `= 0`. Name the unknown in `solveFor`, and pass known quantities in `values` or as sliders. `solveFor` accepts a string or an array, and `equations` takes one equation per unknown for a system. A slider sweeps a known quantity and solves every row.

Examples:

- rearrange: `formula: "P = F / A"`, `solveFor: "A"`, `values: {F: 1000, P: 200}` → `A = 5`
- one value: `formula: "40.18 + 35"` with no sliders → a single row; use this instead of doing arithmetic in your head
- solve per row: `formula: "sigma = M*c/I"`, `solveFor: "I"`, `values: {M: 10, c: 0.2}`, `sliders: [{name: "sigma", values: [100, 200]}]`
- system: `equations: ["x + y = 10", "x - y = 2"]`, `solveFor: ["x", "y"]` → `x = 6`, `y = 4`
- nonlinear: `formula: "x^2 = 4"`, `solveFor: "x"` → `-2, 2`; add `guess: {x: -1}` to keep the root nearest the guess.

Solving is numeric. A single equation may have several real roots; they are listed comma-separated and `guess` selects the nearest. Linear equations and systems are solved directly; nonlinear systems use Newton iteration from `guess` (default 1). No real root is an error, never a silent NaN. `compare` and `unit` are sweep-only.

Arithmetic only: `+ - * / % ^`, parentheses, `min max abs floor ceil round sqrt log exp sign pow`, and the constants `pi` / `e`. No I/O, no clock, no randomness — the same input always prints the same bytes.

Limits: 8 sliders, 1,000 positions per slider, 5,000 rows, 8 equations/unknowns, precision 0–12.
