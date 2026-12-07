#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { parseDSL, renderASCII, parseASCII, AI_GUIDE, Diagnostic } from '@asciiwire/core';

const diagnosticSchema = z.object({
  severity: z.string(),
  message: z.string(),
  line: z.number().optional(),
  nodeId: z.string().optional(),
});

function formatDiagnostics(diagnostics: Diagnostic[]): string {
  if (diagnostics.length === 0) return '';
  const lines = diagnostics.map(
    d => `- ${d.severity}${d.line !== undefined ? ` line ${d.line + 1}` : ''}: ${d.message}`,
  );
  return `\n\nDiagnostics:\n${lines.join('\n')}`;
}

const server = new McpServer(
  { name: 'asciiwire', version: '0.1.0' },
  {
    instructions:
      'ASCIIwire renders UI wireframes from a text DSL. Call get_dsl_guide before writing DSL if you are unsure of the syntax. Render with render_dsl to check your output and fix any diagnostics iteratively. Use reverse_ascii to recover DSL from existing ASCII art.',
  },
);

server.registerTool(
  'render_dsl',
  {
    description: 'Render ASCIIwire DSL to ASCII art. Returns the ASCII plus parse/render diagnostics.',
    inputSchema: {
      dsl: z.string().describe('ASCIIwire DSL source (.wire syntax)'),
      width: z.number().int().positive().optional().describe('Output width in columns (default 80)'),
      height: z.number().int().positive().optional().describe('Default height for root layouts (default 24)'),
    },
    outputSchema: {
      ascii: z.string(),
      diagnostics: z.array(diagnosticSchema),
    },
  },
  async ({ dsl, width, height }) => {
    const { nodes, diagnostics } = parseDSL(dsl);
    const rendered = renderASCII(nodes, { width: width ?? 80, height: height ?? 24 });
    const all = [...diagnostics, ...rendered.diagnostics];
    return {
      content: [{ type: 'text' as const, text: rendered.ascii + formatDiagnostics(all) }],
      structuredContent: { ascii: rendered.ascii, diagnostics: all },
    };
  },
);

server.registerTool(
  'validate_dsl',
  {
    description: 'Validate ASCIIwire DSL without rendering. Returns diagnostics only (valid = no error-severity diagnostics).',
    inputSchema: {
      dsl: z.string().describe('ASCIIwire DSL source (.wire syntax)'),
    },
    outputSchema: {
      valid: z.boolean(),
      diagnostics: z.array(diagnosticSchema),
    },
  },
  async ({ dsl }) => {
    const { nodes, diagnostics } = parseDSL(dsl);
    const rendered = renderASCII(nodes, {});
    const all = [...diagnostics, ...rendered.diagnostics];
    const valid = !all.some(d => d.severity === 'error');
    return {
      content: [{
        type: 'text' as const,
        text: valid && all.length === 0
          ? 'OK: no diagnostics'
          : JSON.stringify({ valid, diagnostics: all }, null, 2),
      }],
      structuredContent: { valid, diagnostics: all },
    };
  },
);

server.registerTool(
  'reverse_ascii',
  {
    description: 'Convert ASCII art produced by ASCIIwire back to DSL. Sizes are emitted as fixed values; diagnostics explain any lossy parts.',
    inputSchema: {
      ascii: z.string().describe('ASCII art previously rendered by ASCIIwire'),
    },
    outputSchema: {
      dsl: z.string(),
      diagnostics: z.array(diagnosticSchema),
    },
  },
  async ({ ascii }) => {
    const result = parseASCII(ascii);
    // Diagnostics are appended as DSL comments so the text stays valid DSL.
    const appendix = result.diagnostics.length > 0
      ? '\n# Diagnostics:\n' + result.diagnostics
        .map(d => `# ${d.severity}${d.line !== undefined ? ` line ${d.line + 1}` : ''}: ${d.message}`)
        .join('\n') + '\n'
      : '';
    return {
      content: [{ type: 'text' as const, text: result.dsl + appendix }],
      structuredContent: { dsl: result.dsl, diagnostics: result.diagnostics },
    };
  },
);

server.registerTool(
  'get_dsl_guide',
  {
    description: 'Get the ASCIIwire DSL guide for AI agents (syntax, kinds, sizing, @layer/@grid, and an example). Call this before writing DSL if unsure.',
    outputSchema: {
      guide: z.string(),
    },
  },
  async () => ({
    content: [{ type: 'text' as const, text: AI_GUIDE }],
    structuredContent: { guide: AI_GUIDE },
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('ASCIIwire MCP server running on stdio');
