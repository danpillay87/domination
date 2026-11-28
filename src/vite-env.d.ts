/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_KEY?: string;
  /** Edge-function URL for the live commentator. Absent/empty = commentator off. */
  readonly VITE_COMMENTARY_URL?: string;
}
