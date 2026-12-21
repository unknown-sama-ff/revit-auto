import { z } from 'zod';

// Keep a top-level strict object for tools/list and the facade's schema export.
// Repeat these cross-field constraints in the native parser for direct callers.
export const apiHelpSchema = z.object({
  mode: z.enum(['search', 'type']),
  query: z.string().trim().min(1).max(200).describe('Type substring (search, max 120) or exact simple/full name (type).'),
  assembly: z.enum(['all', 'RevitAPI', 'RevitAPIUI']).optional(),
  memberFilter: z.string().trim().min(1).max(120).optional().describe('Type mode only: member name substring.'),
  memberKind: z.enum(['all', 'methods', 'properties', 'constructors', 'enumValues']).optional().describe('Type mode only.'),
  limit: z.number().int().min(1).max(100).optional().describe('Search: default 20, maximum 50. Type: default 50, maximum 100.'),
  offset: z.number().int().min(0).max(2147483647).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.mode !== 'search') return;
  const issue = (key, message) => ctx.addIssue({ code: 'custom', path: [key], message });
  if (input.query.length > 120) issue('query', 'Search query must not exceed 120 characters.');
  if (input.limit > 50) issue('limit', 'Search limit must not exceed 50.');
  for (const key of ['memberFilter', 'memberKind']) {
    if (Object.hasOwn(input, key)) issue(key, 'Member options require type mode.');
  }
});
