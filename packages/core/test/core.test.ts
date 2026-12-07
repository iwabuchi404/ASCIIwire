import { describe, it, expect } from 'vitest';
import { parseDSL } from '../src/parser.js';
import { renderASCII } from '../src/renderer.js';
import { parseASCII } from '../src/reverseParser.js';

describe('DSL Parser (v3)', () => {
  it('should parse @kind elements with indent hierarchy', () => {
    const { nodes, diagnostics } = parseDSL(`@vstack
  @header
    Hello`);
    expect(diagnostics).toHaveLength(0);
    expect(nodes).toHaveLength(1);
    expect(nodes[0].kind).toBe('vstack');
    expect(nodes[0].children).toHaveLength(1);
    expect(nodes[0].children[0].kind).toBe('header');
    expect(nodes[0].children[0].content.trim()).toBe('Hello');
  });

  it('should parse key=value and quoted parameters', () => {
    const { nodes } = parseDSL(`@vstack
  @panel width=30% title="a b c" id=detail
    X`);
    const p = nodes[0].children[0];
    expect(p.params?.width).toBe('30%');
    expect(p.params?.title).toBe('a b c');
    expect(p.id).toBe('detail');
  });

  it('sourceRange covers descendants', () => {
    const { nodes } = parseDSL(`@vstack
  @panel
    content
  @panel
    more`);
    // vstack range covers all element + content lines
    expect(nodes[0].sourceRange.endLine).toBe(4);
    expect(nodes[0].children[0].sourceRange.endLine).toBe(2);
  });

  it('warns on unknown kind, bare params, and duplicate ids', () => {
    const { diagnostics } = parseDSL(`@vstack
  @weird
    x
  @panel id=a
  @panel id=a badparam`);
    const msgs = diagnostics.map(d => d.message).join('\n');
    expect(msgs).toContain("Unknown kind 'weird'");
    expect(msgs).toContain("Duplicate id 'a'");
    expect(msgs).toContain("'badparam' has no value");
  });

  it('warns on indent jumps', () => {
    const { diagnostics } = parseDSL(`@vstack
      @panel
        x`);
    expect(diagnostics.some(d => d.message.includes('Indent jumps'))).toBe(true);
  });

  it('treats @@ as escaped content, not an element', () => {
    const { nodes } = parseDSL(`@panel
  @@notanelement`);
    expect(nodes[0].children).toHaveLength(0);
    expect(nodes[0].content).toContain('@notanelement');
  });
});

describe('ASCII Renderer (v3)', () => {
  it('should render vstack with header and shared borders', () => {
    const { nodes } = parseDSL(`@vstack
  @header
    Hello
  @panel
    Box`);
    const r = renderASCII(nodes, { width: 20, height: 10 });
    expect(r.ascii).toContain('====');
    expect(r.ascii).toContain('Hello');
    expect(r.ascii).toContain('+--');
  });

  it('should distribute hstack widths: fixed, percent, fill', () => {
    const { nodes } = parseDSL(`@vstack
  @hstack height=5
    @panel width=10
      A
    @panel width=50%
      B
    @panel width=fill
      C`);
    const r = renderASCII(nodes, { width: 40, height: 10 });
    const boxes = Object.fromEntries(r.boxes.map(b => [b.nodeId, b.rect]));
    const hstack = nodes[0].children[0];
    expect(boxes[hstack.children[0].id].w).toBe(10);
    expect(boxes[hstack.children[1].id].w).toBe(Math.round(42 * 0.5));
    expect(boxes[hstack.children[2].id].w).toBe(42 - 10 - Math.round(42 * 0.5));
  });

  it('should apply default height 24 to root layouts', () => {
    const { nodes } = parseDSL(`@vstack
  @panel
    x`);
    const r = renderASCII(nodes, { width: 20 });
    expect(r.ascii.split('\n')).toHaveLength(24);
  });

  it('should let fill children absorb remaining height', () => {
    const { nodes } = parseDSL(`@vstack
  @header
    T
  @panel height=fill
    Body`);
    const r = renderASCII(nodes, { width: 20, height: 10 });
    const panel = r.boxes.find(b => b.kind === 'panel')!;
    expect(panel.rect.h + panel.rect.y).toBe(10);
  });

  it('should render unknown kinds as dotted boxes with warning', () => {
    const { nodes } = parseDSL(`@vstack
  @custom
    hi`);
    const r = renderASCII(nodes, { width: 20, height: 6 });
    expect(r.ascii).toContain('+.');
    expect(r.ascii).toContain('hi');
  });

  it('should treat multiple roots as separate screens', () => {
    const { nodes } = parseDSL(`@header
  One
@header
  Two`);
    const r = renderASCII(nodes, { width: 20 });
    const lines = r.ascii.split('\n');
    expect(lines.filter(l => l === '')).toHaveLength(1); // separator blank line
    expect(r.ascii).toContain('One');
    expect(r.ascii).toContain('Two');
  });

  it('hstack children without height spec stretch to the row height', () => {
    const { nodes } = parseDSL(`@vstack
  @hstack height=fill
    @vstack width=30%
      @nav
        menu
    @panel width=fill
      body`);
    const r = renderASCII(nodes, { width: 40, height: 20 });
    const hstackNode = nodes[0].children[0];
    const hstack = r.boxes.find(b => b.nodeId === hstackNode.id)!;
    const childIds = new Set(hstackNode.children.map(c => c.id));
    const childBoxes = r.boxes.filter(b => childIds.has(b.nodeId));
    expect(childBoxes).toHaveLength(2);
    for (const b of childBoxes) {
      expect(b.rect.h).toBe(hstack.rect.h);
    }
  });

  it('should warn and truncate when fixed height overflows', () => {
    const { nodes } = parseDSL(`@vstack height=4
  @panel height=8
    x`);
    const r = renderASCII(nodes, { width: 20 });
    expect(r.diagnostics.some(d => d.message.includes('exceeds') || d.message.includes('truncated'))).toBe(true);
    expect(r.ascii.split('\n')).toHaveLength(4);
  });
});

describe('@layer (spec L-1..L-11)', () => {
  const layerBox = (r: ReturnType<typeof renderASCII>, id: string) =>
    r.boxes.find(b => b.nodeId === id)!;

  it('parses @layer as an implemented kind (no deferred warning)', () => {
    const { diagnostics } = parseDSL(`@vstack
  @layer width=10
    M`);
    expect(diagnostics).toHaveLength(0);
  });

  it('is out of flow: siblings keep their layout as if the layer were absent (L-1)', () => {
    const src = (withLayer: boolean) => `@vstack height=10
  @panel height=fill id=main
    Body${withLayer ? '\n  @layer width=6 height=3 id=m\n    M' : ''}`;
    const without = renderASCII(parseDSL(src(false)).nodes, { width: 20 });
    const withL = renderASCII(parseDSL(src(true)).nodes, { width: 20 });
    expect(layerBox(withL, 'main').rect).toEqual(layerBox(without, 'main').rect);
  });

  it('defaults to anchor=center of the parent box (L-1, L-2)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=6 height=3 id=m
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'm').rect).toEqual({ x: 7, y: 4, w: 6, h: 3 });
  });

  it('places by 9-point anchor plus offset=x,y (L-2)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=6 height=3 anchor=top-left offset=2,1 id=tl
    M
  @layer width=6 height=3 anchor=bottom-right id=br
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'tl').rect).toEqual({ x: 2, y: 1, w: 6, h: 3 });
    expect(layerBox(r, 'br').rect).toEqual({ x: 14, y: 7, w: 6, h: 3 });
  });

  it('sizes % and fill against the parent box (L-3)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=50% height=fill id=m
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'm').rect).toEqual({ x: 5, y: 0, w: 10, h: 10 });
  });

  it('anchor-to places the layer outside the target: place/place-align (L-8)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel width=10 height=3 id=btn
    BTN
  @panel height=fill
    rest
  @layer width=6 height=3 anchor-to=btn id=below
    T
  @layer width=4 height=2 anchor-to=btn place=right place-align=center id=right
    T`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'below').rect).toEqual({ x: 0, y: 3, w: 6, h: 3 });
    expect(layerBox(r, 'right').rect).toEqual({ x: 10, y: 1, w: 4, h: 2 });
  });

  it('resolves anchor-to targets written after the layer (L-11)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @layer width=8 height=3 anchor-to=btn id=tip
    TIP
  @panel width=10 height=3 id=btn
    BTN
  @panel height=fill
    rest`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'tip').rect).toEqual({ x: 0, y: 3, w: 8, h: 3 });
    expect(r.diagnostics).toHaveLength(0);
  });

  it('falls back to parent center with a warning when the target is missing (L-10)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=6 height=3 anchor-to=nope id=m
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'm').rect).toEqual({ x: 7, y: 4, w: 6, h: 3 });
    expect(r.diagnostics.some(d => d.message.includes("anchor-to target 'nope' not found"))).toBe(true);
  });

  it('clips overflow beyond the parent box with a warning (L-7)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=10 height=3 anchor=bottom-right offset=4,0 id=m
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'm').rect).toEqual({ x: 14, y: 7, w: 6, h: 3 });
    expect(r.diagnostics.some(d => d.message.includes('overflows its parent box (clipped)'))).toBe(true);
  });

  it('is opaque and wins the id grid over what is below (L-5, L-6)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill id=base
    SECRET-LINE
  @layer width=14 height=4 anchor=top-left id=m
    MODAL`);
    const r = renderASCII(nodes, { width: 20 });
    expect(r.ascii).not.toContain('SECRET-LINE');
    expect(r.ascii).toContain('MODAL');
    expect(r.grid[2][3]).toBe('m');
  });

  it('later layers in document order draw on top of earlier ones (L-4)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=10 height=3 id=first
    FIRST
  @layer width=10 height=3 id=second
    SECOND`);
    const r = renderASCII(nodes, { width: 20 });
    expect(r.ascii).toContain('SECOND');
    expect(r.ascii).not.toContain('FIRST');
    expect(r.grid[5][10]).toBe('second');
  });

  it('degrades invalid anchor/offset to center with warnings', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @panel height=fill
    Body
  @layer width=6 height=3 anchor=banana offset=abc id=m
    M`);
    const r = renderASCII(nodes, { width: 20 });
    expect(layerBox(r, 'm').rect).toEqual({ x: 7, y: 4, w: 6, h: 3 });
    const msgs = r.diagnostics.map(d => d.message).join('\n');
    expect(msgs).toContain("Invalid anchor 'banana'");
    expect(msgs).toContain("Invalid offset 'abc'");
  });
});

describe('@grid (cols=N equal cells)', () => {
  const box = (r: ReturnType<typeof renderASCII>, id: string) =>
    r.boxes.find(b => b.nodeId === id);

  it('parses @grid as an implemented kind (no deferred warning)', () => {
    const { diagnostics } = parseDSL(`@grid cols=2
  @panel
    A`);
    expect(diagnostics).toHaveLength(0);
  });

  it('lays out equal cells row-major with shared borders', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @grid cols=2
    @panel id=a
      A
    @panel id=b
      B
    @panel id=c
      C
    @panel id=d
      D`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'a')!.rect).toEqual({ x: 0, y: 0, w: 11, h: 3 });
    expect(box(r, 'b')!.rect).toEqual({ x: 10, y: 0, w: 10, h: 3 });
    expect(box(r, 'c')!.rect).toEqual({ x: 0, y: 2, w: 11, h: 3 });
    expect(box(r, 'd')!.rect).toEqual({ x: 10, y: 2, w: 10, h: 3 });
  });

  it('distributes cell width remainder to the first cells (largest remainder)', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @grid cols=3
    @panel id=a
      A
    @panel id=b
      B
    @panel id=c
      C`);
    const r = renderASCII(nodes, { width: 21 });
    expect(box(r, 'a')!.rect).toEqual({ x: 0, y: 0, w: 8, h: 3 });
    expect(box(r, 'b')!.rect).toEqual({ x: 7, y: 0, w: 8, h: 3 });
    expect(box(r, 'c')!.rect).toEqual({ x: 14, y: 0, w: 7, h: 3 });
  });

  it('sizes each row by its tallest child and stretches the row to it', () => {
    const { nodes } = parseDSL(`@vstack height=12
  @grid cols=2 height=9
    @panel id=a height=3
      A
    @panel id=b height=6
      B
    @panel id=c
      C`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'a')!.rect).toEqual({ x: 0, y: 0, w: 11, h: 6 });
    expect(box(r, 'b')!.rect.h).toBe(6);
    expect(box(r, 'c')!.rect).toEqual({ x: 0, y: 5, w: 11, h: 3 });
  });

  it('lets the cell width win over a child width spec', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @grid cols=2
    @panel id=a width=30
      A
    @panel id=b
      B`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'a')!.rect.w).toBe(11);
    expect(r.diagnostics).toHaveLength(0);
  });

  it('warns and falls back to cols=1 when cols is missing or invalid', () => {
    const missing = renderASCII(parseDSL(`@vstack height=10
  @grid
    @panel id=a
      A
    @panel id=b
      B`).nodes, { width: 20 });
    expect(missing.diagnostics.some(d => d.message.includes('missing the cols'))).toBe(true);
    expect(box(missing, 'b')!.rect).toEqual({ x: 0, y: 2, w: 20, h: 3 });

    const invalid = renderASCII(parseDSL(`@vstack height=10
  @grid cols=0
    @panel id=a
      A
    @panel id=b
      B`).nodes, { width: 20 });
    expect(invalid.diagnostics.some(d => d.message.includes("Invalid cols value '0'"))).toBe(true);
    expect(box(invalid, 'b')!.rect).toEqual({ x: 0, y: 2, w: 20, h: 3 });
  });

  it('measures auto height from row heights (root grid)', () => {
    const { nodes } = parseDSL(`@grid cols=2 height=auto
  @panel
    A
  @panel
    B
  @panel
    C
  @panel
    D`);
    const r = renderASCII(nodes, { width: 20 });
    expect(r.ascii.split('\n')).toHaveLength(5); // 2 rows x 3 - 1 shared border
    expect(r.diagnostics).toHaveLength(0);
  });

  it('does not count @layer children as cells', () => {
    const { nodes } = parseDSL(`@vstack height=10
  @grid cols=2
    @panel id=a
      A
    @layer width=6 height=3 id=m
      M
    @panel id=b
      B
    @panel id=c
      C`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'b')!.rect).toEqual({ x: 10, y: 0, w: 10, h: 3 });
    expect(box(r, 'c')!.rect).toEqual({ x: 0, y: 2, w: 11, h: 3 });
    expect(box(r, 'm')!.rect).toEqual({ x: 7, y: 1, w: 6, h: 3 }); // centered in the 20x5 grid box
  });

  it('clips rows that exceed the grid height with a warning', () => {
    const { nodes } = parseDSL(`@vstack height=6
  @grid cols=1
    @panel id=a
      A
    @panel id=b
      B
    @panel id=c
      C
    @panel id=d
      D`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'c')!.rect).toEqual({ x: 0, y: 4, w: 20, h: 2 });
    expect(box(r, 'd')!.rect).toEqual({ x: 0, y: 5, w: 20, h: 1 }); // clipped to the last visible row
    expect(r.diagnostics.some(d => d.message.includes('truncated'))).toBe(true);
    expect(r.ascii.split('\n')).toHaveLength(6);
  });

  it('supports layout children inside cells', () => {
    const { nodes } = parseDSL(`@vstack height=12
  @grid cols=2
    @vstack id=cell
      @panel id=i1
        A
      @panel id=i2
        B
    @panel id=side
      S`);
    const r = renderASCII(nodes, { width: 20 });
    expect(box(r, 'cell')!.rect).toEqual({ x: 0, y: 0, w: 11, h: 5 });
    expect(box(r, 'i2')!.rect).toEqual({ x: 0, y: 2, w: 11, h: 3 });
    expect(box(r, 'side')!.rect).toEqual({ x: 10, y: 0, w: 10, h: 5 });
  });
});

describe('parseASCII (reverse parser)', () => {
  const trimTail = (ascii: string) => {
    const lines = ascii.split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  };
  const renderOf = (src: string, opts: { width: number; height?: number }) =>
    renderASCII(parseDSL(src).nodes, opts);
  const roundTripText = (src: string, opts: { width: number; height?: number }) => {
    const orig = renderOf(src, opts);
    const rev = parseASCII(orig.ascii);
    // Trailing canvas padding cannot be recovered from text; compare trimmed output
    expect(trimTail(renderASCII(rev.nodes, opts).ascii)).toBe(trimTail(orig.ascii));
    return { orig, rev };
  };
  const findKind = (nodes: any[], kind: string): any | null => {
    for (const n of nodes) {
      if (n.kind === kind) return n;
      const f = findKind(n.children ?? [], kind);
      if (f) return f;
    }
    return null;
  };

  it('round-trips a single bordered panel (text only)', () => {
    const { rev } = roundTripText(`@panel
  Hello`, { width: 20 });
    expect(rev.nodes).toHaveLength(1);
    expect(rev.nodes[0].kind).toBe('panel');
    expect(rev.nodes[0].content).toContain('Hello');
    expect(rev.diagnostics).toHaveLength(0);
  });

  it('round-trips a vstack of header and panel (text only)', () => {
    const { rev } = roundTripText(`@vstack
  @header
    Title
  @panel
    Body`, { width: 20, height: 10 });
    expect(rev.nodes[0].kind).toBe('vstack');
    expect(rev.nodes[0].children.map((c: any) => c.kind)).toEqual(['header', 'panel']);
  });

  it('round-trips hstack panels (text only)', () => {
    const { rev } = roundTripText(`@vstack height=10
  @hstack
    @panel width=10
      A
    @panel width=fill
      B`, { width: 20 });
    expect(findKind(rev.nodes, 'hstack')).not.toBeNull();
  });

  it('round-trips a table (text only)', () => {
    const { rev } = roundTripText(`@vstack height=12
  @header
    T
  @table
    | date | title |
    |------|-------|
    | 6/30 | Hello |`, { width: 30 });
    const table = findKind(rev.nodes, 'table');
    expect(table).not.toBeNull();
    expect(table.content).toContain('| date | title |');
    expect(table.content).toContain('| 6/30 | Hello |');
  });

  it('round-trips nested part children (text only)', () => {
    roundTripText(`@panel
  Outer
  @panel
    Inner`, { width: 20, height: 10 });
  });

  it('splits multiple roots separated by a blank line (text only)', () => {
    const { rev } = roundTripText(`@panel
  One
@panel
  Two`, { width: 20 });
    expect(rev.nodes).toHaveLength(2);
  });

  it('round-trips a borderless list root without warnings', () => {
    const { rev } = roundTripText(`@list
  - one
  - two`, { width: 20 });
    expect(rev.nodes[0].kind).toBe('list');
    expect(rev.diagnostics).toHaveLength(0);
  });

  it('degrades a centered footer to @list with a warning (nodes round-trip)', () => {
    const { rev } = roundTripText(`@vstack
  @header
    Head
  @panel height=fill
    Fill body
  @footer
    foot`, { width: 24, height: 12 });
    expect(findKind(rev.nodes, 'list')).not.toBeNull();
    expect(rev.diagnostics.some(d => d.message.includes('Borderless'))).toBe(true);
  });

  it('emits DSL text that re-parses to the same ASCII', () => {
    const opts = { width: 20, height: 10 };
    const orig = renderOf(`@vstack
  @header
    Title
  @panel
    Body`, opts);
    const rev = parseASCII(orig.ascii);
    expect(rev.dsl).toContain('@vstack');
    expect(rev.dsl).toContain('@header');
    const again = renderASCII(parseDSL(rev.dsl).nodes, opts);
    expect(trimTail(again.ascii)).toBe(trimTail(orig.ascii));
  });

  it('emits @panel with a warning for dotted (unknown-kind) frames', () => {
    const orig = renderOf(`@weird
  hi`, { width: 20 });
    const rev = parseASCII(orig.ascii);
    expect(rev.nodes[0].kind).toBe('panel');
    expect(rev.nodes[0].content).toContain('hi');
    expect(rev.diagnostics.some(d => d.message.includes('Dotted'))).toBe(true);
  });

  it('returns no nodes for empty ASCII', () => {
    const rev = parseASCII('   \n\n  ');
    expect(rev.nodes).toHaveLength(0);
    expect(rev.dsl).toBe('');
  });

  it('reconstructs @layer exactly from boxes/grid hints', () => {
    const opts = { width: 30 };
    const src = `@vstack height=12
  @panel height=fill id=base
    SECRET-LINE
    Body text
  @layer width=12 height=4 anchor=top-left offset=16,6 id=tip
    TIP`;
    const orig = renderOf(src, opts);
    const rev = parseASCII(orig.ascii, { boxes: orig.boxes, grid: orig.grid });
    expect(trimTail(renderASCII(rev.nodes, opts).ascii)).toBe(trimTail(orig.ascii));
    expect(findKind(rev.nodes, 'layer')).not.toBeNull();
    expect(rev.dsl).toContain('@layer');
    expect(rev.dsl).toContain('offset=7,2'); // re-derived from center placement
    expect(rev.dsl).toContain('id=tip');
    const base = findKind(rev.nodes, 'panel');
    expect(base.content).toContain('SECRET-LINE');
  });

  it('reconstructs @grid with cols from boxes/grid hints', () => {
    const opts = { width: 20 };
    const src = `@vstack height=12
  @grid cols=2
    @panel
      A
    @panel
      B
    @panel
      C`;
    const orig = renderOf(src, opts);
    const rev = parseASCII(orig.ascii, { boxes: orig.boxes, grid: orig.grid });
    expect(trimTail(renderASCII(rev.nodes, opts).ascii)).toBe(trimTail(orig.ascii));
    expect(rev.dsl).toContain('@grid');
    expect(rev.dsl).toContain('cols=2');
  });

  it('falls back to text parsing when boxes hint is empty', () => {
    const orig = renderOf(`@panel
  Hello`, { width: 20 });
    const rev = parseASCII(orig.ascii, { boxes: [] });
    expect(rev.nodes[0].kind).toBe('panel');
  });
});
