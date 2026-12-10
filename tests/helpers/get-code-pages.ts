/**
 * @fileoverview Decode through the MCP tool contract and inspect both surfaces.
 * @module tests/helpers/get-code-pages
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect } from 'vitest';
import type { z } from 'zod';

import { getCodeTool } from '@/mcp-server/tools/definitions/get-code.tool.js';

export type GetCodeArgs = z.input<typeof getCodeTool.input>;
type GetCodeResult = z.output<typeof getCodeTool.output>;

/** Run a successful decode and return the raw and parsed result and text. */
export async function getCodePage(args: GetCodeArgs) {
  const result = await runToolContract(getCodeTool, args);
  expect(result.isError, JSON.stringify(result.structuredContent).slice(0, 400)).toBeFalsy();
  const structured = getCodeTool.output.loose().parse(result.structuredContent);
  const text = result.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  return { found: structured.found, notFound: structured.notFound, structured, text };
}

/** Decode one input at a time. Use a resolving anchor to materialize each miss. */
export async function getCodeIndividually(args: GetCodeArgs, anchor: string) {
  const found: GetCodeResult['found'] = [];
  const notFound: GetCodeResult['notFound'] = [];
  for (const code of args.codes) {
    const alone = await runToolContract(getCodeTool, { ...args, codes: [code] });
    if (alone.isError) {
      const behind = await getCodePage({ ...args, codes: [anchor, code] });
      expect(behind.notFound).toHaveLength(1);
      notFound.push(...behind.notFound);
    } else {
      found.push(...getCodeTool.output.parse(alone.structuredContent).found);
    }
  }
  return { found, notFound };
}
