import { DSLNode, Diagnostic, LayoutBox } from './types.js';
import { charWidth } from './renderer.js';

export interface ParseASCIIOptions {
  /** Boxes from a renderASCII result (same screen(s)); enables exact tree reconstruction. */
  boxes?: LayoutBox[];
  /** ID grid from a renderASCII result; improves content extraction when boxes are given. */
  grid?: (string | null)[][];
}

export interface ParseASCIIResult {
  nodes: DSLNode[];
  diagnostics: Diagnostic[];
  /** Serialized DSL that re-renders to (an approximation of) the input ASCII. */
  dsl: string;
}

const LAYOUT_KINDS = new Set(['hstack', 'vstack', 'grid']);
const BORDERLESS_KINDS = new Set(['nav', 'list', 'footer']);

function isLayoutKind(kind: string): boolean {
  return LAYOUT_KINDS.has(kind);
}

function isBorderedKind(kind: string): boolean {
  return !isLayoutKind(kind) && !BORDERLESS_KINDS.has(kind);
}

function createNode(
  kind: string,
  params: Record<string, string>,
  content: string,
  children: DSLNode[],
): DSLNode {
  return {
    id: '',
    level: 0,
    kind,
    params: Object.keys(params).length > 0 ? params : undefined,
    content,
    contentLineNos: [],
    children,
    sourceRange: { startLine: 0, endLine: 0 },
  };
}

function sizeParams(w: number, h: number): Record<string, string> {
  return { width: String(w), height: String(h) };
}

// ---------------------------------------------------------------------
// DSL serialization (also assigns parser-style ids and source ranges)
// ---------------------------------------------------------------------

function quoteParamValue(v: string): string {
  return /[\s"=]/.test(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v;
}

export function nodesToDSL(nodes: DSLNode[]): string {
  const lines: string[] = [];
  const PARAM_ORDER = ['width', 'height', 'cols', 'offset', 'anchor', 'anchor-to', 'place', 'place-align', 'id'];

  const visit = (node: DSLNode, level: number, id: string) => {
    node.id = id;
    node.level = level;
    node.sourceRange.startLine = lines.length;
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const key of PARAM_ORDER) {
      if (node.params && key in node.params) {
        parts.push(`${key}=${quoteParamValue(node.params[key])}`);
        seen.add(key);
      }
    }
    if (node.params) {
      for (const [k, v] of Object.entries(node.params)) {
        if (!seen.has(k)) parts.push(`${k}=${quoteParamValue(v)}`);
      }
    }
    lines.push(`${'  '.repeat(level)}@${node.kind}${parts.length ? ' ' + parts.join(' ') : ''}`);
    node.contentLineNos = [];
    if (node.content) {
      for (const raw of node.content.split('\n')) {
        if (raw === '') continue; // blank content lines cannot be represented in the DSL
        const text = raw.startsWith('@') ? '@' + raw : raw;
        lines.push('  '.repeat(level + 1) + text);
        node.contentLineNos.push(lines.length - 1);
      }
    }
    node.children.forEach((child, i) => visit(child, level + 1, `${id}-${i}`));
    node.sourceRange.endLine = lines.length - 1;
  };

  nodes.forEach((node, i) => visit(node, 0, `root-${i}`));
  return lines.length ? lines.join('\n') + '\n' : '';
}

// ---------------------------------------------------------------------
// Visual-cell grid (wide chars occupy two cells; '' marks continuation)
// ---------------------------------------------------------------------

type Cells = string[][];

function toCells(ascii: string): Cells {
  const rows: Cells = [];
  let maxW = 0;
  for (const line of ascii.split(/\r?\n/)) {
    const cells: string[] = [];
    for (const ch of line) {
      cells.push(ch);
      if (charWidth(ch) === 2) cells.push('');
    }
    rows.push(cells);
    maxW = Math.max(maxW, cells.length);
  }
  for (const r of rows) while (r.length < maxW) r.push(' ');
  return rows;
}

interface Region { x: number; y: number; w: number; h: number }
interface Frame { kind: 'header' | 'panel' | 'dotted' | 'table'; x: number; y: number; w: number; h: number; cols?: number[] }

// ---------------------------------------------------------------------
// Metadata-assisted reconstruction (boxes/grid from renderASCII)
// ---------------------------------------------------------------------

function buildFromBoxes(
  cells: Cells,
  boxes: LayoutBox[],
  grid: ((string | null)[][] | undefined),
  diagnostics: Diagnostic[],
): DSLNode[] | null {
  interface Entry { box: LayoutBox; idx: number; node: DSLNode | null; parent: Entry | null }
  const entries: Entry[] = boxes.map((box, idx) => ({ box, idx, node: null, parent: null }));
  const area = (b: LayoutBox) => b.rect.w * b.rect.h;
  const contains = (a: LayoutBox, b: LayoutBox) =>
    a.rect.x <= b.rect.x && a.rect.y <= b.rect.y &&
    a.rect.x + a.rect.w >= b.rect.x + b.rect.w && a.rect.y + a.rect.h >= b.rect.y + b.rect.h;

  for (const e of entries) {
    let best: Entry | null = null;
    for (const cand of entries) {
      if (cand.idx >= e.idx || cand === e) continue;
      if (!contains(cand.box, e.box)) continue;
      if (!best || area(cand.box) < area(best.box) ||
        (area(cand.box) === area(best.box) && cand.idx > best.idx)) {
        best = cand;
      }
    }
    e.parent = best;
  }

  const childrenOf = new Map<Entry, Entry[]>();
  const roots: Entry[] = [];
  for (const e of entries) {
    if (e.parent) {
      const arr = childrenOf.get(e.parent) ?? [];
      arr.push(e);
      childrenOf.set(e.parent, arr);
    } else {
      roots.push(e);
    }
  }
  for (const arr of childrenOf.values()) arr.sort((a, b) => a.idx - b.idx);
  roots.sort((a, b) => a.idx - b.idx);
  if (roots.length === 0) return null;

  const cellAt = (x: number, y: number): string => cells[y]?.[x] ?? ' ';

  const buildNode = (e: Entry): DSLNode => {
    if (e.node) return e.node;
    const { box } = e;
    const kids = (childrenOf.get(e) ?? []).map(buildNode);
    const params = sizeParams(box.rect.w, box.rect.h);

    if (box.kind === 'grid') {
      const firstRowY = Math.min(...kids.map((_, i) => (childrenOf.get(e) ?? [])[i].box.rect.y));
      const cols = (childrenOf.get(e) ?? []).filter(k => k.box.rect.y === firstRowY).length;
      if (cols > 0) params.cols = String(cols);
    }
    if (box.kind === 'layer' && e.parent) {
      const p = e.parent.box.rect;
      const cx = p.x + Math.round((p.w - box.rect.w) / 2);
      const cy = p.y + Math.round((p.h - box.rect.h) / 2);
      const dx = box.rect.x - cx;
      const dy = box.rect.y - cy;
      if (dx !== 0 || dy !== 0) params.offset = `${dx},${dy}`;
    }
    if (!/^root(-\d+)+$/.test(box.nodeId) && /^[A-Za-z][\w-]*$/.test(box.nodeId)) {
      params.id = box.nodeId;
    }

    const content = extractContent(e, childrenOf.get(e) ?? []);
    e.node = createNode(box.kind, params, content, kids);
    return e.node;
  };

  function extractContent(e: Entry, kidEntries: Entry[]): string {
    const { box } = e;
    if (isLayoutKind(box.kind)) return '';
    const kidRects = kidEntries.map(k => k.box.rect);
    const owned = (x: number, y: number): boolean => {
      if (grid) return grid[y]?.[x] === box.nodeId;
      return !kidRects.some(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
    };
    const rowText = (y: number, x0: number, x1: number): string => {
      let s = '';
      for (let x = x0; x < x1; x++) s += owned(x, y) ? cellAt(x, y) : ' ';
      return s.replace(/\s+$/, '');
    };

    if (box.kind === 'table') {
      const lines: string[] = [];
      for (let y = box.rect.y; y < box.rect.y + box.rect.h; y++) {
        const t = rowText(y, box.rect.x, box.rect.x + box.rect.w);
        if (/^\+(-+\+)+$/.test(t)) continue;
        const inner = t.startsWith('|') ? t.slice(1) : t;
        const trimmedEnd = inner.endsWith('|') ? inner.slice(0, -1) : inner;
        const cellsText = trimmedEnd.split('|').map(c => c.trim());
        lines.push(`| ${cellsText.join(' | ')} |`);
      }
      return lines.join('\n');
    }

    const bordered = isBorderedKind(box.kind);
    const tx = bordered ? box.rect.x + 2 : box.rect.x;
    const ty = bordered ? box.rect.y + 1 : box.rect.y;
    const tw = bordered ? Math.max(0, box.rect.w - 4) : box.rect.w;
    const th = bordered ? Math.max(0, box.rect.h - 2) : box.rect.h;
    const lines: string[] = [];
    for (let y = ty; y < ty + th; y++) lines.push(rowText(y, tx, tx + tw));

    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    const centered = box.kind === 'header' || box.kind === 'nav' || box.kind === 'footer';
    if (centered) {
      while (lines.length && lines[0].trim() === '') lines.shift();
      return lines.map(l => l.trim()).join('\n');
    }
    return lines.join('\n');
  }

  return roots.map(buildNode);
}

// ---------------------------------------------------------------------
// Text-only reverse parsing
// ---------------------------------------------------------------------

class TextParser {
  private diagnostics: Diagnostic[] = [];
  constructor(private cells: Cells) {}

  parse(): { nodes: DSLNode[]; diagnostics: Diagnostic[] } {
    const H = this.cells.length;
    const nodes: DSLNode[] = [];
    let y = 0;
    while (y < H) {
      while (y < H && this.rowAllSpace(y, 0, this.width())) y++;
      if (y >= H) break;
      const start = y;
      let w = 0;
      while (y < H && !this.rowAllSpace(y, 0, this.width())) {
        w = Math.max(w, this.lastNonSpace(y) + 1);
        y++;
      }
      const node = this.parseRegion({ x: 0, y: start, w, h: y - start });
      if (node) nodes.push(node);
    }
    return { nodes, diagnostics: this.diagnostics };
  }

  private width(): number { return this.cells[0]?.length ?? 0; }
  private cell(x: number, y: number): string { return this.cells[y]?.[x] ?? ' '; }
  private warn(message: string, line: number) {
    this.diagnostics.push({ severity: 'warning', message, line });
  }
  private rowAllSpace(y: number, x: number, w: number): boolean {
    for (let i = x; i < x + w; i++) if (this.cell(i, y) !== ' ' && this.cell(i, y) !== '') return false;
    return true;
  }
  private regionAllSpace(r: Region): boolean {
    for (let y = r.y; y < r.y + r.h; y++) if (!this.rowAllSpace(y, r.x, r.w)) return false;
    return true;
  }
  private lastNonSpace(y: number): number {
    const row = this.cells[y] ?? [];
    for (let x = row.length - 1; x >= 0; x--) if (row[x] !== ' ' && row[x] !== '') return x;
    return -1;
  }
  private rowText(x: number, y: number, w: number): string {
    let s = '';
    for (let i = x; i < x + w; i++) s += this.cell(i, y);
    return s.replace(/\s+$/, '');
  }

  /** Panel-style top border starting at (x,y). Returns frame width and border char. */
  private borderRunAt(y: number, x: number, maxW: number): { fw: number; ch: string } | null {
    if (this.cell(x, y) !== '+') return null;
    if (this.cell(x + 1, y) === '+') return { fw: 2, ch: '-' };
    const ch = this.cell(x + 1, y);
    if (ch !== '-' && ch !== '.') return null;
    let i = x + 1;
    while (i < x + maxW && this.cell(i, y) === ch) i++;
    if (this.cell(i, y) !== '+') return null;
    return { fw: i - x + 1, ch };
  }

  private headerRunAt(y: number, x: number, maxW: number): number | null {
    if (this.cell(x, y) !== '=') return null;
    let i = x;
    while (i < x + maxW && this.cell(i, y) === '=') i++;
    const fw = i - x;
    return fw >= 2 ? fw : null;
  }

  private segmentAll(y: number, x: number, w: number, pred: (c: string) => boolean): boolean {
    for (let i = x; i < x + w; i++) if (!pred(this.cell(i, y))) return false;
    return true;
  }

  private sidesOk(x: number, fw: number, y0: number, y1: number): boolean {
    for (let y = y0; y < y1; y++) {
      if (this.cell(x, y) !== '|' || this.cell(x + fw - 1, y) !== '|') return false;
    }
    return true;
  }

  private detectFrameAt(x: number, y: number, maxW: number, maxH: number): Frame | null {
    const borderish = (c: string) => c === '+' || c === '-' || c === '=' || c === '.' || c === '|';
    // header: '=' top; bottom may be overwritten by the next sibling's top border
    const hfw = this.headerRunAt(y, x, maxW);
    if (hfw) {
      for (let by = y + 1; by < y + maxH; by++) {
        if (!this.segmentAll(by, x, hfw, borderish)) continue;
        if (this.cell(x, by) === '|') continue;
        if (this.sidesOk(x, hfw, y + 1, by)) return { kind: 'header', x, y, w: hfw, h: by - y + 1 };
      }
    }
    // panel / dotted; bottom may be overwritten by the next sibling's top border
    const tr = this.borderRunAt(y, x, maxW);
    if (tr) {
      for (let by = y + 1; by < y + maxH; by++) {
        const bottomOk = this.segmentAll(by, x, tr.fw, borderish) &&
          this.cell(x, by) !== '|' && this.cell(x + tr.fw - 1, by) !== '|';
        if (!bottomOk) continue;
        if (this.sidesOk(x, tr.fw, y + 1, by)) {
          return { kind: tr.ch === '.' ? 'dotted' : 'panel', x, y, w: tr.fw, h: by - y + 1 };
        }
      }
    }
    return null;
  }

  private detectTableAt(x: number, y: number, maxW: number, maxH: number): Frame | null {
    let runFw = 0;
    while (x + runFw < x + maxW && (this.cell(x + runFw, y) === '+' || this.cell(x + runFw, y) === '-')) runFw++;
    if (runFw < 3) return null;
    const plus: number[] = [];
    for (let i = 0; i < runFw; i++) if (this.cell(x + i, y) === '+') plus.push(i);
    // The table may be narrower than its container: the shared border row then
    // continues as dashes past the table's right edge. Try each '+' position
    // (largest first) as the right edge and keep the first valid table.
    for (let e = plus.length - 1; e >= 2; e--) {
      const fw = plus[e] + 1;
      const frame = this.tryTableAt(x, y, fw, maxH, plus.slice(0, e + 1));
      if (frame) return frame;
    }
    return null;
  }

  private tryTableAt(x: number, y: number, fw: number, maxH: number, cols: number[]): Frame | null {
    const isSep = (ry: number) => cols.every(c => this.cell(x + c, ry) === '+') &&
      this.segmentAll(ry, x, fw, c => c === '+' || c === '-');
    const isData = (ry: number) => cols.every(c => this.cell(x + c, ry) === '|');
    const end = y + maxH;
    // Table shape: sep(top), data, sep, data..., sep(bottom).
    // Require >= 2 data rows (an internal separator): a single-row table is
    // geometrically panels side by side and is parsed as such.
    if (y + 1 >= end || !isData(y + 1)) return null;
    let dataCount = 1;
    let ry = y + 2;
    if (ry >= end || !isSep(ry)) return null;
    ry++;
    while (ry < end) {
      if (isSep(ry)) {
        return dataCount >= 2 ? { kind: 'table', x, y, w: fw, h: ry - y + 1, cols } : null;
      }
      if (!isData(ry)) return null;
      dataCount++;
      ry++;
    }
    return null;
  }

  private detectAnyFrameAt(x: number, y: number, maxW: number, maxH: number): Frame | null {
    return this.detectTableAt(x, y, maxW, maxH) ?? this.detectFrameAt(x, y, maxW, maxH);
  }

  private parseRegion(r: Region): DSLNode | null {
    if (r.w <= 0 || r.h <= 0 || this.regionAllSpace(r)) return null;
    const frame = this.detectAnyFrameAt(r.x, r.y, r.w, r.h);
    if (frame && frame.w === r.w && frame.h === r.h) return this.framedNode(frame);

    const hs = this.tryHorizontalSplit(r);
    if (hs && hs.length >= 2) {
      return createNode('hstack', sizeParams(r.w, r.h), '', hs);
    }

    if (this.containsFrame(r)) {
      const children = this.parseStackSegments(r);
      if (children.length === 0) return null;
      if (children.length === 1) return children[0];
      return createNode('vstack', sizeParams(r.w, r.h), '', children);
    }

    return this.textBlockNode(r);
  }

  private containsFrame(r: Region): boolean {
    for (let y = r.y; y < r.y + r.h; y++) {
      if (this.detectAnyFrameAt(r.x, y, r.w, r.y + r.h - y)) return true;
    }
    return false;
  }

  private parseStackSegments(r: Region): DSLNode[] {
    const children: DSLNode[] = [];
    const bottom = r.y + r.h;
    let y = r.y;
    let guard = 0;
    let lastFrameBottom = -1;
    while (y < bottom && guard++ < 10000) {
      if (this.rowAllSpace(y, r.x, r.w)) { y++; continue; }
      const frame = this.detectAnyFrameAt(r.x, y, r.w, bottom - y);
      if (frame) {
        // A frame narrower than the region may be the first cell of an
        // hstack band on the same rows; prefer the horizontal interpretation.
        let node: DSLNode;
        if (frame.w < r.w && frame.kind !== 'table') {
          const band: Region = { x: r.x, y: frame.y, w: r.w, h: frame.h };
          const hs = this.tryHorizontalSplit(band);
          node = hs && hs.length >= 2
            ? createNode('hstack', sizeParams(band.w, band.h), '', hs)
            : this.framedNode(frame);
        } else {
          node = this.framedNode(frame);
        }
        children.push(node);
        const prevBottom = frame.y + frame.h - 1;
        lastFrameBottom = prevBottom;
        // Next sibling may share this border row as its top; otherwise consume it.
        const next = this.detectAnyFrameAt(r.x, prevBottom, r.w, bottom - prevBottom);
        y = next && next.y + next.h - 1 > prevBottom ? prevBottom : prevBottom + 1;
        continue;
      }
      const start = y;
      while (y < bottom && !this.rowAllSpace(y, r.x, r.w)) {
        if (y > start && this.detectAnyFrameAt(r.x, y, r.w, bottom - y)) break;
        y++;
      }
      const node = this.parseGapRegion({ x: r.x, y: start, w: r.w, h: y - start });
      if (node) {
        // A borderless text node after a framed sibling starts its rect on the
        // shared border row; offset content by the rows in between so the
        // border row stays intact on re-render.
        if (node.kind === 'list' && lastFrameBottom >= 0 && start > lastFrameBottom) {
          const offsetRows = start - lastFrameBottom;
          node.content = '\n'.repeat(offsetRows) + node.content;
          if (node.params) node.params.height = String(parseInt(node.params.height ?? '0', 10) + offsetRows);
          lastFrameBottom = -1;
        }
        children.push(node);
      }
    }
    return children;
  }

  private parseGapRegion(r: Region): DSLNode | null {
    const hs = this.tryHorizontalSplit(r);
    if (hs && hs.length >= 2) {
      return createNode('hstack', sizeParams(r.w, r.h), '', hs);
    }
    return this.textBlockNode(r);
  }

  private tryHorizontalSplit(r: Region): DSLNode[] | null {
    const cols: number[] = [];
    const borderish = new Set(['+', '-', '=', '.', '|']);
    for (let x = r.x + 1; x < r.x + r.w - 1; x++) {
      if (this.cell(x, r.y) !== '+') continue;
      let ok = true;
      for (let y = r.y; y < r.y + r.h; y++) {
        if (!borderish.has(this.cell(x, y))) { ok = false; break; }
      }
      if (ok) cols.push(x);
    }
    if (cols.length === 0) return null;
    const starts = [r.x, ...cols];
    const children: DSLNode[] = [];
    for (let i = 0; i < starts.length; i++) {
      const bw = i < starts.length - 1 ? starts[i + 1] - starts[i] + 1 : r.x + r.w - starts[i];
      const node = this.parseRegion({ x: starts[i], y: r.y, w: bw, h: r.h });
      if (node) children.push(node);
    }
    return children.length >= 2 ? children : null;
  }

  private framedNode(frame: Frame): DSLNode {
    const params = sizeParams(frame.w, frame.h);
    if (frame.kind === 'table') {
      const colPos = frame.cols ?? [];
      const lines: string[] = [];
      for (let y = frame.y + 1; y < frame.y + frame.h - 1; y++) {
        const isSep = colPos.every(c => this.cell(frame.x + c, y) === '+') &&
          this.segmentAll(y, frame.x, frame.w, c => c === '+' || c === '-');
        if (isSep) continue;
        const cellsText: string[] = [];
        for (let i = 0; i + 1 < colPos.length; i++) {
          cellsText.push(this.rowText(frame.x + colPos[i] + 1, y, colPos[i + 1] - colPos[i] - 1).trim());
        }
        lines.push(`| ${cellsText.join(' | ')} |`);
      }
      return createNode('table', params, lines.join('\n'), []);
    }

    if (frame.kind === 'dotted') {
      this.warn('Dotted frame (unknown kind in the original) emitted as @panel', frame.y);
    }
    const kind = frame.kind === 'header' ? 'header' : 'panel';
    const inner: Region = { x: frame.x + 2, y: frame.y + 1, w: Math.max(0, frame.w - 4), h: Math.max(0, frame.h - 2) };
    if (inner.w <= 0 || inner.h <= 0) return createNode(kind, params, '', []);

    let childStart = -1;
    for (let ry = inner.y; ry < inner.y + inner.h; ry++) {
      if (this.detectAnyFrameAt(inner.x, ry, inner.w, inner.y + inner.h - ry)) { childStart = ry; break; }
    }
    const contentEnd = childStart >= 0 ? childStart : inner.y + inner.h;
    const lines: string[] = [];
    for (let y = inner.y; y < contentEnd; y++) {
      lines.push(kind === 'header' ? this.rowText(inner.x, y, inner.w).trim() : this.rowText(inner.x, y, inner.w));
    }
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (kind === 'header') {
      while (lines.length && lines[0].trim() === '') lines.shift();
    }
    const children = childStart >= 0
      ? this.parseStackSegments({ x: inner.x, y: childStart, w: inner.w, h: inner.y + inner.h - childStart })
      : [];
    return createNode(kind, params, lines.join('\n'), children);
  }

  private textBlockNode(r: Region): DSLNode | null {
    const lines: string[] = [];
    for (let y = r.y; y < r.y + r.h; y++) lines.push(this.rowText(r.x, y, r.w));
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    while (lines.length && lines[0].trim() === '') lines.shift();
    if (lines.length === 0) return null;
    const looksList = lines.every(l => l.trim() === '-' || l.trimStart().startsWith('- '));
    if (!looksList) {
      this.warn('Borderless text region emitted as @list (original kind unknown)', r.y);
    }
    return createNode('list', sizeParams(r.w, r.h), lines.join('\n'), []);
  }
}

// ---------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------

export function parseASCII(ascii: string, options: ParseASCIIOptions = {}): ParseASCIIResult {
  const diagnostics: Diagnostic[] = [];
  const cells = toCells(ascii);

  let nodes: DSLNode[] | null = null;
  if (options.boxes && options.boxes.length > 0) {
    nodes = buildFromBoxes(cells, options.boxes, options.grid, diagnostics);
    if (!nodes) {
      diagnostics.push({ severity: 'warning', message: 'Boxes hint did not produce a tree; falling back to text parsing' });
    }
  }
  if (!nodes) {
    const textResult = new TextParser(cells).parse();
    nodes = textResult.nodes;
    diagnostics.push(...textResult.diagnostics);
  }

  const dsl = nodesToDSL(nodes);
  return { nodes, diagnostics, dsl };
}
