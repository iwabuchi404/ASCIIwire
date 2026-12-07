import { DSLNode, Diagnostic, RenderResult, LayoutBox, SizeSpec, BoxRect } from './types.js';

export interface RenderOptions {
  /** Output width in visual columns (default: 80) */
  width?: number;
  /** Default height for root layout nodes without an explicit height (default: 24) */
  height?: number;
}

const LAYOUT_KINDS = new Set(['hstack', 'vstack', 'grid']);
const BORDERED_KINDS = new Set(['header', 'panel', 'table', 'layer']);

function isLayout(kind: string): boolean {
  return LAYOUT_KINDS.has(kind);
}

function isLayer(node: DSLNode): boolean {
  return node.kind === 'layer';
}

function isBordered(node: DSLNode): boolean {
  if (BORDERED_KINDS.has(node.kind)) return true;
  // unknown kinds render as dotted default boxes
  return !isLayout(node.kind) && !['nav', 'list', 'footer'].includes(node.kind);
}

// --- Visual Width Helpers ---

function getVisualWidth(str: string): number {
  let width = 0;
  for (const char of str) {
    width += charWidth(char);
  }
  return width;
}

export function charWidth(char: string): number {
  const code = char.codePointAt(0) || 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2329 && code <= 0x232a) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x2fffd) ||
    (code >= 0x30000 && code <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function visualPadEnd(str: string, targetWidth: number, padChar: string = ' '): string {
  const currentWidth = getVisualWidth(str);
  if (currentWidth >= targetWidth) return str;
  return str + padChar.repeat(targetWidth - currentWidth);
}

// --- 2D character canvas ---

const WIDE_CONT = ''; // marker for the second cell of a full-width char

class Canvas {
  readonly w: number;
  readonly h: number;
  private chars: string[][];
  readonly ids: (string | null)[][];

  constructor(w: number, h: number) {
    this.w = Math.max(0, w);
    this.h = Math.max(0, h);
    this.chars = Array.from({ length: this.h }, () => Array(this.w).fill(' '));
    this.ids = Array.from({ length: this.h }, () => Array(this.w).fill(null));
  }

  /** Claim an id for every cell in rect (called before drawing children). */
  fillIds(rect: BoxRect, id: string) {
    for (let y = rect.y; y < rect.y + rect.h && y < this.h; y++) {
      if (y < 0) continue;
      for (let x = rect.x; x < rect.x + rect.w && x < this.w; x++) {
        if (x < 0) continue;
        this.ids[y][x] = id;
      }
    }
  }

  /** Erase rect to opaque spaces and claim its ids (used for @layer, spec L-5). */
  clearRect(rect: BoxRect, id: string) {
    for (let y = rect.y; y < rect.y + rect.h && y < this.h; y++) {
      if (y < 0) continue;
      for (let x = rect.x; x < rect.x + rect.w && x < this.w; x++) {
        if (x < 0) continue;
        this.clearCell(x, y);
        this.ids[y][x] = id;
      }
    }
  }

  private clearCell(x: number, y: number) {
    const c = this.chars[y][x];
    if (c === WIDE_CONT) {
      // second half of a wide char: remove its head too
      this.chars[y][x] = ' ';
      if (x > 0) { this.chars[y][x - 1] = ' '; }
      return;
    }
    this.chars[y][x] = ' ';
    if (c && charWidth(c) === 2 && x + 1 < this.w) {
      this.chars[y][x + 1] = ' ';
    }
  }

  /**
   * Write a char at a visual cell. A space never overwrites a non-space cell,
   * so borderless children cannot erase a shared border. Wide chars occupy two cells.
   */
  write(x: number, y: number, ch: string, id: string) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    if (ch === ' ' && this.chars[y][x] !== ' ') return; // transparent space
    this.clearCell(x, y);
    if (charWidth(ch) === 2) {
      if (x + 1 >= this.w) return;
      this.clearCell(x + 1, y);
      this.chars[y][x] = ch;
      this.chars[y][x + 1] = WIDE_CONT;
      this.ids[y][x] = id;
      this.ids[y][x + 1] = id;
    } else {
      this.chars[y][x] = ch;
      this.ids[y][x] = id;
    }
  }

  rowText(y: number): string {
    return this.chars[y].filter(c => c !== WIDE_CONT).join('').replace(/\s+$/, '');
  }
}

// --- size spec resolution ---

type RawSizeSpec = SizeSpec | { type: 'invalid' };

function parseSizeSpec(raw: string | undefined, dflt: 'fill' | 'auto'): RawSizeSpec {
  if (raw === undefined || raw === '') return { type: dflt };
  if (raw === 'fill') return { type: 'fill' };
  if (raw === 'auto') return { type: 'auto' };
  let m = raw.match(/^(\d+)%$/);
  if (m) return { type: 'percent', value: parseInt(m[1], 10) };
  m = raw.match(/^(\d+)$/);
  if (m) return { type: 'fixed', value: parseInt(m[1], 10) };
  return { type: 'invalid' };
}

// --- measure / arrange / draw ---

interface Ctx {
  diags: Diagnostic[];
  boxes: LayoutBox[];
  defaultHeight: number;
  measured: Map<DSLNode, { w: number; h: number }>;
  /** @layer nodes deferred until their root screen's flow layout is complete (L-11) */
  layerQueue: { node: DSLNode; basis: BoxRect; canvas: Canvas }[];
}

function contentLines(node: DSLNode): string[] {
  return node.content === '' ? [] : node.content.split('\n');
}

function maxLineWidth(node: DSLNode): number {
  return contentLines(node).reduce((w, l) => Math.max(w, getVisualWidth(l)), 0);
}

function tableShape(node: DSLNode): { colWidths: number[]; rows: string[][] } | null {
  const rows = contentLines(node)
    .filter(l => l.includes('|'))
    .map(line => line.split('|').map(c => c.trim())
      .filter((_, i, a) => !(i === 0 && !a[i]) && !(i === a.length - 1 && !a[i])))
    .filter(row => !row.every(c => c.match(/^[ :-]+$/)));
  if (rows.length === 0) return null;
  const colWidths: number[] = [];
  rows.forEach(row => row.forEach((cell, i) => {
    colWidths[i] = Math.max(colWidths[i] || 0, getVisualWidth(cell));
  }));
  return { colWidths, rows };
}

/** cols=N value of a @grid node, or undefined when missing/invalid. */
function gridColsValue(node: DSLNode): number | undefined {
  const raw = node.params?.cols;
  if (raw === undefined || !/^[+-]?\d+$/.test(raw.trim())) return undefined;
  const v = parseInt(raw, 10);
  return v > 0 ? v : undefined;
}

/** Resolve cols for measuring (warns once via the measure cache); falls back to 1. */
function resolveGridCols(node: DSLNode, ctx: Ctx): number {
  const v = gridColsValue(node);
  if (v !== undefined) return v;
  const raw = node.params?.cols;
  ctx.diags.push({
    severity: 'warning',
    message: raw === undefined
      ? `'@grid' is missing the cols parameter (expected cols=N; using cols=1)`
      : `Invalid cols value '${raw}' (expected a positive integer; using cols=1)`,
    line: node.sourceRange.startLine,
    nodeId: node.id,
  });
  return 1;
}

function measure(node: DSLNode, ctx: Ctx): { w: number; h: number } {
  const cached = ctx.measured.get(node);
  if (cached) return cached;
  let size: { w: number; h: number };
  if (isLayout(node.kind)) {
    node.children.forEach(c => measure(c, ctx));
    // @layer children are out of flow and do not contribute to the parent size (L-1)
    const kids = node.children.filter(c => !isLayer(c)).map(c => measure(c, ctx));
    if (kids.length === 0) {
      size = { w: 0, h: 0 };
    } else if (node.kind === 'grid') {
      const cols = resolveGridCols(node, ctx);
      const cellW = Math.max(...kids.map(k => k.w));
      const rowHs: number[] = [];
      for (let i = 0; i < kids.length; i += cols) {
        rowHs.push(Math.max(...kids.slice(i, i + cols).map(k => k.h)));
      }
      size = {
        w: cols * cellW - (cols - 1), // shared borders
        h: rowHs.reduce((s, h) => s + h, 0) - (rowHs.length - 1),
      };
    } else if (node.kind === 'vstack') {
      size = {
        w: Math.max(...kids.map(k => k.w)),
        h: kids.reduce((s, k) => s + k.h, 0) - (kids.length - 1), // shared borders
      };
    } else {
      size = {
        w: kids.reduce((s, k) => s + k.w, 0) - (kids.length - 1),
        h: Math.max(...kids.map(k => k.h)),
      };
    }
  } else {
    const inner = maxLineWidth(node);
    const n = contentLines(node).length;
    node.children.forEach(c => measure(c, ctx));
    const flowKids = node.children.filter(c => !isLayer(c));
    const childH = flowKids.length > 0
      ? Math.max(0, ...flowKids.map(c => measure(c, ctx).h))
      : 0;
    switch (node.kind) {
      case 'header':
      case 'panel':
      case 'layer':
        size = { w: inner + 4, h: Math.max(3, n + 2 + childH) };
        break;
      case 'nav':
        size = { w: inner + 4, h: Math.max(3, n + 2 + childH) };
        break;
      case 'footer':
        size = { w: Math.max(inner, 1), h: Math.max(3, n + 2 + childH) };
        break;
      case 'list':
        size = { w: Math.max(inner, 1), h: Math.max(1, n + childH) };
        break;
      case 'table': {
        const t = tableShape(node);
        size = t
          ? { w: t.colWidths.reduce((s, w) => s + w, 0) + 3 * t.colWidths.length + 1, h: t.rows.length + 3 + childH }
          : { w: inner + 4, h: Math.max(3, n + 2 + childH) };
        break;
      }
      default: // unknown → default box
        size = { w: inner + 4, h: Math.max(3, n + 2 + childH) };
    }
  }
  ctx.measured.set(node, size);
  return size;
}

function minSize(node: DSLNode, axis: 'w' | 'h'): number {
  if (isLayout(node.kind)) return 1;
  return isBordered(node) ? (axis === 'w' ? 3 : 2) : 1;
}

function normalizeSize(spec: RawSizeSpec, raw: string | undefined, node: DSLNode, axis: string, ctx: Ctx): SizeSpec {
  if (spec.type === 'invalid') {
    ctx.diags.push({
      severity: 'warning',
      message: `Invalid ${axis} value '${raw}' (expected N, N%, fill, or auto)`,
      line: node.sourceRange.startLine,
      nodeId: node.id,
    });
    return { type: axis === 'width' ? 'fill' : 'auto' };
  }
  return spec;
}

/**
 * Distribute `total` among children along one axis.
 * Order: fixed → % → auto → fill (largest remainder). On overflow shrink fill → auto → %,
 * then clip + warning. Shared borders: allocation total is total + (n - 1).
 */
function allocate(
  children: DSLNode[],
  specs: SizeSpec[],
  total: number,
  axis: 'w' | 'h',
  ctx: Ctx,
  parent: DSLNode,
): number[] {
  const n = children.length;
  const T = total + (n - 1);
  const alloc = new Array(n).fill(0);
  const fillIdx: number[] = [];
  const autoIdx: number[] = [];
  const pctIdx: number[] = [];

  for (let i = 0; i < n; i++) {
    const s = specs[i];
    if (s.type === 'fixed') alloc[i] = Math.max(0, s.value);
    else if (s.type === 'percent') alloc[i] = Math.max(0, Math.round((T * s.value) / 100));
    else if (s.type === 'auto') {
      alloc[i] = Math.max(minSize(children[i], axis), ctx.measured.get(children[i])![axis === 'w' ? 'w' : 'h']);
      autoIdx.push(i);
    } else fillIdx.push(i);
  }

  // fill: split remainder equally (largest remainder)
  let rem = T - alloc.reduce((a, b) => a + b, 0);
  if (fillIdx.length > 0 && rem > 0) {
    const base = Math.floor(rem / fillIdx.length);
    let leftover = rem - base * fillIdx.length;
    for (const i of fillIdx) alloc[i] = base + (leftover-- > 0 ? 1 : 0);
  } else if (rem < 0) {
    // overflow: shrink auto then percent toward their minimum
    let over = -rem;
    for (const group of [autoIdx, pctIdx]) {
      for (const i of group) {
        const floor = minSize(children[i], axis);
        const give = Math.min(alloc[i] - floor, over);
        alloc[i] -= give;
        over -= give;
        if (over <= 0) break;
      }
      if (over <= 0) break;
    }
    if (over > 0) {
      ctx.diags.push({
        severity: 'warning',
        message: `Content exceeds the ${axis === 'w' ? 'width' : 'height'} of '${parent.kind}' by ${over} (truncated)`,
        line: parent.sourceRange.startLine,
        nodeId: parent.id,
      });
    }
  }
  return alloc;
}

/** Child width inside a vstack (or a root part): spec resolves against the container, capped by it. */
function resolveConstrained(spec: SizeSpec, measuredW: number, availW: number): number {
  switch (spec.type) {
    case 'fixed': return Math.min(spec.value, availW);
    case 'percent': return Math.min(Math.max(0, Math.round((availW * spec.value) / 100)), availW);
    case 'auto': return Math.min(Math.max(measuredW, 1), availW);
    case 'fill': default: return availW;
  }
}

// --- drawing ---

function drawBorder(c: Canvas, r: BoxRect, style: string, id: string) {
  if (r.w < 2 || r.h < 2) {
    for (let y = r.y; y < r.y + r.h; y++)
      for (let x = r.x; x < r.x + r.w; x++) c.write(x, y, '~', id);
    return;
  }
  if (style === '=') {
    for (let x = r.x; x < r.x + r.w; x++) { c.write(x, r.y, '=', id); c.write(x, r.y + r.h - 1, '=', id); }
  } else {
    for (let x = r.x + 1; x < r.x + r.w - 1; x++) { c.write(x, r.y, style, id); c.write(x, r.y + r.h - 1, style, id); }
    c.write(r.x, r.y, '+', id); c.write(r.x + r.w - 1, r.y, '+', id);
    c.write(r.x, r.y + r.h - 1, '+', id); c.write(r.x + r.w - 1, r.y + r.h - 1, '+', id);
  }
  for (let y = r.y + 1; y < r.y + r.h - 1; y++) {
    c.write(r.x, y, '|', id);
    c.write(r.x + r.w - 1, y, '|', id);
  }
}

function drawText(c: Canvas, x: number, y: number, text: string, maxW: number, id: string) {
  let cx = x;
  for (const ch of text) {
    const w = charWidth(ch);
    if (cx - x + w > maxW) break;
    c.write(cx, y, ch, id);
    cx += w;
  }
}

/** Write content lines into a rect, top-aligned, clipped. Returns rows used. */
function drawContentLines(c: Canvas, node: DSLNode, r: BoxRect): number {
  const lines = contentLines(node);
  let y = r.y;
  for (const line of lines) {
    if (y >= r.y + r.h) break;
    drawText(c, r.x, y, line, r.w, node.id);
    y++;
  }
  return y - r.y;
}

function drawTable(c: Canvas, node: DSLNode, r: BoxRect, ctx: Ctx) {
  const t = tableShape(node);
  if (!t) { drawBorder(c, r, '-', node.id); drawContentLines(c, node, innerRect(r)); return; }

  let { colWidths, rows } = t;
  const n = colWidths.length;
  const fixed = 3 * n + 1; // separators + padding
  const availCells = r.w - fixed;
  const natural = colWidths.reduce((a, b) => a + b, 0);
  if (natural > availCells) {
    ctx.diags.push({
      severity: 'warning',
      message: `Table '${node.id}' columns shrunk to fit width ${r.w}`,
      line: node.sourceRange.startLine,
      nodeId: node.id,
    });
    colWidths = colWidths.map(w => Math.max(1, Math.floor((w * availCells) / natural)));
  }

  const sep = (y: number) => {
    c.write(r.x, y, '+', node.id);
    let x = r.x + 1;
    for (const w of colWidths) {
      for (let i = 0; i < w + 2; i++) c.write(x++, y, '-', node.id);
      c.write(x++, y, '+', node.id);
    }
  };
  const drawRow = (y: number, row: string[]) => {
    let x = r.x;
    c.write(x++, y, '|', node.id);
    for (let i = 0; i < n; i++) {
      drawText(c, x + 1, y, visualPadEnd(row[i] || '', colWidths[i]), colWidths[i], node.id);
      x += colWidths[i] + 2;
      c.write(x++, y, '|', node.id);
    }
  };

  let y = r.y;
  const end = r.y + r.h;
  if (y < end) sep(y++);
  if (y < end) drawRow(y++, rows[0]);
  if (y < end) sep(y++);
  for (let i = 1; i < rows.length && y < end - 1; i++) drawRow(y++, rows[i]);
  if (y < end) sep(y++);
}

function innerRect(r: BoxRect): BoxRect {
  return { x: r.x + 2, y: r.y + 1, w: Math.max(0, r.w - 4), h: Math.max(0, r.h - 2) };
}

/** Centered text block (nav, footer): content vertically and horizontally centered in rect. */
function drawCentered(c: Canvas, node: DSLNode, r: BoxRect) {
  const lines = contentLines(node);
  const blockH = lines.length;
  const startY = r.y + Math.max(0, Math.floor((r.h - blockH) / 2));
  lines.forEach((line, i) => {
    const w = getVisualWidth(line);
    const x = r.x + Math.max(0, Math.floor((r.w - w) / 2));
    drawText(c, x, startY + i, line, r.w, node.id);
  });
}

function drawPart(node: DSLNode, r: BoxRect, c: Canvas, ctx: Ctx) {
  let contentArea: BoxRect;
  switch (node.kind) {
    case 'header':
      drawBorder(c, r, '=', node.id);
      contentArea = innerRect(r);
      drawCentered(c, node, contentArea);
      break;
    case 'table':
      drawTable(c, node, r, ctx);
      contentArea = { x: r.x, y: r.y + Math.min(r.h, (tableShape(node)?.rows.length ?? 0) + 3), w: r.w, h: 0 };
      break;
    case 'nav':
    case 'footer':
      drawCentered(c, node, r);
      contentArea = r;
      break;
    case 'list':
      contentArea = r;
      drawContentLines(c, node, r);
      break;
    case 'panel':
      drawBorder(c, r, '-', node.id);
      contentArea = innerRect(r);
      drawContentLines(c, node, contentArea);
      break;
    case 'layer':
      c.clearRect(r, node.id); // opaque: hides whatever is below (L-5)
      drawBorder(c, r, '-', node.id);
      contentArea = innerRect(r);
      drawContentLines(c, node, contentArea);
      break;
    default: // unknown → dotted default box
      drawBorder(c, r, '.', node.id);
      contentArea = innerRect(r);
      drawContentLines(c, node, contentArea);
  }

  // Children inside a part render as an implicit vstack below its content.
  // @layer children are out of flow: they are queued and drawn later, on top (L-1, L-4).
  if (node.children.length > 0) {
    const usedH = node.kind === 'table' ? 0 : contentLines(node).length;
    const childArea: BoxRect = {
      x: contentArea.x,
      y: contentArea.y + usedH,
      w: contentArea.w,
      h: Math.max(0, contentArea.h - usedH),
    };
    if (childArea.h > 0) {
      arrangeChildrenVertical(node.children, childArea, c, ctx, r);
    } else {
      if (node.children.some(ch => !isLayer(ch))) {
        ctx.diags.push({
          severity: 'warning',
          message: `Children inside '${node.kind}' have no room and are not rendered`,
          line: node.sourceRange.startLine,
          nodeId: node.id,
        });
      }
      for (const ch of node.children) {
        if (isLayer(ch)) ctx.layerQueue.push({ node: ch, basis: { ...r }, canvas: c });
      }
    }
  }
}

// --- arrange ---

function arrangeChildrenVertical(children: DSLNode[], r: BoxRect, c: Canvas, ctx: Ctx, basis: BoxRect = r) {
  const flow = children.filter(ch => !isLayer(ch));
  const specs = flow.map(ch =>
    normalizeSize(parseSizeSpec(ch.params?.height, 'auto'), ch.params?.height, ch, 'height', ctx));
  const alloc = flow.length > 0
    ? allocate(flow, specs, r.h, 'h', ctx, { kind: 'vstack', id: '', sourceRange: { startLine: 0, endLine: 0 } } as DSLNode)
    : [];
  let fi = 0;
  let y = r.y;
  for (const child of children) {
    if (isLayer(child)) {
      ctx.layerQueue.push({ node: child, basis: { ...basis }, canvas: c });
      continue;
    }
    const ch = alloc[fi++];
    if (ch <= 0) continue;
    const wSpec = normalizeSize(parseSizeSpec(child.params?.width, 'fill'), child.params?.width, child, 'width', ctx);
    const cw = resolveConstrained(wSpec, ctx.measured.get(child)!.w, r.w);
    arrange(child, { x: r.x, y, w: cw, h: ch }, c, ctx);
    y += ch - 1; // shared border
  }
}

function arrange(node: DSLNode, r: BoxRect, c: Canvas, ctx: Ctx) {
  if (r.w <= 0 || r.h <= 0) return;
  c.fillIds(r, node.id);
  ctx.boxes.push({ nodeId: node.id, kind: node.kind, rect: { ...r } });

  if (node.kind === 'vstack') {
    if (node.children.length === 0) return;
    const flow = node.children.filter(ch => !isLayer(ch));
    const specs = flow.map(ch =>
      normalizeSize(parseSizeSpec(ch.params?.height, 'auto'), ch.params?.height, ch, 'height', ctx));
    const alloc = flow.length > 0 ? allocate(flow, specs, r.h, 'h', ctx, node) : [];
    let fi = 0;
    let y = r.y;
    for (const child of node.children) {
      if (isLayer(child)) {
        ctx.layerQueue.push({ node: child, basis: { ...r }, canvas: c });
        continue;
      }
      const ch = alloc[fi++];
      if (ch <= 0) continue;
      const wSpec = normalizeSize(parseSizeSpec(child.params?.width, 'fill'), child.params?.width, child, 'width', ctx);
      const cw = resolveConstrained(wSpec, ctx.measured.get(child)!.w, r.w);
      arrange(child, { x: r.x, y, w: cw, h: ch }, c, ctx);
      y += ch - 1;
    }
    return;
  }

  if (node.kind === 'hstack') {
    if (node.children.length === 0) return;
    const flow = node.children.filter(ch => !isLayer(ch));
    const specs = flow.map(ch =>
      normalizeSize(parseSizeSpec(ch.params?.width, 'fill'), ch.params?.width, ch, 'width', ctx));
    const alloc = flow.length > 0 ? allocate(flow, specs, r.w, 'w', ctx, node) : [];
    // Row height: tallest child's resolved height, capped by the container.
    // Cross-axis default is fill so columns stretch to the row height
    // (mirrors vstack children defaulting to width=fill).
    let rowH = 0;
    for (const child of flow) {
      const hSpec = normalizeSize(parseSizeSpec(child.params?.height, 'fill'), child.params?.height, child, 'height', ctx);
      let ch: number;
      switch (hSpec.type) {
        case 'fixed': ch = hSpec.value; break;
        case 'percent': ch = Math.round((r.h * hSpec.value) / 100); break;
        case 'fill': ch = r.h; break;
        default: ch = ctx.measured.get(child)!.h;
      }
      rowH = Math.max(rowH, ch);
    }
    if (rowH > r.h) {
      ctx.diags.push({
        severity: 'warning',
        message: `hstack children exceed height ${r.h} (truncated)`,
        line: node.sourceRange.startLine,
        nodeId: node.id,
      });
      rowH = r.h;
    }
    let fi = 0;
    let x = r.x;
    for (const child of node.children) {
      if (isLayer(child)) {
        ctx.layerQueue.push({ node: child, basis: { ...r }, canvas: c });
        continue;
      }
      const cw = alloc[fi++];
      if (cw <= 0) continue;
      arrange(child, { x, y: r.y, w: cw, h: rowH }, c, ctx);
      x += cw - 1; // shared border
    }
    return;
  }

  if (node.kind === 'grid') {
    if (node.children.length === 0) return;
    const cols = gridColsValue(node) ?? 1;
    const flow = node.children.filter(ch => !isLayer(ch));

    // Equal cell widths (largest remainder), shared borders like hstack.
    // A child's own width spec does not shrink its cell: the cell wins.
    const T = r.w + (cols - 1);
    const baseW = Math.floor(T / cols);
    const leftover = T - baseW * cols;
    const cellWs = Array.from({ length: cols }, (_, i) => baseW + (i < leftover ? 1 : 0));
    const cellXs: number[] = [];
    {
      let cx = r.x;
      for (const w of cellWs) { cellXs.push(cx); cx += w - 1; }
    }

    // Row heights: tallest resolved child height per row (hstack cross-axis rules).
    // fill contributes its measured height here (it means "fill the row", resolved
    // at placement below), so rows size from content/fixed/% and leftover height
    // stays blank at the bottom of the grid box.
    const rowCount = Math.ceil(flow.length / cols);
    const rowYs: number[] = [];
    const rowEffHs: number[] = [];
    {
      let y = r.y;
      let truncated = false;
      for (let row = 0; row < rowCount; row++) {
        let rowH = 0;
        for (const child of flow.slice(row * cols, row * cols + cols)) {
          const hSpec = normalizeSize(parseSizeSpec(child.params?.height, 'auto'), child.params?.height, child, 'height', ctx);
          let ch: number;
          switch (hSpec.type) {
            case 'fixed': ch = hSpec.value; break;
            case 'percent': ch = Math.round((r.h * hSpec.value) / 100); break;
            default: ch = ctx.measured.get(child)!.h; // auto / fill: measured height sizes the row
          }
          rowH = Math.max(rowH, ch);
        }
        const remaining = r.y + r.h - y;
        const eff = Math.max(0, Math.min(rowH, remaining));
        rowYs.push(y);
        rowEffHs.push(eff);
        if (eff < rowH) truncated = true;
        if (eff > 0) y += eff - 1; // shared border
      }
      if (truncated) {
        ctx.diags.push({
          severity: 'warning',
          message: `'@grid' content exceeds the height of its box (truncated)`,
          line: node.sourceRange.startLine,
          nodeId: node.id,
        });
      }
    }

    // Place flow children row-major into cells; queue @layer children in document order
    let fi = 0;
    for (const child of node.children) {
      if (isLayer(child)) {
        ctx.layerQueue.push({ node: child, basis: { ...r }, canvas: c });
        continue;
      }
      const row = Math.floor(fi / cols);
      const col = fi % cols;
      fi++;
      const cellH = rowEffHs[row];
      if (cellH <= 0) continue;
      arrange(child, { x: cellXs[col], y: rowYs[row], w: cellWs[col], h: cellH }, c, ctx);
    }
    return;
  }

  drawPart(node, r, c, ctx);
}

// --- @layer placement (spec L-1..L-11) ---

function layerWarn(ctx: Ctx, node: DSLNode, message: string) {
  ctx.diags.push({ severity: 'warning', message, line: node.sourceRange.startLine, nodeId: node.id });
}

/** 9-point anchor: the named point of the layer coincides with the same point of the basis box. */
function parseAnchorPoint(raw: string | undefined, node: DSLNode, ctx: Ctx): { ax: number; ay: number } {
  if (raw === undefined || raw === '') return { ax: 0.5, ay: 0.5 };
  const tokens = raw.toLowerCase().replace(/_/g, '-').split('-').filter(t => t !== '');
  const center = { ax: 0.5, ay: 0.5 };
  if (tokens.length === 1) {
    switch (tokens[0]) {
      case 'center': case 'centre': return center;
      case 'top': return { ax: 0.5, ay: 0 };
      case 'bottom': return { ax: 0.5, ay: 1 };
      case 'left': return { ax: 0, ay: 0.5 };
      case 'right': return { ax: 1, ay: 0.5 };
    }
  } else if (tokens.length === 2) {
    let ax: number | undefined;
    let ay: number | undefined;
    for (const t of tokens) {
      if (t === 'left') ax = 0;
      else if (t === 'right') ax = 1;
      else if (t === 'top') ay = 0;
      else if (t === 'bottom') ay = 1;
    }
    if (ax !== undefined && ay !== undefined) return { ax, ay };
  }
  layerWarn(ctx, node, `Invalid anchor '${raw}' (expected a 9-point name such as center, top-left, or bottom-right; using center)`);
  return center;
}

function parseOffset(raw: string | undefined, node: DSLNode, ctx: Ctx): { x: number; y: number } {
  if (raw === undefined || raw === '') return { x: 0, y: 0 };
  const m = raw.match(/^([+-]?\d+)\s*,\s*([+-]?\d+)$/);
  if (!m) {
    layerWarn(ctx, node, `Invalid offset '${raw}' (expected x,y in cells)`);
    return { x: 0, y: 0 };
  }
  return { x: parseInt(m[1], 10), y: parseInt(m[2], 10) };
}

function alignAlong(start: number, targetLen: number, len: number, align: string): number {
  if (align === 'center') return start + Math.round((targetLen - len) / 2);
  if (align === 'end') return start + targetLen - len;
  return start; // start
}

/**
 * Draw one queued @layer on top of its canvas. Runs after the whole root
 * screen's flow layout, so anchor-to targets resolve even when written
 * after the layer (L-11). Document order is preserved by the queue (L-4).
 */
function processLayer(
  entry: { node: DSLNode; basis: BoxRect; canvas: Canvas },
  idBoxes: Map<string, BoxRect>,
  ctx: Ctx,
) {
  const { node, basis, canvas } = entry;
  const measured = ctx.measured.get(node)!;
  const wSpec = normalizeSize(parseSizeSpec(node.params?.width, 'auto'), node.params?.width, node, 'width', ctx);
  const hSpec = normalizeSize(parseSizeSpec(node.params?.height, 'auto'), node.params?.height, node, 'height', ctx);
  const resolveLen = (spec: SizeSpec, basisLen: number, autoLen: number): number => {
    switch (spec.type) {
      case 'fixed': return Math.max(0, spec.value);
      case 'percent': return Math.max(0, Math.round((basisLen * spec.value) / 100));
      case 'fill': return basisLen;
      default: return Math.max(1, autoLen);
    }
  };
  const w = resolveLen(wSpec, basis.w, measured.w);
  const h = resolveLen(hSpec, basis.h, measured.h);
  if (w <= 0 || h <= 0) return;

  let x: number;
  let y: number;
  const anchorTo = node.params?.['anchor-to']?.trim();
  if (anchorTo) {
    const t = idBoxes.get(anchorTo);
    if (!t) {
      layerWarn(ctx, node, `anchor-to target '${anchorTo}' not found (placed at parent center)`);
      x = basis.x + Math.round((basis.w - w) / 2);
      y = basis.y + Math.round((basis.h - h) / 2);
    } else {
      let place = (node.params?.place ?? 'below').toLowerCase();
      if (!['below', 'above', 'left', 'right'].includes(place)) {
        layerWarn(ctx, node, `Invalid place '${node.params?.place}' (expected below, above, left, or right; using below)`);
        place = 'below';
      }
      let placeAlign = (node.params?.['place-align'] ?? 'start').toLowerCase();
      if (!['start', 'center', 'end'].includes(placeAlign)) {
        layerWarn(ctx, node, `Invalid place-align '${node.params?.['place-align']}' (expected start, center, or end; using start)`);
        placeAlign = 'start';
      }
      switch (place) {
        case 'above':
          x = alignAlong(t.x, t.w, w, placeAlign);
          y = t.y - h;
          break;
        case 'left':
          x = t.x - w;
          y = alignAlong(t.y, t.h, h, placeAlign);
          break;
        case 'right':
          x = t.x + t.w;
          y = alignAlong(t.y, t.h, h, placeAlign);
          break;
        default: // below
          x = alignAlong(t.x, t.w, w, placeAlign);
          y = t.y + t.h;
          break;
      }
    }
  } else {
    const { ax, ay } = parseAnchorPoint(node.params?.anchor, node, ctx);
    x = basis.x + Math.round(ax * (basis.w - w));
    y = basis.y + Math.round(ay * (basis.h - h));
  }

  const off = parseOffset(node.params?.offset, node, ctx);
  x += off.x;
  y += off.y;

  // Clip to the parent box (L-7)
  const cx = Math.max(x, basis.x);
  const cy = Math.max(y, basis.y);
  const right = Math.min(x + w, basis.x + basis.w);
  const bottom = Math.min(y + h, basis.y + basis.h);
  if (right <= cx || bottom <= cy) {
    layerWarn(ctx, node, `@layer '${node.id}' is outside its parent box (clipped)`);
    return;
  }
  if (cx !== x || cy !== y || right !== x + w || bottom !== y + h) {
    layerWarn(ctx, node, `@layer '${node.id}' overflows its parent box (clipped)`);
  }
  arrange(node, { x: cx, y: cy, w: right - cx, h: bottom - cy }, canvas, ctx);
}

// --- entry point ---

export function renderASCII(nodes: DSLNode[], options: RenderOptions = {}): RenderResult {
  const W = options.width ?? 80;
  const ctx: Ctx = { diags: [], boxes: [], defaultHeight: options.height ?? 24, measured: new Map(), layerQueue: [] };

  for (const n of nodes) measure(n, ctx);

  const asciiLines: string[] = [];
  const grid: (string | null)[][] = [];
  let yOffset = 0;

  for (const node of nodes) {
    const boxStart = ctx.boxes.length;
    const queueStart = ctx.layerQueue.length;
    const m = ctx.measured.get(node)!;
    const wSpec = normalizeSize(parseSizeSpec(node.params?.width, isLayout(node.kind) ? 'fill' : 'auto'), node.params?.width, node, 'width', ctx);
    const w = resolveConstrained(wSpec, m.w, W);

    let h: number;
    const hRaw = node.params?.height;
    // Layout roots default to the configurable minimum height; part roots default to auto
    const hSpec = normalizeSize(parseSizeSpec(hRaw, isLayout(node.kind) ? 'fill' : 'auto'), hRaw, node, 'height', ctx);
    if (isLayout(node.kind)) {
      if (hSpec.type === 'fixed') {
        h = hSpec.value;
        if (m.h > h) {
          ctx.diags.push({
            severity: 'warning',
            message: `'${node.kind}' height=${h} is smaller than content (${m.h}); truncated`,
            line: node.sourceRange.startLine,
            nodeId: node.id,
          });
        }
      } else if (hSpec.type === 'auto') {
        h = m.h;
      } else {
        // unspecified / fill / % → default height as minimum, extends with content
        h = Math.max(ctx.defaultHeight, m.h);
      }
    } else {
      h = hSpec.type === 'fixed' ? hSpec.value
        : hSpec.type === 'percent' ? Math.round((ctx.defaultHeight * hSpec.value) / 100)
        : m.h;
    }

    const canvas = new Canvas(w, Math.max(1, h));
    arrange(node, { x: 0, y: 0, w, h }, canvas, ctx);

    // Draw this screen's @layer nodes on top, in document order (L-4).
    // Flow layout is complete here, so anchor-to resolves forward references (L-11);
    // boxes drawn by a layer itself become targets for later layers in the same screen.
    const idBoxes = new Map<string, BoxRect>();
    for (let i = boxStart; i < ctx.boxes.length; i++) {
      const b = ctx.boxes[i];
      if (!idBoxes.has(b.nodeId)) idBoxes.set(b.nodeId, b.rect);
    }
    for (let qi = queueStart; qi < ctx.layerQueue.length; qi++) {
      const newBoxStart = ctx.boxes.length;
      processLayer(ctx.layerQueue[qi], idBoxes, ctx);
      for (let i = newBoxStart; i < ctx.boxes.length; i++) {
        const b = ctx.boxes[i];
        if (!idBoxes.has(b.nodeId)) idBoxes.set(b.nodeId, b.rect);
      }
    }

    if (asciiLines.length > 0) {
      asciiLines.push('');
      grid.push(Array(W).fill(null));
      yOffset++;
    }
    for (let y = 0; y < canvas.h; y++) {
      asciiLines.push(canvas.rowText(y));
      grid.push(canvas.ids[y]);
    }
    // boxes for this root were recorded in canvas-local coords; shift into document coords
    for (let i = boxStart; i < ctx.boxes.length; i++) {
      ctx.boxes[i].rect.y += yOffset;
    }
    yOffset += canvas.h;
  }

  return {
    ascii: asciiLines.join('\n'),
    grid,
    boxes: ctx.boxes,
    diagnostics: ctx.diags,
  };
}
