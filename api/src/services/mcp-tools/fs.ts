import type { RegistrationInput } from './shared.js';
import type { ToolDeps } from '../mcp-tools.js';

/** Operator filesystem helpers: `fs_*`. */
export function fsTools(deps: Pick<ToolDeps, 'fs'>): RegistrationInput[] {
  const inputs: RegistrationInput[] = [];
  // Operator-capability tools — only registered when their dependency is
  // present. fs_* requires MCP_FS_ROOT to be set (caller wires in McpFsTools).
  if (deps.fs) {
    const fs = deps.fs;
    inputs.push({
      definition: {
        name: 'fs_read_file',
        description: 'Read a file under the configured filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            max_bytes: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (args) => fs.readFile(args),
    });
    inputs.push({
      definition: {
        name: 'fs_write_file',
        description: 'Write a file under the configured filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
            mode: { type: 'integer' },
          },
          required: ['path', 'content'],
        },
      },
      handler: async (args) => fs.writeFile(args),
    });
    inputs.push({
      definition: {
        name: 'fs_list_dir',
        description: 'List directory entries under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            recursive: { type: 'boolean' },
            max_entries: { type: 'integer' },
          },
          required: ['path'],
        },
      },
      handler: async (args) => fs.listDir(args),
    });
    inputs.push({
      definition: {
        name: 'fs_file_exists',
        description: 'Check whether a path exists under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      handler: async (args) => fs.fileExists(args),
    });
    inputs.push({
      definition: {
        name: 'fs_stat',
        description: 'Stat a path under the filesystem root (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      handler: async (args) => fs.stat(args),
    });
    inputs.push({
      definition: {
        name: 'fs_search_in_files',
        description: 'Search file contents under the filesystem root by regex (operator only).',
        capability: 'operator',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            pattern: { type: 'string' },
            glob: { type: 'string' },
            max_hits: { type: 'integer' },
          },
          required: ['path', 'pattern'],
        },
      },
      handler: async (args) => fs.searchInFiles(args),
    });
  }
  return inputs;
}
