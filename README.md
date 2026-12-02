# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Iqbal17/nonogram-entry/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Iqbal17/nonogram-entry/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A fast, deterministic nonogram (paint-by-numbers) solver in a single `main.ts` (Node 22, standard library only). It reads a set of 10 puzzles from `/input/<id>/puzzle.txt` and writes each solution to `/output/<id>/solution.txt` (`#` filled, `.` empty) in one run, inside the 60-second wall budget.

## How it solves

- **Exact line solving** — forward/backward DP over block placements per row/column, intersecting all placements consistent with the known cells, propagated to a fixpoint.
- **Probing** — trial assignments on the most-constrained cells, keeping what both trials agree on.
- **Backtracking search** — branches on the undecided line with the fewest consistent placements (or, when every line is wide open, on the most lopsided cell by placement-count likelihoods), most likely value first.
- **Deterministic work budgets only** — node and line-solve caps scaled by puzzle size, never the wall clock, so two executions write identical bytes.

## Local grade

Practice set score: **500,000 / 1,000,000** (5 of 10 practice puzzles solved; 13.5 s per execution of the 60 s wall).

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

See `DECISION.md` for the approaches weighed and the three writing passes.

---

<sub>Entered on [make.fun](https://make.fun/?ref=sjc4apwe&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
