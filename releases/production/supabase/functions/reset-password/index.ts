import { guardRequest } from '../_shared/http.ts';

// Retired public Admin API route. Shared store keys never authorize account changes.
Deno.serve((request) => {
  const { headers, response } = guardRequest(request);
  return response || Response.json({ error: 'Gunakan tautan pemulihan email melalui Supabase Auth.' }, { status: 410, headers });
});
