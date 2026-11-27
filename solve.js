// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch makefun-diff 1.0.0
// returns for { old, new }, byte for byte, including its tie-break between equally short edit scripts.
//
// It does the same work with different data structures: lines are interned to integer ids once, so the
// Myers search compares integers instead of strings, its furthest-reaching points live in one typed
// array, and the edit script is rebuilt from a compact trace of those points instead of millions of
// linked-list nodes. The rule itself (prefix/suffix, greedy Myers with the deletion favoured on a tie,
// no edge pruning, every equal run followed to its end) is makefun-diff 1.0.0's, unchanged.

const FORMAT = 'makefun-diff/1';

/** Scratch for every level's furthest points, kept across the cases of a run. */
let arena = new Int32Array(0);
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines as offsets into it: line i is text.slice(starts[i], ends[i]), its "\n" included. */
function tokenize(text) {
  const length = text.length;
  let capacity = 1 << 14;
  let starts = new Int32Array(capacity);
  let ends = new Int32Array(capacity);
  let n = 0;
  let s = 0;
  let at = text.indexOf('\n');
  while (at !== -1) {
    if (n === capacity) {
      capacity *= 2;
      const ns = new Int32Array(capacity);
      ns.set(starts);
      const ne = new Int32Array(capacity);
      ne.set(ends);
      starts = ns;
      ends = ne;
    }
    starts[n] = s;
    ends[n] = at + 1;
    n++;
    s = at + 1;
    at = text.indexOf('\n', s);
  }
  if (s < length) {
    if (n === capacity) {
      const ns = new Int32Array(capacity + 1);
      ns.set(starts);
      const ne = new Int32Array(capacity + 1);
      ne.set(ends);
      starts = ns;
      ends = ne;
    }
    starts[n] = s;
    ends[n] = length;
    n++;
  }
  return { starts, ends, n };
}

/** One id per distinct line of both texts, from a shared open-addressed table (FNV-1a over code units). */
function intern(shared, text, toks) {
  const { table, cap, idStart, idEnd, idText } = shared;
  const { starts, ends, n } = toks;
  const ids = new Int32Array(n);
  const mask = cap - 1;
  for (let i = 0; i < n; i++) {
    const s = starts[i];
    const e = ends[i];
    const len = e - s;
    let h = 0x811c9dc5;
    for (let j = s; j < e; j++) h = Math.imul(h ^ text.charCodeAt(j), 0x01000193);
    let slot = h & mask;
    for (;;) {
      const id = table[slot];
      if (id === -1) {
        const id2 = shared.count++;
        table[slot] = id2;
        idStart[id2] = s;
        idEnd[id2] = e;
        idText[id2] = text;
        ids[i] = id2;
        break;
      }
      const rs = idStart[id];
      if (idEnd[id] - rs === len) {
        const rt = idText[id];
        let j = 0;
        while (j < len && text.charCodeAt(s + j) === rt.charCodeAt(rs + j)) j++;
        if (j === len) {
          ids[i] = id;
          break;
        }
      }
      slot = (slot + 1) & mask;
    }
  }
  return ids;
}

/**
 * makefun-diff 1.0.0's edit script of a into b as runs of {k, c}: Myers's greedy search from the first
 * lines, the furthest (d-1)-point on k - 1 (a deletion) against the one on k + 1 (an insertion), the
 * deletion when both reach the same point, never past either end, every equal run followed as far as it
 * goes, the first path to both ends the script.
 *
 * Each level keeps only its own diagonals, in one small typed array (level d: d + 1 points, k = -d + 2j),
 * so the neighbour a level reads is one sequential index away and nothing has to be copied out. Both
 * texts end in a sentinel id no real line has, which ends a run of equal lines without a bounds test.
 */
function editRuns(a, b) {
  const n = a.length - 1;
  const m = b.length - 1;
  if (n === 0 && m === 0) return [];
  const maxEdit = n + m;
  const nm1 = n - 1;
  const mm1 = m - 1;
  let x = -1;
  let y = -1;
  while (a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  // Every level's points in one buffer, level d at d * (d + 1) / 2 (d + 1 of them), grown by doubling.
  // One arena serves every case of a run (each case writes the slots it reads), so the search does not
  // hand the collector a large array per case.
  if (arena.length < 1 << 20) arena = new Int32Array(1 << 20);
  let flat = arena;
  flat[0] = x;
  if (x === nm1 && y === mm1) return n === 0 ? [] : [{ k: KEEP, c: n }];

  let D = 0;
  for (let d = 1; d <= maxEdit; d++) {
    const curBase = (d * (d + 1)) >> 1;
    const need = curBase + d + 1;
    if (need > flat.length) {
      const grown = new Int32Array(need > flat.length * 2 ? need : flat.length * 2);
      grown.set(flat);
      flat = grown;
      arena = grown;
    }
    const prevBase = curBase - d;
    let xr = -2;
    let xa = flat[prevBase];
    let done = false;
    let k = -d;
    for (let j = 0; j <= d; j++, k += 2) {
      const canRemove = xr !== -2 && xr < nm1;
      const canAdd = xa !== -2 && xa - k < m;
      if (canRemove || canAdd) {
        let nx;
        if (canRemove && (!canAdd || xr + 1 >= xa)) nx = xr + 1;
        else nx = xa;
        let ny = nx - k;
        while (a[nx + 1] === b[ny + 1]) {
          nx++;
          ny++;
        }
        flat[curBase + j] = nx;
        if (nx === nm1 && ny === mm1) {
          done = true;
          break;
        }
      } else flat[curBase + j] = -2;
      xr = xa;
      xa = j + 1 < d ? flat[prevBase + j + 1] : -2;
    }
    if (done) {
      D = d;
      break;
    }
  }

  // The walk back: the same choice, replayed from each level's kept points, giving the runs in order.
  const kinds = [];
  const counts = [];
  let cx = n;
  let cy = m;
  for (let d = D; d > 0; d--) {
    const k = cx - cy;
    const prevBase = ((d - 1) * d) >> 1;
    const j = (k + d) >> 1;
    const jr = j - 1;
    const xr = jr >= 0 ? flat[prevBase + jr] : -2;
    const xa = j < d ? flat[prevBase + j] : -2;
    const canRemove = xr !== -2 && xr < nm1;
    const canAdd = xa !== -2 && xa - k < m;
    const del = canRemove && (!canAdd || xr + 1 >= xa);
    let prevCx;
    let prevCy;
    if (del) {
      prevCx = xr + 1;
      prevCy = prevCx - (k - 1);
    } else {
      prevCx = xa + 1;
      prevCy = prevCx - (k + 1);
    }
    const snake = cx - prevCx - (del ? 1 : 0);
    if (snake > 0) {
      kinds.push(KEEP);
      counts.push(snake);
    }
    kinds.push(del ? DELETE : INSERT);
    counts.push(1);
    cx = prevCx;
    cy = prevCy;
  }
  if (cx > 0) {
    kinds.push(KEEP);
    counts.push(cx);
  }
  const out = [];
  for (let i = kinds.length - 1; i >= 0; i--) out.push({ k: kinds[i], c: counts[i] });
  return out;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" alone when it ended without one. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const A = tokenize(oldText);
  const B = tokenize(newText);
  const n = A.n;
  const m = B.n;

  const shared = {
    table: new Int32Array(1 << Math.max(4, Math.ceil(Math.log2(n + m + 2)) + 1)).fill(-1),
    cap: 0,
    count: 0,
    idStart: new Int32Array(n + m + 1),
    idEnd: new Int32Array(n + m + 1),
    idText: new Array(n + m + 1),
  };
  shared.cap = shared.table.length;
  const a = intern(shared, oldText, A);
  const b = intern(shared, newText, B);

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  // The middle of both texts, each with a sentinel id past its last line, for the search to run over.
  // Ids go in 16-bit slots when they all fit, so the search reads both texts out of the cache.
  const aLen = n - prefix - suffix;
  const bLen = m - prefix - suffix;
  const narrow = shared.count < 0xfffe;
  const aMid = narrow ? new Uint16Array(aLen + 1) : new Int32Array(aLen + 1);
  aMid.set(a.subarray(prefix, prefix + aLen));
  if (narrow) aMid[aLen] = 0xfffe;
  else aMid[aLen] = -1;
  const bMid = narrow ? new Uint16Array(bLen + 1) : new Int32Array(bLen + 1);
  bMid.set(b.subarray(prefix, prefix + bLen));
  if (narrow) bMid[bLen] = 0xffff;
  else bMid[bLen] = -2;

  const runs = [];
  if (prefix > 0) runs.push({ k: KEEP, c: prefix });
  const mid = editRuns(aMid, bMid);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push({ k: KEEP, c: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.k === KEEP) {
      o += r.c;
      p += r.c;
      continue;
    }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.k === DELETE) {
      c.dels += r.c;
      o += r.c;
      deleted += r.c;
    } else {
      c.ins += r.c;
      p += r.c;
      inserted += r.c;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [FORMAT + ' old=' + n + ' new=' + m + ' hunks=' + hunks.length + ' deleted=' + deleted + ' inserted=' + inserted + '\n'];
  const aStart = A.starts;
  const aEnd = A.ends;
  const bStart = B.starts;
  const bEnd = B.ends;
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push('@ ' + (oldStart + 1) + ' ' + (oldEnd - oldStart) + ' ' + (newStart + 1) + ' ' + (newEnd - newStart) + '\n');
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', oldText.slice(aStart[at], aEnd[at])));
      for (let i = 0; i < c.dels; i++) {
        const t = c.o + i;
        out.push(written('-', oldText.slice(aStart[t], aEnd[t])));
      }
      for (let i = 0; i < c.ins; i++) {
        const t = c.p + i;
        out.push(written('+', newText.slice(bStart[t], bEnd[t])));
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldText.slice(aStart[at], aEnd[at])));
  }
  return out.join('');
}
