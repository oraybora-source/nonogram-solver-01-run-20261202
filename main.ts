// Nonogram solver — strategy A: locked-line propagation (exact forward/backward DP
// over placements) + deterministic MRV cell branching + deterministic WORK budget.
// No wall-clock reads, no randomness, no network, no model calls: two executions
// write the same bytes. Node 22, built-in modules only, erasable-syntax TypeScript.
//
// Input:  /input/<id>/puzzle.txt  (or $MAKEFUN_INPUT_DIR/<id>/puzzle.txt)
//   line 1: "<width> <height>"; then one line of block lengths per row (top to bottom),
//   then one per column (left to right); lengths separated by one space, empty clue "0".
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR/<id>/solution.txt)
//   one line per row, exactly width cells, '#' filled, '.' empty, newline after each line.
// A puzzle that exhausts its work budget still gets a valid-format grid (unknown cells
// written '.'): it scores 0 for that puzzle but keeps `passed` = 1 (all instances
// answered in their stated format).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

interface Work {
  units: number;
  limit: number;
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  const rows = lines.slice(1, 1 + height!).map(clue);
  const cols = lines.slice(1 + height!, 1 + height! + width!).map(clue);
  return { width: width!, height: height!, rows, cols };
}

// Shared forward/backward DP over (cells processed, blocks completed, current run
// length) for one line. fwd: reachable states; bwd: states that can complete.
// Returns null when no placement is consistent with the known cells.
// One DP computation = one work unit.
interface LineDP {
  n: number;
  k: number;
  clues: number[];
  stride: number;
  cols: number;
  fwd: Uint8Array;
  bwd: Uint8Array;
  activeFwd: number[][];
  at: (i: number, j: number, l: number) => number;
}

function lineDP(known: Int8Array, clues: number[], work: Work): LineDP | null {
  work.units += 1;
  if (work.units > work.limit) return null; // budget signal: caller checks work.units
  const n = known.length;
  const k = clues.length;
  const maxRun = k === 0 ? 0 : Math.max(...clues);
  const stride = maxRun + 1;
  const cols = k + 1;
  // Only REACHABLE states are iterated (active lists per layer), not the full
  // state space: the dense loops were ~135 us per call, the sparse form ~10x less.
  const fwd = new Uint8Array((n + 1) * cols * stride);
  const at = (i: number, j: number, l: number): number => (i * cols + j) * stride + l;
  const activeFwd: number[][] = Array.from({ length: n + 1 }, () => []);
  const markFwd = (i: number, j: number, l: number): void => {
    const idx = at(i, j, l);
    if (fwd[idx] === 0) {
      fwd[idx] = 1;
      activeFwd[i]!.push(j, l);
    }
  };
  markFwd(0, 0, 0);
  for (let i = 0; i < n; i++) {
    const list = activeFwd[i]!;
    for (let s = 0; s < list.length; s += 2) {
      const j = list[s]!;
      const l = list[s + 1]!;
      const cell = known[i]!;
      if (l === 0) {
        if (cell !== FILLED) markFwd(i + 1, j, 0); // leave cell empty
        if (cell !== EMPTY && j < k) markFwd(i + 1, j, 1); // start block j
      } else {
        if (cell !== EMPTY && l + 1 <= clues[j]!) markFwd(i + 1, j, l + 1); // extend block
        if (cell !== FILLED && l === clues[j]!) markFwd(i + 1, j + 1, 0); // close block
      }
    }
  }
  // Valid end states: all blocks done between blocks, or the last block ends at
  // the final cell (no trailing empty cell required).
  const endOk =
    fwd[at(n, k, 0)] === 1 || (k >= 1 && fwd[at(n, k - 1, clues[k - 1]!)] === 1);
  if (!endOk) return null;
  // bwd[i][j][l]: the suffix from cell i can complete from state (i, j, l).
  const bwd = new Uint8Array((n + 1) * cols * stride);
  const activeBwd: number[][] = Array.from({ length: n + 1 }, () => []);
  const markBwd = (i: number, j: number, l: number): void => {
    const idx = at(i, j, l);
    if (bwd[idx] === 0) {
      bwd[idx] = 1;
      activeBwd[i]!.push(j, l);
    }
  };
  markBwd(n, k, 0);
  if (k >= 1) markBwd(n, k - 1, clues[k - 1]!);
  for (let i = n - 1; i >= 0; i--) {
    const list = activeBwd[i + 1]!;
    // A state (i, j, l) can complete iff some transition on cell i leads to a
    // state in activeBwd[i + 1]; walk those targets backwards.
    for (let s = 0; s < list.length; s += 2) {
      const j2 = list[s]!;
      const l2 = list[s + 1]!;
      const cell = known[i]!;
      // Empty transition into (i+1, j2, 0): from (i, j2, 0) or (i, j2-1, clues[j2-1]).
      if (l2 === 0) {
        if (cell !== FILLED) markBwd(i, j2, 0);
        if (cell !== FILLED && j2 >= 1) markBwd(i, j2 - 1, clues[j2 - 1]!);
      }
      // Filled transition into (i+1, j2, l2): from (i, j2, l2-1) if l2 >= 1.
      if (l2 >= 1 && cell !== EMPTY) markBwd(i, j2, l2 - 1);
    }
  }
  return { n, k, clues, stride, cols, fwd, bwd, activeFwd, at };
}

// Exact per-cell possibilities for one line, from the shared DP.
// Returns null when no valid placement exists (contradiction).
function linePossibilities(
  known: Int8Array,
  clues: number[],
  work: Work,
): { canFill: boolean; canEmpty: boolean }[] | null {
  const dp = lineDP(known, clues, work);
  if (dp === null) return null;
  if (work.units > work.limit) return null; // budget signal
  const { n, k, bwd, activeFwd, at } = dp;
  const out: { canFill: boolean; canEmpty: boolean }[] = [];
  for (let i = 0; i < n; i++) {
    let canFill = false;
    let canEmpty = false;
    const list = activeFwd[i]!;
    for (let s = 0; s < list.length; s += 2) {
      const j = list[s]!;
      const l = list[s + 1]!;
      const cell = known[i]!;
      if (l === 0) {
        if (cell !== FILLED && bwd[at(i + 1, j, 0)] === 1) canEmpty = true;
        if (cell !== EMPTY && j < k && bwd[at(i + 1, j, 1)] === 1) canFill = true;
      } else {
        if (cell !== EMPTY && l + 1 <= clues[j]! && bwd[at(i + 1, j, l + 1)] === 1) canFill = true;
        if (cell !== FILLED && l === clues[j]! && bwd[at(i + 1, j + 1, 0)] === 1) canEmpty = true;
      }
    }
    out.push({ canFill, canEmpty });
  }
  return out;
}

// Propagate line deductions to a fixpoint, using dirty row/column sets so only
// lines touched by a new deduction are re-evaluated. Mutates grid in place.
// dirtyRowInit / dirtyColInit are masks of lines to evaluate first (null = all):
// at the root every line is dirty; at a branch child only the lines touching the
// newly fixed cell are dirty, because the parent grid is already at fixpoint.
// Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
function propagate(
  grid: Int8Array,
  puzzle: Puzzle,
  work: Work,
  dirtyRowInit: Uint8Array | null,
  dirtyColInit: Uint8Array | null,
): 'solved' | 'stuck' | 'contradiction' | 'budget' {
  const { width, height } = puzzle;
  const dirtyRow = new Uint8Array(height);
  const dirtyCol = new Uint8Array(width);
  if (dirtyRowInit === null) dirtyRow.fill(1);
  else dirtyRow.set(dirtyRowInit);
  if (dirtyColInit === null) dirtyCol.fill(1);
  else dirtyCol.set(dirtyColInit);
  const line = new Int8Array(Math.max(width, height));
  const applyLine = (
    isRow: boolean,
    index: number,
  ): 'ok' | 'contradiction' | 'budget' => {
    const n = isRow ? width : height;
    const clues = isRow ? puzzle.rows[index]! : puzzle.cols[index]!;
    for (let t = 0; t < n; t++) {
      line[t] = isRow ? grid[index * width + t]! : grid[t * width + index]!;
    }
    const known = line.subarray(0, n);
    const poss = linePossibilities(known, clues, work);
    if (work.units > work.limit) return 'budget';
    if (poss === null) return 'contradiction';
    for (let t = 0; t < n; t++) {
      const p = poss[t]!;
      if (known[t] === UNKNOWN) {
        if (p.canFill && !p.canEmpty) {
          if (isRow) {
            grid[index * width + t] = FILLED;
            dirtyCol[t] = 1;
          } else {
            grid[t * width + index] = FILLED;
            dirtyRow[t] = 1;
          }
        } else if (!p.canFill && p.canEmpty) {
          if (isRow) {
            grid[index * width + t] = EMPTY;
            dirtyCol[t] = 1;
          } else {
            grid[t * width + index] = EMPTY;
            dirtyRow[t] = 1;
          }
        }
      }
    }
    return 'ok';
  };
  for (;;) {
    let progressed = false;
    for (let r = 0; r < height; r++) {
      if (dirtyRow[r] === 0) continue;
      dirtyRow[r] = 0;
      progressed = true;
      const res = applyLine(true, r);
      if (res !== 'ok') return res;
    }
    for (let c = 0; c < width; c++) {
      if (dirtyCol[c] === 0) continue;
      dirtyCol[c] = 0;
      progressed = true;
      const res = applyLine(false, c);
      if (res !== 'ok') return res;
    }
    if (!progressed) break;
  }
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === UNKNOWN) return 'stuck';
  }
  return 'solved';
}


// MRV branch cell: the first unknown cell of the line (row, then column) with the
// fewest unknown cells. Deterministic tie-break: rows before columns, lowest index.
// (Placement branching was tried in Tahap 8 and REVERTED: on i006 it needed 18.001
// units vs 6.602 for cell branching — the 28-way branch's failed subtrees cost more
// than the shallower cell tree. See optimasi.md O-03.)
function chooseBranchCell(grid: Int8Array, puzzle: Puzzle): number {
  const { width, height } = puzzle;
  let bestCell = -1;
  let bestCount = Number.POSITIVE_INFINITY;
  for (let r = 0; r < height; r++) {
    let count = 0;
    let first = -1;
    for (let c = 0; c < width; c++) {
      if (grid[r * width + c] === UNKNOWN) {
        count++;
        if (first < 0) first = r * width + c;
      }
    }
    if (count > 0 && count < bestCount) {
      bestCount = count;
      bestCell = first;
    }
  }
  for (let c = 0; c < width; c++) {
    let count = 0;
    let first = -1;
    for (let r = 0; r < height; r++) {
      if (grid[r * width + c] === UNKNOWN) {
        count++;
        if (first < 0) first = r * width + c;
      }
    }
    if (count > 0 && count < bestCount) {
      bestCount = count;
      bestCell = first;
    }
  }
  return bestCell;
}

// Recursive MRV cell branching with propagation at every node. Grid is mutated in
// place on success. Returns 'solved' | 'stuck' | 'contradiction' | 'budget'.
function search(
  grid: Int8Array,
  puzzle: Puzzle,
  work: Work,
  dirtyRowInit: Uint8Array | null,
  dirtyColInit: Uint8Array | null,
): 'solved' | 'stuck' | 'contradiction' | 'budget' {
  const res = propagate(grid, puzzle, work, dirtyRowInit, dirtyColInit);
  if (res !== 'stuck') return res;
  if (work.units > work.limit) return 'budget';
  const cell = chooseBranchCell(grid, puzzle);
  if (cell < 0) return 'solved';
  const cellRow = Math.floor(cell / puzzle.width);
  const cellCol = cell % puzzle.width;
  const dRow = new Uint8Array(puzzle.height);
  const dCol = new Uint8Array(puzzle.width);
  dRow[cellRow] = 1;
  dCol[cellCol] = 1;
  for (const value of [FILLED, EMPTY]) {
    const copy = Int8Array.from(grid);
    copy[cell] = value;
    const sub = search(copy, puzzle, work, dRow, dCol);
    if (sub === 'solved') {
      grid.set(copy);
      return 'solved';
    }
    if (sub === 'budget') return 'budget';
  }
  return 'contradiction';
}

// Solve one puzzle within its work budget. Always returns a grid (solved, or the
// best partial grid reached — unknowns written '.' by the caller).
function solvePuzzle(
  puzzle: Puzzle,
  workLimit: number,
): { grid: Int8Array; solved: boolean; workUsed: number } {
  const work: Work = { units: 0, limit: workLimit };
  const grid = new Int8Array(puzzle.width * puzzle.height);
  const res = search(grid, puzzle, work, null, null);
  return { grid, solved: res === 'solved', workUsed: work.units };
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  const puzzles: { id: string; puzzle: Puzzle }[] = [];
  for (const id of ids) {
    const text = readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8');
    puzzles.push({ id, puzzle: parsePuzzle(text) });
  }
  // Solve smallest first (bank points early); work budget shared, allocated
  // proportional to each puzzle's remaining share of cells.
  const order = [...puzzles].sort(
    (a, b) =>
      a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height ||
      (a.id < b.id ? -1 : 1),
  );
  const WORK_TOTAL = 175000;
  let remaining = WORK_TOTAL;
  let remainingCells = order.reduce(
    (sum, p) => sum + p.puzzle.width * p.puzzle.height,
    0,
  );
  const results = new Map<string, Int8Array>();
  for (const { id, puzzle } of order) {
    const cells = puzzle.width * puzzle.height;
    const cap = Math.max(
      5000,
      Math.floor((remaining * cells) / Math.max(1, remainingCells)),
    );
    const { grid, workUsed } = solvePuzzle(puzzle, cap);
    results.set(id, grid);
    remaining = Math.max(0, remaining - workUsed); // unused budget flows to later puzzles
    remainingCells -= cells;
  }
  for (const { id, puzzle } of puzzles) {
    const grid = results.get(id)!;
    const lines: string[] = [];
    for (let r = 0; r < puzzle.height; r++) {
      let row = '';
      for (let c = 0; c < puzzle.width; c++) {
        row += grid[r * puzzle.width + c] === FILLED ? '#' : '.';
      }
      lines.push(row);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), lines.join('\n') + '\n');
  }
}

main();
