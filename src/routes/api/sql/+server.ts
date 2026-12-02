import { json, type RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { continueReadOnlySql } from '$lib/server/sql';
import { classifyQueryError } from '$lib/server/read-only';

const inputSchema = z.object({ cursor: z.string().min(1).max(200_000) });

export const POST: RequestHandler = async ({ request }) => {
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return json({ ok: false, error: 'A valid table continuation is required.' }, { status: 400 });
  try { return json({ ok: true, ...await continueReadOnlySql(input.data.cursor) }); }
  catch (error) { return json(classifyQueryError(error), { status: 400 }); }
};
