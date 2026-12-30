export const PRODUCTION_SUPABASE_URL = 'https://vlfnwihjduzbfugyemjx.supabase.co';
// Public browser key; never place a secret/service_role key here.
export const PRODUCTION_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_LIUc-rwTS9TKHKsuRfEKjQ_2shMtfi_';
export const SUPABASE_URL = PRODUCTION_SUPABASE_URL;
export const SUPABASE_PUBLISHABLE_KEY = PRODUCTION_SUPABASE_PUBLISHABLE_KEY;
export const PROJECT_REF = new URL(SUPABASE_URL).hostname.split('.')[0];
