#!/usr/bin/env node
import { Command } from 'commander';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { parseDSL, renderASCII, parseASCII } from '@asciiwire/core';
import { AI_GUIDE } from './ai-guide.js';

const program = new Command();

program
  .name('asciiwire')
  .description('ASCII UI Wireframe Toolchain')
  .version('0.1.0');

program
  .command('llm')
  .description('Output guide for AI agents to generate DSL')
  .action(() => {
    console.log(AI_GUIDE);
  });

program
  .command('open')
  .description('Open a .wire file in VS Code (the ASCIIwire preview opens automatically if the extension is installed)')
  .argument('<file>', 'DSL file to open')
  .option('-e, --editor <command>', 'Editor command to launch', 'code')
  .action((file, options) => {
    const fullPath = path.resolve(file);
    if (!fs.existsSync(fullPath)) {
      console.error(`Error: File not found: ${file}`);
      process.exit(1);
    }
    const editor: string = options.editor;
    // shell:true on Windows so that .cmd shims (code.cmd) resolve via PATHEXT
    const child = spawn(editor, [fullPath], { stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('error', (err) => {
      console.error(`Error: Could not launch '${editor}': ${err.message}`);
      console.error(`Install VS Code and make sure '${editor}' is on your PATH, or pass --editor <command>.`);
      process.exit(1);
    });
    child.on('exit', (code) => {
      process.exit(code ?? 1);
    });
  });

program
  .command('reverse')
  .description('Convert ASCII art (from this tool) back to ASCIIwire DSL')
  .argument('<file>', 'ASCII art file to convert')
  .action((file) => {
    try {
      const fullPath = path.resolve(file);
      if (!fs.existsSync(fullPath)) {
        console.error(`Error: File not found: ${file}`);
        process.exit(1);
      }
      const content = fs.readFileSync(fullPath, 'utf-8');
      const result = parseASCII(content);
      if (result.dsl) process.stdout.write(result.dsl);
      for (const d of result.diagnostics) {
        const loc = d.line !== undefined ? `line ${d.line + 1}: ` : '';
        console.error(`${d.severity}: ${loc}${d.message}`);
      }
    } catch (error) {
      console.error('Error reversing ASCII:', error);
      process.exit(1);
    }
  });

program
  .argument('[file]', 'DSL file to render')
  .option('-w, --width <number>', 'Output width', '80')
  .option('--height <number>', 'Default height for root layouts', '24')
  .action((file, options) => {
    if (!file) {
      program.help();
      return;
    }
    try {
      const fullPath = path.resolve(file);
      if (!fs.existsSync(fullPath)) {
        console.error(`Error: File not found: ${file}`);
        process.exit(1);
      }

      const content = fs.readFileSync(fullPath, 'utf-8');
      const { nodes, diagnostics } = parseDSL(content);
      const result = renderASCII(nodes, {
        width: parseInt(options.width, 10),
        height: parseInt(options.height, 10),
      });

      console.log(result.ascii);

      const allDiags = [...diagnostics, ...result.diagnostics];
      for (const d of allDiags) {
        const loc = d.line !== undefined ? `line ${d.line + 1}: ` : '';
        console.error(`${d.severity}: ${loc}${d.message}`);
      }
    } catch (error) {
      console.error('Error rendering DSL:', error);
      process.exit(1);
    }
  });

program.parse();
