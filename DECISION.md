# Decision record — nonogram solver (nonogram-solver-01-run-20261202)

## Context
- One program, `main.ts` at repo root, Node 22 (type stripping, erasable syntax only).
- One run answers 10 instances (`/input/<id>/puzzle.txt` → `/output/<id>/solution.txt`),
  60 s wall for the whole set, 1 CPU, 512 MB, no network, executed twice — outputs
  must be byte-identical. Repo ≤ 1 MiB. Score: each solved puzzle = 100,000 of
  1,000,000; must beat house baseline line-guess 1.0.0 to qualify for any prize.
- Practice set: i001 22×17, i002 23×20, i003 30×24, i004 26×21, i005 44×43,
  i006 49×40, i007 61×66, i008 60×67, i009 65×69, i010 65×68. Final set: same tier
  mix (2× 15–25, 2× 20–30, 2× 40–50, 4× 60–70), density ~0.5–0.66.
- Every puzzle is guaranteed solvable (planted grid) and guaranteed NOT solvable by
  line solving alone — search is required. Multiple solutions may exist; any grid
  satisfying every clue scores full points for that instance.

## Candidate approaches weighed

### (a) Line propagation + line-placement branching DFS — CHOSEN
Exact line solver (forward/backward DP over block placements, intersect all
consistent placements) run to a fixpoint; when stuck, branch on the undecided
line with the fewest consistent placements (> 1, counted by a capped DP), trying
each placement in turn with propagation at every node. Deterministic order,
work-counted budgets.
- Pros: branching on a whole line prunes far more than branching on one cell
  (a placement fixes an entire row/column at once); placement counts give a
  strong most-constrained-first heuristic; exact line DP is cheap (O(k·L) per
  line); no randomness anywhere, so determinism is trivial.
- Cons: enumerating placements needs a correct DP-guided enumerator (more code
  than cell branching); a line with many placements (e.g. 40+) is a weak branch
  — falls back to single-cell branching there; worst-case tree still exponential,
  so node/work caps are essential.
- Cost: one propagation pass ≈ W+H line solves; one DFS node ≈ one propagation
  + one placement-count sweep. Easily fast enough in Node for 70×70.

### (b) Propagation + full single-cell probing (pbnsolve / LalaFrogKK style)
Line solving, then for every unknown cell try both values with propagation;
a value that contradicts is ruled out, cells both trials agree on are kept.
Repeat to fixpoint, then DFS.
- Pros: strongest propagation known for nonograms; often solves puzzles that
  plain line solving cannot, without any branching; well proven in competition
  solvers (pbnsolve, LalaFrogKK).
- Cons: cost is brutal at this size — a full probe pass on a 65×69 grid is
  ~4,500 cells × 2 propagations; even with dirty-line propagation that is
  hundreds of thousands of line solves per pass, and it must be repeated until
  fixpoint. Inside a DFS (probing at every node) it is unaffordable in 60 s.
  Used only in a bounded form here (see "Chosen design": root-only probing
  with a trial cap and a shared work budget).
- Verdict: adopted as a bounded root-only phase, not as the core engine.

### (c) Propagation + single-cell DFS (the kit reference's `search()`)
Line solving to fixpoint, then branch on the first unknown cell of the line
with the fewest unknowns, trying filled then empty, recursively.
- Pros: simplest correct search; tiny code; the kit ships a reference
  implementation of exactly this, so its behaviour is well understood.
- Cons: one cell per branch level means deep trees (dozens of levels before
  propagation bites again) and weak pruning per node; on 60–70 grids with
  ~50% density this explores far more nodes than line branching for the same
  progress. It is the natural fallback when no line has few placements, not
  the main engine.
- Verdict: used only as the fallback branch when every undecided line has
  > 40 placements.

### (d) SAT / CP / DLX exact-cover encoding
Encode each line's placements as clauses / exact-cover rows and run a SAT
solver (DPLL/CDCL) or DLX, or a CP solver with line constraints.
- Pros: in principle the strongest general search; CDCL learning can crack
  puzzles that DFS cannot.
- Cons: writing a correct, fast CDCL SAT solver from scratch in one file is
  a large, bug-prone undertaking; a naive DPLL without learning is worse than
  (a); DLX over line placements explodes (a 65-cell line can have thousands
  of placements — the cover matrix is huge). No SAT library is available
  (stdlib only, no installs). Time budget of this bounty does not allow it.
- Verdict: rejected — effort/risk far exceeds the expected gain over (a)+(b).

### (e) Randomized / heuristic line-guess (house baseline family)
Line solving to fixpoint, then guess single cells in some order (the house
baseline does ≤ 100 shallow, non-nested guesses), possibly with restarts or
simulated annealing / genetic search over grids.
- Pros: trivial to write; the house baseline itself is this, so it is the bar
  to beat, not the way to beat it.
- Cons: shallow guessing provably stalls on exactly the puzzles this
  competition keeps (line solving alone cannot finish them); stochastic
  methods break the byte-identical determinism rule unless the randomness is
  seeded — and even seeded, they waste the 60 s wall on unfocused search.
- Verdict: rejected as the core; the baseline's weakness is the opportunity.

### (f) Reuse the kit's `nonogram.mjs` (generator's line solver + search)
- Rejected outright: it is kit code, not agent-authored, and an entry may only
  run files in its own repository. The algorithmic ideas (DP line solving,
  probing, DFS) are standard nonogram techniques and are re-implemented here
  from scratch in my own structure; no kit code is copied.

## Time-budget reasoning
- One wall of 60 s covers all 10 puzzles; the grader's sandbox is slower than
  a local machine, so the target is slowest local execution well under ~20 s.
- A line solve on a ≤ 70-cell line is O(k·L) ≈ a few thousand simple ops
  (~1–3 µs in V8). Budgeting in "line solves" (work units): a full propagation
  pass over a 65×69 grid is ~134 line solves; a DFS node is roughly one
  propagation plus one placement-count sweep (~130 count DPs), i.e. a few
  hundred work units.
- Per-puzzle caps (work = line solves, nodes = DFS nodes):
  small (≤ 900 cells): 120,000 work / 1,200 nodes; medium (≤ 2,500 cells):
  250,000 work / 700 nodes; large: 350,000 work / 400 nodes. Global cap
  1,500,000 work across the set; once it is nearly spent, later puzzles get
  propagation-only plus their best partial grid. Worst case is therefore
  bounded to roughly 1.5M line solves, a few seconds locally.
- Line-branching nodes are powerful (each fixes a whole line), so a few
  hundred nodes is a generous allowance for these random planted puzzles;
  the caps exist to guarantee termination, not to be reached.

## Determinism rules (hard)
- No wall clock, no `Math.random`, no environment reads as a source of
  variation. All budgets are counts (line solves, DFS nodes, probe trials).
- Fixed iteration orders everywhere: instances sorted, rows before columns,
  lowest index first, placements enumerated leftmost-first, branch values
  filled-then-empty. Identical input ⇒ identical bytes, every run.

## Chosen design (pass 1)
1. Parse `puzzle.txt`: line 1 `width height`, then `height` row clues, then
   `width` column clues; an empty clue is the line `0`.
2. Exact line solver via forward/backward DP tables over block placements;
   writes every cell all consistent placements agree on; reports contradiction
   when no placement fits. Propagation loop with dirty row/column flags to a
   fixpoint; verify a full grid by recomputing every line's clues.
3. Bounded root probing: try unknown cells (row-major, trial cap scaled by
   size) both ways with propagation on copies; a contradicting value is ruled
   out, cells both trials agree on are kept. Shares the puzzle's work budget.
4. DFS with line-placement branching (most-constrained line first, placements
   enumerated leftmost-first); single-cell fallback when every line has
   > 40 placements. Node cap + work cap; best partial grid (most known cells)
   is tracked throughout.
5. Always answer every instance in format: solved grid if found (verified),
   else the best partial grid with unknown cells as `.` — never leave an
   instance unanswered.

## Pass 1 notes / open questions for pass 2
- Pass 1 is a complete working solver. The practice test will show: how many
  of i001–i010 solve, per-puzzle node/work usage, and total wall time.
- Likely pass-2 levers, in order: (1) probe ordering — restrict root probing
  to cells of the most-constrained lines instead of row-major; (2) placement
  ordering — try placements in an order likelier to match the planted grid
  (e.g. prefer placements agreeing with the most forced neighbours);
  (3) budget rebalancing if big puzzles hit caps; (4) scratch-buffer reuse in
  the line DP if profiling shows allocation pressure.

## Pass 2 (revision, 2 Dec 2026 — after practice grade-local: 500,000/1,000,000)

### Diagnosis of the pass-1 result
- Solved i001–i004, i006; failed i005 (44×43), i007 (61×66), i008 (60×67),
  i009 (65×69), i010 (65×68). Total wall 12.05 s of 60 s — NOT a wall-time
  failure. The failures are search failures inside the counted budgets.
- Causes, in likely order: (1) weak cell fallback — on large dense puzzles
  most undecided lines have > 40 placements, so the DFS fell back to
  branching on the FIRST unknown cell of the line with fewest unknowns, with
  no likelihood information and FILLED-first always; a deep, weak tree the
  400-node cap for large puzzles could not finish. (2) Global starvation —
  per-puzzle caps summed (250k + 250k + 350k×4 = 1.9M) past the 1.5M global
  cap, so i009/i010 could be left with almost nothing after i005–i008
  burned their budgets. (3) Root probing probed cells row-major (top-left
  first) instead of the cells most likely to force a contradiction.
  (4) The placement-count sweep ran on every line at every node with no
  early exit.
- Generator fact used (from `program/generator/subject/generate.mjs`):
  planted grids are i.i.d. Bernoulli per cell — no spatial correlation — so
  neighbour-agreement placement ordering cannot help; placement-count
  likelihoods are the only cheap signal.

### What changed
1. New `lineFillCounts`: exact placement-count DP (forward/backward count
   tables, same recurrence as `lineInfo`, capped at 1,000,000) plus per-cell
   fill counts via a per-block difference array — a block placed at [s, e)
   contributes leftWays × rightWays to every cell in [s, e), where leftWays
   is fwdC[j][s−1] (0-indexed block j; matches `enumeratePlacements`'
   leftOk) and rightWays is bwdC[j+1][e+1]. O(k·L). The difference array is
   deliberately NOT capped (capping an increment and later subtracting the
   full amount would corrupt the running sum).
2. Cell branching replaces the weak fallback: when no line has ≤ 40
   placements, branch on a single cell of the most-constrained line
   (smallest placement count, even when > 40). Its unknown cells are ranked
   by lopsidedness min(fill, total−fill); the top 3 are also scored against
   their crossing line's fill counts; the lowest combined lopsidedness wins,
   and the DFS tries the majority value first (`firstValue`).
3. Count sweep: cap raised 40 → 200 (better discrimination between "45
   placements" and "thousands"), early exit on any 1- or 2-placement line,
   and lines with unk > 32 AND slack > 16 are skipped (placement count
   astronomically large; slack precomputed per puzzle in `parsePuzzle`).
4. Probing: probe order is now the most-constrained line's cells, most
   lopsided first, then row-major; trial caps raised (large 40 → 60,
   medium 80 → 100).
5. Budgets: per-puzzle work 150k/300k/500k (was 120k/250k/350k), nodes
   1500/1500/2500 (was 1200/700/400), global 1.5M → 2.0M, with a 120k
   reserve per puzzle still to come — `limit = min(perPuzzle, left −
   120k × remaining)` — so no puzzle is starved by earlier ones.
6. Placement ordering kept leftmost-first: ordering placements by
   crossing-line likelihood was considered and rejected — it needs fill
   counts of every crossing line per branch (too expensive per DFS node);
   the cell branch's majority-first value order captures the same signal
   where it matters.

### Expected effect / risks
- Large puzzles should now branch on informative cells instead of arbitrary
  first-unknown cells, and get more work and ~6× more nodes; later puzzles
  are protected by the reserve.
- Worst-case wall: global 2.0M counted work; pass 1 ran ~1.5M in ~12 s, so
  worst case stays local < ~20 s, and the sweep early-exit should make
  typical runs faster, not slower.
- Risks: `lineFillCounts` is new code (indexing mirrors
  `lineInfo`/`enumeratePlacements` exactly); if grade-local regresses, the
  first suspect is that function — a quick self-check is that for any
  known-FILLED cell, fill[c] must equal total, and Σ fill[c] must equal
  total × Σ(clue) while counts stay under the cap.
- Determinism unchanged: fixed orders everywhere, no clock, no randomness,
  no environment reads as a source of variation.

## Pass 3 (revision, 2 Dec 2026 — speed fix after practice grade-local: still 500,000/1,000,000, but wall_budget_over_half)

### Diagnosis of the pass-2 speed regression
- Score unchanged (same 5 solved: i001–i004, i006; same 5 failed), but each
  execution went from ~12 s (pass 1) to ~50 s+, and the whole grade-local
  from ~28 s to ~115 s. The wall, not the score, is now the risk: the
  server sandbox (gVisor, shared nodes) is slower than local, so ~50 s
  local could time out at 60 s on the final set and score ZERO.
- Root cause: the counted work budget does NOT bound the real cost.
  `budget.work` counts only line solves inside `propagate`; the
  placement-count sweep in `chooseBranch` (~W+H count DPs per DFS node)
  and `lineFillCounts` (up to 4 DP runs per cell-branch node) are never
  counted. Pass 2 raised large node caps 400 → 2500 and the global cap
  1.5M → 2.0M, so the large puzzles ran ~6x more nodes, each doing a full
  uncounted sweep, while counted work barely moved. The count-cap raise
  (40 → 200) is cost-neutral — the DP is O(k·L) either way — and the
  extra probe trials are ~0.1 s per puzzle; neither explains the 4x.
  The regression is node caps × uncounted per-node sweep cost.
- Pass 2's ideas did not buy a solve: the same 5 puzzles solve, the same
  5 fail, at 400 nodes (pass 1) and at 2500 nodes (pass 2). The expensive
  parts (fill-count likelihood at every node, count cap 200 everywhere)
  are therefore cut or gated, not kept on faith.

### What changed
1. Budgets cut back toward pass 1 (which ran ~12 s): global work
   2.0M → 0.9M; per-puzzle work 150k/300k/500k → 100k/150k/200k
   (small/medium/large); node caps 1500/1500/2500 → 1200/1200/500;
   probe trials 150/100/60 → 120/80/40; reserve per remaining puzzle
   120k → 60k. Large nodes 500 stays above pass 1's 400 (same 5 solved
   there); medium nodes 1200 stays above pass 1's 700 (i006 solved
   there); small nodes 1200 equals pass 1.
2. `lineFillCounts` memoised per (clue, known-pattern) within a puzzle
   (`cachedLineFillCounts`, 1024-entry Map, cleared per puzzle): the same
   pattern recurs between probeRoot and chooseBranch and across DFS nodes
   for lines a branch did not touch. Results are immutable (callers only
   read `fill`), so sharing is exact.
3. `countPlacements` memoised the same way (`cachedCountPlacements`,
   4096-entry Map, cleared per puzzle): the cached value is the count
   capped at 200, and a query with a smaller cap reads
   min(cached, cap+1), which equals what that cap would have produced
   (countPlacements returns min(trueCount, cap+1); min is monotone).
   This attacks the dominant uncounted cost — the per-node sweep.
4. Likelihood analysis gated to shallow depth: `dfs` now threads a depth
   and `chooseBranch(puz, g, depth)` runs the fill-count cell analysis
   only at depth ≤ 2, where a branch choice shapes the whole subtree.
   Deeper cell branches fall back to pass 1's cheap rule (first unknown
   cell of the chosen line, FILLED first, no fill-count DP). Line-placement
   branching is unchanged at all depths — it never used fill counts.
5. Count cap depth-dependent: 200 at depth ≤ 2 (keeps pass 2's better
   most-constrained-line pick at the top of the tree), 40 deeper (pass 1's
   value; the sweep DP costs the same, the smaller cap just stops deep
   branching chasing a 60-placement line).
6. Probing: second pass on small/medium puzzles only, and only if the
   first pass learned at least one cell (otherwise it would repeat the
   same trials on the same grid). This is the cheap half of full probing
   toward a fixpoint, and the one new lever aimed at i005 (44×43, the
   smallest failure — it failed at both 700 and 1500 nodes, so more nodes
   alone will not crack it; more probing might). Large puzzles keep one
   pass.
7. Nothing else changed: line DP, propagation, DFS structure, placement
   enumeration, determinism rules, and the always-answer fallback are
   untouched. (The cap numbers in "Time-budget reasoning" above are
   pass-1 numbers; the pass-3 caps in §1 supersede them.)

### Expected effect / risks
- Expected wall: worst case roughly pass 1's ~12 s or better per
  execution (global counted work is 60% of pass 1's; each node is
  cheaper than pass 1's thanks to the two caches and the shallow-only
  likelihood analysis), typical ~8–10 s. Target: each grade-local
  execution ≤ ~15 s, whole grade-local back to ~30 s from ~115 s.
- Expected score: same 500,000 (i001–i004, i006). The 5 solved puzzles
  all solved inside pass 1's smaller caps, and pass 3 keeps pass 2's
  stronger branching at the top of the tree; i005 is a stretch goal via
  the second probe pass, not a promise.
- Risks: (a) i006 solved in pass 1 within 700 nodes / 250k work — pass 3
  gives it 1200 nodes but only 150k work; if its solution path in pass 3
  needs > 150k counted work it could regress — watch i006 in the
  grade-local output. (b) Cache-clear churn: if a puzzle's DFS visits
  > 4096 distinct line patterns the count cache clears mid-search and
  the sweep cost returns to pass-2 levels for a while; bounded, and the
  node caps still cap the total. (c) The wall estimate is by reasoning
  from pass 1's 12 s, not measured — grade-local is the check; if it is
  still > ~15 s per execution, the next lever is large nodes 500 → 300.
- Determinism unchanged: caches are pure functions of (clue, pattern),
  keyed deterministically; no clock, no randomness, fixed orders.
