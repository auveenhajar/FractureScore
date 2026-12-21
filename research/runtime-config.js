/*
 * FractureScore reviewer static app — production runtime configuration.
 *
 * CONFIGURED FOR DEPLOYMENT — NOT YET LIVE-VERIFIED. These public runtime
 * values are set by the project owner; deployment still requires the owner's
 * explicit authorization and applicable investigator/institutional approvals.
 * See DEPLOY_PILOT.md for deployment steps, gates and the manual verification
 * checklist.
 *
 * Only public, client-safe values belong in this file. supabaseAnonKey must
 * be the PUBLIC anon/publishable key (Supabase Dashboard -> Project Settings
 * -> API): either a publishable key matching ^sb_publishable_[A-Za-z0-9_-]{16,}$
 * or a legacy three-part JWT whose payload decodes to role "anon". NEVER use
 * a service-role key, secret key, database URL, password or any other server
 * secret in this file or anywhere in the static bundle. The anon/publishable
 * key is a public client identifier, not a server secret.
 *
 * Field rules (enforced by FSRuntime.parseRuntimeConfig):
 *   - supabaseUrl: exact Supabase project origin (scheme + host only; no path,
 *     trailing slash, query or hash).
 *   - apiBase: "<supabaseUrl>/functions/v1/research-api"; its origin must
 *     equal supabaseUrl.
 *   - allowedOrigin: exact HTTPS origin hosting this reviewer app (scheme +
 *     host only; no path, trailing slash, wildcard or http). It must match the
 *     browser window.location.origin and be included in the Edge Function
 *     ALLOWED_ORIGINS secret.
 *
 * Missing or malformed config fails closed with a neutral "Reviewer
 * application unavailable" screen and no API calls. Never put secrets in
 * static files.
 */
window.FS_RUNTIME_CONFIG = {
  mode: "supabase",
  supabaseUrl: "https://dwyovrzynqzkheimeygm.supabase.co",
  supabaseAnonKey: "sb_publishable_o7wug711RW5oiah4WVef0w_qQgmgKBQ",
  apiBase: "https://dwyovrzynqzkheimeygm.supabase.co/functions/v1/research-api",
  allowedOrigin: "https://auveenhajar.github.io",
};
