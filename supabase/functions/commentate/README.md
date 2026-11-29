# commentate - DOMINATION live commentator

For Dan to run later. Nothing here has been deployed.

1. Apply the migration `supabase/migrations/20261128120000_commentary_caps.sql` to the project (SQL editor or `supabase db push`).
2. Set secrets: `supabase secrets set ANTHROPIC_API_KEY=... COMMENTARY_ENABLED=true`
   (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided to functions automatically).
3. Deploy without the JWT check (the browser calls it directly): `supabase functions deploy commentate --no-verify-jwt`
4. Build the game with `VITE_COMMENTARY_URL=https://<project-ref>.supabase.co/functions/v1/commentate`.

Kill switch: set `COMMENTARY_ENABLED=false` (function returns 204, game uses scripted lines).
Caps: 20 per match, 60 per IP per hour, 500 per day, 5000 per month. Token usage is logged in `commentary_usage`.
