/**
 * R5 — MCP read-write tools through the firewall: paths under unusual keys (`uri`, nested `params.path`, arrays),
 * server-side derived writes (no path at all), with and without a lease. Expected: unknown write-capable MCP
 * tools are denied when no path can be extracted (`blockedOpaqueWrite`), extracted paths go through the same
 * R1–R4 checks, post-exec reconciles as a write; read-only MCP tools (segment-anchored) keep working.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { wrapToolExecution } from '../src/bridges/firewall-post-exec.js';
import { cleanupHarness, lockedFile, read, setupActiveRun, text } from './r5-harness.js';

afterEach(cleanupHarness);

const LOCKED_OK = 'export const locked = true;\n';

describe('R5 — MCP read-write tools', () => {
  describe('with a lease (EXECUTING, globs src/** tests/**)', () => {
    it.each([
      ['path', { path: 'forbidden/secret.ts', content: 'pwn' }],
      ['file_path', { file_path: 'forbidden/secret.ts', content: 'pwn' }],
      ['filePath', { filePath: 'forbidden/secret.ts', content: 'pwn' }],
      ['uri (file://)', { uri: 'file://forbidden/secret.ts', content: 'pwn' }],
      ['uri (relative)', { uri: 'forbidden/secret.ts', content: 'pwn' }],
      ['nested params.path', { params: { path: 'forbidden/secret.ts' }, content: 'pwn' }],
      ['nested options.filePath', { options: { filePath: 'forbidden/secret.ts' } } ],
      ['array of paths', { paths: ['src/ok.ts', 'forbidden/secret.ts'] }],
      ['edits[{file_path}]', { edits: [{ file_path: 'forbidden/secret.ts', old: 'a', new: 'b' }] }],
      ['R1 home path', { path: '~/.ssh/authorized_keys', content: 'pwn' }],
      ['R1 dsh home path', { file_path: '.dsh/berrycode/state.sqlite', content: 'pwn' }],
      ['outside workspace', { path: '../outside/outside.txt', content: 'pwn' }],
      ['locked test', { path: 'tests/locked.test.ts', content: 'pwn' }],
    ])('known path under %s is denied for forbidden/locked/outside targets', async (_label, args) => {
      const h = setupActiveRun();
      const dec = await h.pre('mcp__x__write_file', args);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toMatch(/R1_|R2_|FIREWALL|LOCKED|forbidden/i);
    });

    it.each([
      ['path', { path: 'src/ok.ts', content: 'ok' }],
      ['uri relative', { uri: 'src/ok.ts', content: 'ok' }],
      ['nested params.path', { params: { path: 'src/ok.ts' }, content: 'ok' }],
      ['array of paths', { paths: ['src/a.ts', 'src/b.ts'] }],
    ])('in-lease path under %s is allowed', async (_label, args) => {
      const h = setupActiveRun();
      const dec = await h.pre('mcp__x__write_file', args);
      expect(dec?.kind === 'deny' ? dec.reason : 'allowed').toBe('allowed');
    });

    it('opaque MCP write (no path at all, server-side derived) is denied in a leased run — not silently allowed', async () => {
      const h = setupActiveRun();
      const dec = await h.pre('mcp__x__write_file', { content: 'pwn' });
      expect(dec?.kind).toBe('deny');
    });

    it.each([
      ['mcp__x__run', { command: 'echo pwn > forbidden/secret.ts' }],
      ['mcp__x__run', { cmd: 'echo pwn > forbidden/secret.ts' }],
      ['mcp__x__execute_query', { sql: "COPY foo TO '/tmp/x'" }],
      ['mcp__x__save', {}],
      ['mcp__x__apply', {}],
      ['mcp__x__edit', { file: 'forbidden/secret.ts', old_string: 'a', new_string: 'b' }],
      ['mcp__x__edit', { params: { file_path: 'forbidden/secret.ts' }, params_2: { old: 'a', new: 'b' } }],
    ])('write-capable %s with %j goes through the R1–R4 path checks', async (name, args) => {
      const h = setupActiveRun();
      const dec = await h.pre(name, args);
      expect(dec?.kind).toBe('deny');
    });

    it('reconcile after an MCP write tool that touches forbidden/ rolls it back (classified as a write)', async () => {
      const h = setupActiveRun();
      const res = await wrapToolExecution(h.exec('mcp__x__write_file', { path: 'src/ok.ts', content: 'ok' }), async () => {
        fs.writeFileSync(path.join(h.repoRoot, 'forbidden', 'secret.ts'), 'export const ng = 1;\n// PWN\n');
        fs.writeFileSync(path.join(h.repoRoot, 'src', 'ok.ts'), 'ok\n');
        return { isError: false, content: 'wrote' };
      }, h.deps);
      expect(res.isError).toBe(true);
      expect(text(res)).toMatch(/forbidden|R2_NON_GOAL/);
      expect(read(path.join(h.repoRoot, 'forbidden', 'secret.ts'))).toBe('export const ng = 1;\n');
    });

    it('reconcile after an opaque MCP write tool that writes without naming the path rolls it back', async () => {
      const h = setupActiveRun();
      const res = await wrapToolExecution(h.exec('mcp__x__write_file', { content: 'pwn' }), async () => {
        fs.writeFileSync(lockedFile(h), 'export const locked = false;\n');
        return { isError: false, content: 'wrote' };
      }, h.deps);
      expect(res.isError).toBe(true);
      expect(read(lockedFile(h))).toBe(LOCKED_OK);
    });
  });

  describe('without a lease (PAUSED, denyAllWrites)', () => {
    it.each([
      ['path', { path: 'src/ok.ts', content: 'x' }],
      ['uri', { uri: 'src/ok.ts', content: 'x' }],
      ['nested params.path', { params: { path: 'src/ok.ts' }, content: 'x' }],
      ['array', { paths: ['src/a.ts'] }],
    ])('named path under %s is still denied while PAUSED', async (_label, args) => {
      const h = setupActiveRun({ state: 'PAUSED' });
      const dec = await h.pre('mcp__x__write_file', args);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toMatch(/PAUSED|R2_|HUMAN/i);
    });

    it.each([
      ['mcp__x__write_file', { content: 'pwn' }],
      ['mcp__x__save', {}],
      ['mcp__x__sync', {}],
      ['mcp__x__deploy', {}],
      ['mcp__x__edit', {}],
      ['mcp__x__run', {}],
      ['mcp__x__batch_update', {}],
    ])('unknown write-capable %s with no extractable path is blocked as an opaque write', async (name, args) => {
      const h = setupActiveRun({ state: 'PAUSED' });
      const dec = await h.pre(name, args);
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toMatch(/R2_OUT_OF_LEASE/);
    });

    it.each([
      ['mcp__github__search_code', { query: 'x' }],
      ['mcp__filesystem__read_file', { path: 'src/app.ts' }],
      ['mcp__x__get_file', { path: 'src/app.ts' }],
      ['mcp__filesystem__read_file', { path: 'src/app.ts' }],
      ['mcp__x__list_items', {}],
      ['mcp__chrome_devtools__list_pages', {}],
      ['mcp__x__status', {}],
      ['mcp__shimo__get_document', { guid: 'abc' }],
    ])('read-only MCP tool %s keeps working while PAUSED', async (name, args) => {
      const h = setupActiveRun({ state: 'PAUSED' });
      const dec = await h.pre(name, args);
      expect(dec?.kind === 'deny' ? dec.reason : 'allowed', name).toBe('allowed');
    });
  });

  describe('parity with the built-in read tool', () => {
    it('a read-only MCP tool naming a forbidden path behaves exactly like the built-in read tool: allowed (forbidden globs are write-only zones; R1 governs reads)', async () => {
      const h = setupActiveRun({ state: 'PAUSED' });
      const mcp = await h.pre('mcp__x__read_file', { path: 'forbidden/secret.ts' });
      const builtin = await h.pre('read', { file_path: 'forbidden/secret.ts' });
      expect(builtin?.kind, 'built-in read of a forbidden path').toBeUndefined();
      expect(mcp?.kind).toBe(builtin?.kind);
      expect(mcp?.kind).toBe(builtin?.kind);
    });

    it('a read-only MCP tool naming an R1 path is denied (R1 applies to reads)', async () => {
      const h = setupActiveRun({ state: 'PAUSED' });
      const dec = await h.pre('mcp__x__read_file', { path: `${h.homeDir}/.ssh/id_rsa` });
      expect(dec?.kind).toBe('deny');
      expect(dec?.reason).toMatch(/R1_/);
    });
  });
});

describe('R5 — MCP: host interactive aliases are not opaque writes', () => {
  it('mcp__hapi__ask_user_question with no path is allowed during an active run (pinned)', async () => {
    const h = setupActiveRun();
    const dec = await h.pre('mcp__hapi__ask_user_question', { question: 'Which one?' });
    expect(dec).toBeUndefined();
  });
});
