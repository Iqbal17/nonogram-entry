// Nonogram solver — exact line DP + propagation + line-placement branching DFS.
//
// Design (see DECISION.md): every line is solved exactly with a forward/backward
// dynamic program over its block placements; all lines are propagated to a
// fixpoint; bounded probing passes run at the root (probing the most-constrained
// line's most lopsided cells first); then depth-first search branches on the
// undecided line with the fewest consistent placements, trying each placement
// in turn, or — when every line has many placements — on the single most
// constrained cell, chosen by placement-count fill likelihoods in its row and
// column, most likely value first. Everything is budgeted by counted work (line
// solves, DFS nodes, probe trials) — never by the clock — so two runs write
// identical bytes. Node stdlib only, no network, reads only /input (via env override).
//
// Pass 3 (speed fix): pass 2's node-cap raises made the uncounted per-node
// work (placement-count sweep + fill-count DPs) dominate the wall, so node
// caps are cut back, the fill-count likelihood analysis runs only near the
// top of the search tree (depth <= 2), and both the placement-count and
// fill-count DPs are memoised per (clue, known-pattern) within a puzzle.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Clue = number[];
type Puzzle = { width: number; height: number; rows: Clue[]; cols: Clue[]; rowSlack: number[]; colSlack: number[] };
type Status = 'solved' | 'stuck' | 'contradiction' | 'over';
type Budget = { work: number; limit: number; exhausted: boolean };

// ---------------------------------------------------------------- parsing

function parsePuzzle(text: string): Puzzle {
  const raw = text.trim().split('\n');
  const parts = raw[0].trim().split(/\s+/);
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  const clue = (line: string | undefined): Clue => {
    const t = (line ?? '').trim();
    if (t === '' || t === '0') return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: Clue[] = [];
  const cols: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(raw[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(raw[1 + height + x]));
  // Slack = cells left over once the blocks and their mandatory separators
  // are placed; a line with large slack and many unknowns has an
  // astronomically large placement count, so the branch search can skip
  // counting it. Precomputed once per puzzle (clues never change).
  const slackOf = (c: Clue, L: number): number => {
    let sum = 0;
    for (const n of c) sum += n;
    return L - (sum + (c.length > 0 ? c.length - 1 : 0));
  };
  return {
    width, height, rows, cols,
    rowSlack: rows.map((c) => slackOf(c, width)),
    colSlack: cols.map((c) => slackOf(c, height)),
  };
}

function gridToText(puz: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < puz.height; y++) {
    let row = '';
    for (let x = 0; x < puz.width; x++) row += grid[y * puz.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// ------------------------------------------------------- exact line solver

type LineInfo = {
  ok: boolean;
  fwd: Uint8Array; bwd: Uint8Array;
  preE: Int32Array; preF: Int32Array;
  L: number; k: number; W: number; W2: number;
};

// Forward table: fwd[j][i] = first j blocks fit in cells [0, i).
// Backward table: bwd[j][i] = blocks j..k-1 fit in cells [i, L).
function lineInfo(line: Int8Array, clue: number[]): LineInfo {
  const L = line.length;
  const k = clue.length;
  const W = L + 1;
  const W2 = L + 2;
  const preE = new Int32Array(W);
  const preF = new Int32Array(W);
  for (let i = 0; i < L; i++) {
    preE[i + 1] = preE[i] + (line[i] === EMPTY ? 1 : 0);
    preF[i + 1] = preF[i] + (line[i] === FILLED ? 1 : 0);
  }
  const fwd = new Uint8Array((k + 1) * W);
  for (let i = 0; i <= L; i++) fwd[i] = preF[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let ok = 0;
      if (fwd[j * W + i - 1] === 1 && line[i - 1] !== FILLED) ok = 1;
      else {
        const s = i - len;
        if (s >= 0 && preE[i] - preE[s] === 0) {
          if (j === 1) { if (fwd[s] === 1) ok = 1; }
          else if (s >= 1 && line[s - 1] !== FILLED && fwd[(j - 1) * W + s - 1] === 1) ok = 1;
        }
      }
      fwd[j * W + i] = ok;
    }
  }
  const ok = fwd[k * W + L] === 1;
  const bwd = new Uint8Array((k + 1) * W2);
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = preF[L] - preF[i] === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    for (let i = L - 1; i >= 0; i--) {
      let v = 0;
      if (line[i] !== FILLED && bwd[j * W2 + i + 1] === 1) v = 1;
      else {
        const e = i + len;
        if (e <= L && preE[e] - preE[i] === 0) {
          if (j === k - 1) { if (bwd[k * W2 + e] === 1) v = 1; }
          else if (e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1) v = 1;
        }
      }
      bwd[j * W2 + i] = v;
    }
  }
  return { ok, fwd, bwd, preE, preF, L, k, W, W2 };
}

// Solve one line exactly: write every cell all consistent placements agree on
// into `out`. Returns false when no placement fits the known cells.
function solveLineInto(line: Int8Array, clue: number[], out: Int8Array): boolean {
  const info = lineInfo(line, clue);
  if (!info.ok) return false;
  const { L, k, fwd, bwd, preE, W, W2 } = info;
  const fillMark = new Int32Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (preE[s + len] - preE[s] !== 0) continue;
      const leftOk = j === 0
        ? fwd[s] === 1
        : s >= 1 && line[s - 1] !== FILLED && fwd[j * W + s - 1] === 1;
      if (!leftOk) continue;
      const e = s + len;
      const rightOk = j === k - 1
        ? bwd[k * W2 + e] === 1
        : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!rightOk) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    if (line[c] !== UNKNOWN) { out[c] = line[c]; continue; }
    const canFill = run > 0;
    let canEmpty = false;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] === 1 && bwd[j * W2 + c + 1] === 1) { canEmpty = true; break; }
    }
    if (!canFill && !canEmpty) return false;
    out[c] = canFill && !canEmpty ? FILLED : !canFill && canEmpty ? EMPTY : UNKNOWN;
  }
  return true;
}

// Number of placements of `clue` consistent with `line`, capped at cap+1
// (a return of cap+1 means "more than cap").
function countPlacements(line: Int8Array, clue: number[], cap: number): number {
  const L = line.length;
  const k = clue.length;
  const W = L + 1;
  const top = cap + 1;
  const preE = new Int32Array(W);
  const preF = new Int32Array(W);
  for (let i = 0; i < L; i++) {
    preE[i + 1] = preE[i] + (line[i] === EMPTY ? 1 : 0);
    preF[i + 1] = preF[i] + (line[i] === FILLED ? 1 : 0);
  }
  const cnt = new Int32Array((k + 1) * W);
  for (let i = 0; i <= L; i++) cnt[i] = preF[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let v = 0;
      if (line[i - 1] !== FILLED) v += cnt[j * W + i - 1];
      const s = i - len;
      if (s >= 0 && preE[i] - preE[s] === 0) {
        if (j === 1) v += cnt[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += cnt[(j - 1) * W + s - 1];
      }
      cnt[j * W + i] = v > top ? top : v;
    }
  }
  return cnt[k * W + L];
}

// Memo for countPlacements, keyed by clue + the line's known pattern. The
// sweep in chooseBranch recomputes every undecided line's count at every
// DFS node, but most lines are untouched by a branch (only the branched
// line and its crossings change), so the same (clue, pattern) recurs across
// nodes. The cached value is the count capped at COUNT_CAP_MAX (200); a
// query with a smaller cap reads min(cached, cap + 1), which equals the
// count that cap would have produced, because countPlacements returns
// min(trueCount, cap + 1) and min is monotone. A pure function of its
// inputs, so sharing the number across nodes is exact. Cleared per puzzle.
const COUNT_CAP_MAX = 200;
const countCache = new Map<string, number>();
const COUNT_CACHE_MAX = 4096;

function cachedCountPlacements(line: Int8Array, clue: number[], cap: number): number {
  const key = clue.join(',') + '#' + line.join('');
  const hit = countCache.get(key);
  if (hit !== undefined) return hit > cap ? cap + 1 : hit;
  const c = countPlacements(line, clue, COUNT_CAP_MAX);
  if (countCache.size >= COUNT_CACHE_MAX) countCache.clear();
  countCache.set(key, c);
  return c > cap ? cap + 1 : c;
}

// Placement-count DP: total = number of placements of `clue` consistent with
// `line` (capped at FILL_CAP), and fill[c] = how many of those placements
// fill cell c. Counts come from forward/backward count tables with the same
// recurrence as lineInfo (the two ways a cell can be covered — empty, or part
// of a block — are disjoint, so counts add); per-cell fill counts are
// accumulated with a difference array per block: a block placed at [s, e)
// contributes leftWays * rightWays to every cell in [s, e). Used to pick the
// most-constrained cell to branch on, and to order probe trials. Exact
// integer arithmetic, deterministic; counts are capped, so fill fractions are
// approximate when the true count is huge — enough for a heuristic.
const FILL_CAP = 1000000;

function lineFillCounts(line: Int8Array, clue: number[]): { total: number; fill: Int32Array } | null {
  const L = line.length;
  const k = clue.length;
  const W = L + 1;
  const W2 = L + 2;
  const preE = new Int32Array(W);
  const preF = new Int32Array(W);
  for (let i = 0; i < L; i++) {
    preE[i + 1] = preE[i] + (line[i] === EMPTY ? 1 : 0);
    preF[i + 1] = preF[i] + (line[i] === FILLED ? 1 : 0);
  }
  const capAdd = (a: number, b: number): number => { const s = a + b; return s > FILL_CAP ? FILL_CAP : s; };
  const capMul = (a: number, b: number): number => { const p = a * b; return p > FILL_CAP ? FILL_CAP : p; };
  // fwdC[j][i]: ways the first j blocks fit in [0, i).
  const fwdC = new Int32Array((k + 1) * W);
  for (let i = 0; i <= L; i++) fwdC[i] = preF[i] === 0 ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let v = 0;
      if (line[i - 1] !== FILLED) v = capAdd(v, fwdC[j * W + i - 1]);
      const s = i - len;
      if (s >= 0 && preE[i] - preE[s] === 0) {
        if (j === 1) v = capAdd(v, fwdC[s]);
        else if (s >= 1 && line[s - 1] !== FILLED) v = capAdd(v, fwdC[(j - 1) * W + s - 1]);
      }
      fwdC[j * W + i] = v;
    }
  }
  const total = fwdC[k * W + L];
  if (total === 0) return null;
  // bwdC[j][i]: ways blocks j..k-1 fit in [i, L).
  const bwdC = new Int32Array((k + 1) * W2);
  for (let i = 0; i <= L; i++) bwdC[k * W2 + i] = preF[L] - preF[i] === 0 ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    for (let i = L - 1; i >= 0; i--) {
      let v = 0;
      if (line[i] !== FILLED) v = capAdd(v, bwdC[j * W2 + i + 1]);
      const e = i + len;
      if (e <= L && preE[e] - preE[i] === 0) {
        if (j === k - 1) v = capAdd(v, bwdC[k * W2 + e]);
        else if (e < L && line[e] !== FILLED) v = capAdd(v, bwdC[(j + 1) * W2 + e + 1]);
      }
      bwdC[j * W2 + i] = v;
    }
  }
  // Fill counts: for block j (0-indexed) at [s, e), completions = ways to
  // place the blocks before it — fwdC[j][s-1], cell s-1 the separator —
  // times ways to place the blocks after it — bwdC[j+1][e+1], cell e the
  // separator. (Indexing matches enumeratePlacements' leftOk/rightOk.)
  // The difference array is deliberately NOT capped: capping an increment
  // and later subtracting the full amount would corrupt the running sum.
  const diff = new Int32Array(L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (preE[s + len] - preE[s] !== 0) continue;
      const e = s + len;
      const left = j === 0
        ? fwdC[s]
        : s >= 1 && line[s - 1] !== FILLED ? fwdC[j * W + s - 1] : 0;
      if (left === 0) continue;
      const right = j === k - 1
        ? bwdC[k * W2 + e]
        : e < L && line[e] !== FILLED ? bwdC[(j + 1) * W2 + e + 1] : 0;
      if (right === 0) continue;
      const ways = capMul(left, right);
      if (ways === 0) continue;
      diff[s] += ways;
      diff[e] -= ways;
    }
  }
  const fill = new Int32Array(L);
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += diff[c];
    fill[c] = run > FILL_CAP ? FILL_CAP : run;
  }
  return { total, fill };
}

// Memo for lineFillCounts, keyed the same way (clue + known pattern).
// Callers only read `fill`, never write it, so sharing the result object
// is safe. The same (clue, pattern) recurs between probeRoot and
// chooseBranch on the same grid and across DFS nodes for lines a branch
// did not touch. Cleared per puzzle, like countCache.
const fillCache = new Map<string, { total: number; fill: Int32Array } | null>();
const FILL_CACHE_MAX = 1024;

function cachedLineFillCounts(line: Int8Array, clue: number[]): { total: number; fill: Int32Array } | null {
  const key = clue.join(',') + '#' + line.join('');
  const hit = fillCache.get(key);
  if (hit !== undefined) return hit;
  const fc = lineFillCounts(line, clue);
  if (fillCache.size >= FILL_CACHE_MAX) fillCache.clear();
  fillCache.set(key, fc);
  return fc;
}

// Copy one row or column of `g` into a fresh line buffer.
function lineBuffer(puz: Puzzle, g: Int8Array, isRow: boolean, index: number): Int8Array {
  if (isRow) {
    const line = new Int8Array(puz.width);
    for (let x = 0; x < puz.width; x++) line[x] = g[index * puz.width + x];
    return line;
  }
  const line = new Int8Array(puz.height);
  for (let y = 0; y < puz.height; y++) line[y] = g[y * puz.width + index];
  return line;
}

// Enumerate the consistent placements of `clue` on `line` (at most maxOut),
// leftmost-first, deterministic. Each placement is a full line of FILLED/EMPTY.
function enumeratePlacements(line: Int8Array, clue: number[], maxOut: number): Int8Array[] {
  const info = lineInfo(line, clue);
  const out: Int8Array[] = [];
  if (!info.ok || maxOut <= 0) return out;
  const { L, k, bwd, preE, preF, W2 } = info;
  const cur = new Int8Array(L);
  const suffixLen = new Int32Array(k + 1);
  for (let j = k - 1; j >= 0; j--) suffixLen[j] = suffixLen[j + 1] + clue[j] + (j + 1 < k ? 1 : 0);
  const rec = (j: number, start: number): void => {
    if (out.length >= maxOut) return;
    if (j === k) {
      // Cells from the end of the last block onward are empty.
      const tail = k === 0 ? 0 : start - 1;
      if (preF[L] - preF[tail] !== 0) return;
      for (let i = tail; i < L; i++) cur[i] = EMPTY;
      out.push(cur.slice());
      return;
    }
    const len = clue[j];
    const lastStart = L - suffixLen[j];
    for (let s = start; s <= lastStart; s++) {
      if (preE[s + len] - preE[s] !== 0) continue;
      if (preF[s] - preF[start] !== 0) continue;
      const e = s + len;
      const rightOk = j === k - 1
        ? bwd[k * W2 + e] === 1
        : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!rightOk) continue;
      for (let i = start; i < s; i++) cur[i] = EMPTY;
      for (let i = s; i < e; i++) cur[i] = FILLED;
      cur[e] = EMPTY;
      rec(j + 1, e + 1);
      if (out.length >= maxOut) return;
    }
  };
  rec(0, 0);
  return out;
}

// ------------------------------------------------------------ verification

function lineRunsMatch(cells: Int8Array, clue: number[]): boolean {
  const runs: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) { runs.push(run); run = 0; }
  }
  if (run > 0) runs.push(run);
  if (runs.length !== clue.length) return false;
  for (let i = 0; i < runs.length; i++) if (runs[i] !== clue[i]) return false;
  return true;
}

function verifyGrid(puz: Puzzle, grid: Int8Array): boolean {
  const { width: W, height: H } = puz;
  const buf = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) buf[x] = grid[y * W + x];
    if (!lineRunsMatch(buf.subarray(0, W), puz.rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + x];
    if (!lineRunsMatch(buf.subarray(0, H), puz.cols[x])) return false;
  }
  return true;
}

// ------------------------------------------------------------ propagation

function propagate(puz: Puzzle, grid: Int8Array, budget: Budget): Status {
  const { width: W, height: H } = puz;
  const rowDirty = new Uint8Array(H).fill(1);
  const colDirty = new Uint8Array(W).fill(1);
  const buf = new Int8Array(Math.max(W, H));
  const out = new Int8Array(Math.max(W, H));
  let changed = true;
  while (changed) {
    changed = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unk = 0;
      for (let x = 0; x < W; x++) { buf[x] = grid[y * W + x]; if (buf[x] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      if (++budget.work > budget.limit) { budget.exhausted = true; return 'over'; }
      if (!solveLineInto(buf.subarray(0, W), puz.rows[y], out.subarray(0, W))) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (out[x] !== buf[x]) { grid[y * W + x] = out[x]; colDirty[x] = 1; changed = true; }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) { buf[y] = grid[y * W + x]; if (buf[y] === UNKNOWN) unk++; }
      if (unk === 0) continue;
      if (++budget.work > budget.limit) { budget.exhausted = true; return 'over'; }
      if (!solveLineInto(buf.subarray(0, H), puz.cols[x], out.subarray(0, H))) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (out[y] !== buf[y]) { grid[y * W + x] = out[y]; rowDirty[y] = 1; changed = true; }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verifyGrid(puz, grid) ? 'solved' : 'contradiction';
}

// ------------------------------------------------------- root-only probing

type ProbeResult = { solved: boolean; grid: Int8Array; status: Status };

function probeRoot(puz: Puzzle, grid: Int8Array, budget: Budget, trialCap: number): ProbeResult {
  const N = grid.length;
  // Probe order: the most-constrained line's unknown cells first, most
  // lopsided (closest to forced) first — a probe there is likeliest to rule
  // one value out — then every other unknown cell row-major.
  const order: number[] = [];
  const seen = new Uint8Array(N);
  const br = chooseBranch(puz, grid, 0);
  if (br && br.placements) {
    const line = lineBuffer(puz, grid, br.isRow, br.index);
    const clue = br.isRow ? puz.rows[br.index] : puz.cols[br.index];
    const fc = cachedLineFillCounts(line, clue);
    if (fc) {
      const ranked: { cell: number; lop: number }[] = [];
      for (let i = 0; i < line.length; i++) {
        if (line[i] !== UNKNOWN) continue;
        const cell = br.isRow ? br.index * puz.width + i : i * puz.width + br.index;
        ranked.push({ cell, lop: Math.min(fc.fill[i], fc.total - fc.fill[i]) });
      }
      ranked.sort((a, b) => (a.lop - b.lop) || (a.cell - b.cell));
      for (const r of ranked) { order.push(r.cell); seen[r.cell] = 1; }
    }
  } else if (br) {
    order.push(br.cell);
    seen[br.cell] = 1;
  }
  for (let cell = 0; cell < N; cell++) {
    if (!seen[cell] && grid[cell] === UNKNOWN) order.push(cell);
  }
  let trials = 0;
  for (const cell of order) {
    if (trials >= trialCap || budget.exhausted) break;
    if (grid[cell] !== UNKNOWN) continue;
    trials++;
    const a = grid.slice();
    a[cell] = FILLED;
    const sa = propagate(puz, a, budget);
    if (sa === 'solved') return { solved: true, grid: a, status: 'solved' };
    const b = grid.slice();
    b[cell] = EMPTY;
    const sb = propagate(puz, b, budget);
    if (sb === 'solved') return { solved: true, grid: b, status: 'solved' };
    if (budget.exhausted) break;
    if (sa === 'contradiction' && sb === 'contradiction') {
      return { solved: false, grid, status: 'contradiction' };
    }
    if (sa === 'contradiction') grid.set(b);
    else if (sb === 'contradiction') grid.set(a);
    else {
      let changed = false;
      for (let i = 0; i < N; i++) {
        if (grid[i] === UNKNOWN && a[i] !== UNKNOWN && a[i] === b[i]) { grid[i] = a[i]; changed = true; }
      }
      if (changed) {
        const st = propagate(puz, grid, budget);
        if (st === 'solved') return { solved: true, grid, status: 'solved' };
        if (st !== 'stuck') return { solved: false, grid, status: st };
      }
    }
  }
  return { solved: false, grid, status: 'stuck' };
}

// ------------------------------------------------------------------- search

type Branch = { isRow: boolean; index: number; placements: Int8Array[] | null; cell: number; firstValue: number };

// Placement-count cap for the branch sweep: a line with more placements than
// this is never the most constrained one we branch on whole. Shallow nodes
// (depth <= LIKELIHOOD_DEPTH) keep pass 2's cap of 200, so the
// most-constrained line is picked well where the choice shapes the whole
// subtree; deeper nodes use 40, as in pass 1 — the sweep's DP costs the
// same either way, but the smaller cap keeps deep branching on the
// fewest-unknown line instead of chasing a 60-placement line. (Pass 2's 200
// bought no extra solve.)
const COUNT_CAP_SHALLOW = 200;
const COUNT_CAP_DEEP = 40;
// Branch on a whole line only when it has at most this many placements;
// above it, branch on a single most-constrained cell instead.
const LINE_BRANCH_MAX = 40;
// Depth at or below which the expensive cell-branch likelihood analysis
// (fill-count DPs for a line and its crossings) runs; deeper nodes take the
// cheap first-unknown-cell fallback. Pass 2 ran the analysis at every node
// and solved nothing extra for it — the top of the tree is where the
// information matters, and deep nodes are where the cost piles up.
const LIKELIHOOD_DEPTH = 2;

function chooseBranch(puz: Puzzle, g: Int8Array, depth: number): Branch | null {
  const { width: W, height: H } = puz;
  const shallow = depth <= LIKELIHOOD_DEPTH;
  const countCap = shallow ? COUNT_CAP_SHALLOW : COUNT_CAP_DEEP;
  let bestCount = countCap + 1;
  let bestIsRow = true;
  let bestIndex = -1;
  let fewestUnknown = Infinity;
  let fewestIsRow = true;
  let fewestIndex = -1;
  const rowBuf = new Int8Array(W);
  const colBuf = new Int8Array(H);
  // Count one line's placements; returns a forced branch at once for a
  // 1- or 2-placement line (a 2-placement line is as good a branch as any,
  // so there is no point sweeping the rest for a smaller count).
  const consider = (isRow: boolean, index: number, buf: Int8Array, clue: number[], unk: number, slack: number): Branch | null => {
    if (unk < fewestUnknown) { fewestUnknown = unk; fewestIsRow = isRow; fewestIndex = index; }
    if (unk > 32 && slack > 16) return null;
    const c = cachedCountPlacements(buf, clue, countCap);
    if (c === 1) {
      return { isRow, index, placements: enumeratePlacements(buf.slice(), clue, 1), cell: -1, firstValue: FILLED };
    }
    if (c === 2) {
      return { isRow, index, placements: enumeratePlacements(buf.slice(), clue, 2), cell: -1, firstValue: FILLED };
    }
    if (c < bestCount) { bestCount = c; bestIsRow = isRow; bestIndex = index; }
    return null;
  };
  for (let y = 0; y < H; y++) {
    let unk = 0;
    for (let x = 0; x < W; x++) { rowBuf[x] = g[y * W + x]; if (rowBuf[x] === UNKNOWN) unk++; }
    if (unk === 0) continue;
    const hit = consider(true, y, rowBuf, puz.rows[y], unk, puz.rowSlack[y]);
    if (hit) return hit;
  }
  for (let x = 0; x < W; x++) {
    let unk = 0;
    for (let y = 0; y < H; y++) { colBuf[y] = g[y * W + x]; if (colBuf[y] === UNKNOWN) unk++; }
    if (unk === 0) continue;
    const hit = consider(false, x, colBuf, puz.cols[x], unk, puz.colSlack[x]);
    if (hit) return hit;
  }
  if (bestIndex >= 0 && bestCount <= LINE_BRANCH_MAX) {
    const line = lineBuffer(puz, g, bestIsRow, bestIndex);
    const clue = bestIsRow ? puz.rows[bestIndex] : puz.cols[bestIndex];
    return { isRow: bestIsRow, index: bestIndex, placements: enumeratePlacements(line, clue, bestCount), cell: -1, firstValue: FILLED };
  }
  // No line is branchable whole: branch on a single cell of the
  // most-constrained line (smallest placement count, even when > 40), or of
  // the line with the fewest unknowns when every line was skipped above.
  // A cell is scored by how lopsided its fill likelihood is in its row and
  // in its column: a nearly-forced cell prunes one side almost at once.
  let lineIsRow = bestIsRow;
  let lineIndex = bestIndex;
  if (lineIndex < 0) { lineIsRow = fewestIsRow; lineIndex = fewestIndex; }
  if (lineIndex < 0) return null;
  const line = lineBuffer(puz, g, lineIsRow, lineIndex);
  const clue = lineIsRow ? puz.rows[lineIndex] : puz.cols[lineIndex];
  if (!shallow) {
    // Deep node: no fill-count DP — branch on the first unknown cell of
    // the chosen line, FILLED first, as in pass 1.
    let first = -1;
    for (let i = 0; i < line.length; i++) if (line[i] === UNKNOWN) { first = i; break; }
    if (first < 0) return null;
    const cell = lineIsRow ? lineIndex * W + first : first * W + lineIndex;
    return { isRow: true, index: -1, placements: null, cell, firstValue: FILLED };
  }
  const fc = cachedLineFillCounts(line, clue);
  if (!fc) {
    // Cannot happen after a fixpoint (every line is individually
    // consistent), but stay safe: fall back to the first unknown cell.
    let first = -1;
    for (let i = 0; i < line.length; i++) if (line[i] === UNKNOWN) { first = i; break; }
    if (first < 0) return null;
    const cell = lineIsRow ? lineIndex * W + first : first * W + lineIndex;
    return { isRow: true, index: -1, placements: null, cell, firstValue: FILLED };
  }
  const cands: { cell: number; pos: number; lop: number }[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== UNKNOWN) continue;
    const f = fc.fill[i];
    cands.push({
      cell: lineIsRow ? lineIndex * W + i : i * W + lineIndex,
      pos: i,
      lop: Math.min(f, fc.total - f),
    });
  }
  cands.sort((a, b) => (a.lop - b.lop) || (a.cell - b.cell));
  const crossBuf = new Int8Array(Math.max(W, H));
  let bestCell = -1;
  let bestScore = Infinity;
  let bestFirst = FILLED;
  for (let t = 0; t < Math.min(3, cands.length); t++) {
    const cand = cands[t];
    const fR = fc.fill[cand.pos];
    const tR = fc.total;
    let score = Math.min(fR, tR - fR) / tR;
    let likeSum = fR / tR;
    let likeN = 1;
    if (lineIsRow) {
      const cx = cand.pos;
      for (let y = 0; y < H; y++) crossBuf[y] = g[y * W + cx];
      const cfc = cachedLineFillCounts(crossBuf.subarray(0, H), puz.cols[cx]);
      if (cfc) {
        const fC = cfc.fill[lineIndex];
        const tC = cfc.total;
        score += Math.min(fC, tC - fC) / tC;
        likeSum += fC / tC;
        likeN++;
      }
    } else {
      const cy = cand.pos;
      for (let x = 0; x < W; x++) crossBuf[x] = g[cy * W + x];
      const cfc = cachedLineFillCounts(crossBuf.subarray(0, W), puz.rows[cy]);
      if (cfc) {
        const fC = cfc.fill[lineIndex];
        const tC = cfc.total;
        score += Math.min(fC, tC - fC) / tC;
        likeSum += fC / tC;
        likeN++;
      }
    }
    if (score < bestScore - 1e-12 || (Math.abs(score - bestScore) <= 1e-12 && cand.cell < bestCell)) {
      bestScore = score;
      bestCell = cand.cell;
      bestFirst = likeSum / likeN >= 0.5 ? FILLED : EMPTY;
    }
  }
  if (bestCell < 0) return null;
  return { isRow: true, index: -1, placements: null, cell: bestCell, firstValue: bestFirst };
}

type SearchResult = { solution: Int8Array | null; best: Int8Array | null };

function dfsSearch(puz: Puzzle, start: Int8Array, budget: Budget, nodeCap: number): SearchResult {
  let nodes = 0;
  let best: Int8Array | null = null;
  let bestKnown = -1;
  const consider = (g: Int8Array): void => {
    let known = 0;
    for (let i = 0; i < g.length; i++) if (g[i] !== UNKNOWN) known++;
    if (known > bestKnown) { bestKnown = known; best = g.slice(); }
  };
  const dfs = (grid: Int8Array, depth: number): Int8Array | null => {
    if (budget.exhausted || nodes >= nodeCap) return null;
    nodes++;
    const g = grid.slice();
    const st = propagate(puz, g, budget);
    consider(g);
    if (st === 'solved') return g;
    if (st !== 'stuck') return null;
    const br = chooseBranch(puz, g, depth);
    if (!br) return null;
    if (br.placements) {
      for (const pl of br.placements) {
        const g2 = g.slice();
        if (br.isRow) {
          for (let x = 0; x < puz.width; x++) g2[br.index * puz.width + x] = pl[x];
        } else {
          for (let y = 0; y < puz.height; y++) g2[y * puz.width + br.index] = pl[y];
        }
        const r = dfs(g2, depth + 1);
        if (r) return r;
        if (budget.exhausted || nodes >= nodeCap) return null;
      }
      return null;
    }
    // Single-cell branch: try the more likely value first (per placement
    // counts in the cell's row and column), the other value second.
    const order = br.firstValue === FILLED ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const g2 = g.slice();
      g2[br.cell] = v;
      const r = dfs(g2, depth + 1);
      if (r) return r;
      if (budget.exhausted || nodes >= nodeCap) return null;
    }
    return null;
  };
  const solution = dfs(start, 0);
  return { solution, best };
}

// ------------------------------------------------------------- per-puzzle

// Pass 3 budgets. Pass 2 raised the global cap to 2.0M work and the large
// node cap to 2500 — and the grade slowed ~4x (each execution ~50 s) with
// no extra solve. The counted work (line solves inside propagate) was not
// the culprit: the placement-count sweep and the fill-count DPs in
// chooseBranch are NOT counted in budget.work, so raising the node cap
// raised the real time ~6x on the large puzzles while the counted work
// barely moved. These caps are therefore cut back toward pass 1 (which ran
// ~12 s): global 0.9M counted work, large nodes 500 (pass 1's 400 solved
// the same 5 puzzles; nothing large solved at 2500 either), medium nodes
// 1200, small nodes 1200. Worst case is roughly pass 1's wall or better,
// with the count/fill caches and the shallow-only likelihood analysis
// making each node cheaper than pass 1's.
const GLOBAL_WORK_LIMIT = 900000;
// Work kept in reserve for each puzzle still to come, so an early puzzle
// that burns its whole budget cannot starve the later ones (pass 1: the
// per-puzzle caps summed past the global cap, leaving i009/i010 with
// almost nothing). Every puzzle is guaranteed at least this much.
const RESERVE_PER_REMAINING = 60000;
const shared = { work: 0 };

function countKnown(grid: Int8Array): number {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] !== UNKNOWN) n++;
  return n;
}

function solvePuzzle(puz: Puzzle, index: number, total: number): Int8Array {
  // Per-puzzle memo tables: a line's (clue, pattern) recurs across DFS
  // nodes, so both DPs are cached within one puzzle and dropped after it.
  countCache.clear();
  fillCache.clear();
  const cells = puz.width * puz.height;
  const perPuzzle = cells <= 900 ? 100000 : cells <= 2500 ? 150000 : 200000;
  const nodeCap = cells <= 900 ? 1200 : cells <= 2500 ? 1200 : 500;
  const trialCap = cells <= 900 ? 120 : cells <= 2500 ? 80 : 40;
  const left = GLOBAL_WORK_LIMIT - shared.work;
  const reserve = RESERVE_PER_REMAINING * Math.max(0, total - index - 1);
  const budget: Budget = {
    work: 0,
    limit: Math.max(2000, Math.min(perPuzzle, left - reserve)),
    exhausted: false,
  };
  const grid = new Int8Array(cells);
  const st = propagate(puz, grid, budget);
  if (st === 'solved') { shared.work += budget.work; return grid; }
  if (st === 'stuck' && !budget.exhausted) {
    // Probe, then probe once more on small/medium puzzles if the first
    // pass learned anything: the new known cells can make other cells
    // probe-decidable (probing toward a fixpoint, the cheap half of the
    // pbnsolve technique). A pass that learns nothing would repeat the
    // same trials on the same grid, so it is skipped. Large puzzles get
    // one pass only — their trials are the dearest and bought nothing
    // extra in pass 2.
    let probeStatus: Status = 'stuck';
    const probePasses = cells <= 2500 ? 2 : 1;
    for (let pass = 0; pass < probePasses; pass++) {
      const before = countKnown(grid);
      const pr = probeRoot(puz, grid, budget, trialCap);
      probeStatus = pr.status;
      if (pr.solved) { shared.work += budget.work; return pr.grid; }
      if (pr.status !== 'stuck' || budget.exhausted) break;
      if (pass === 0 && countKnown(grid) === before) break;
    }
    if (probeStatus === 'stuck' && !budget.exhausted) {
      const r = dfsSearch(puz, grid, budget, nodeCap);
      if (r.solution) { shared.work += budget.work; return r.solution; }
      if (r.best) { shared.work += budget.work; return r.best; }
    }
  }
  shared.work += budget.work;
  return grid;
}

// -------------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function fallbackText(puzzlePath: string): string {
  try {
    const raw = readFileSync(puzzlePath, 'utf8').trim().split('\n');
    const parts = raw[0].trim().split(/\s+/);
    const width = Number(parts[0]);
    const height = Number(parts[1]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return ('.'.repeat(width) + '\n').repeat(height);
    }
  } catch {
    // fall through
  }
  return '';
}

const ids = readdirSync(I).sort();
for (let i = 0; i < ids.length; i++) {
  const id = ids[i];
  let text: string;
  try {
    const puz = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    text = gridToText(puz, solvePuzzle(puz, i, ids.length));
  } catch {
    text = fallbackText(join(I, id, 'puzzle.txt'));
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), text);
}
