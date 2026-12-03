/*
 * Nastavení připojení k databázi Supabase.
 *
 * Prázdné hodnoty = aplikace běží v režimu „data jen v tomto prohlížeči“ (vhodné na vyzkoušení).
 * Pro sdílená data vyplňte údaje z Supabase → Project Settings → API (viz docs/NASAZENI.md):
 *   supabaseUrl      – „Project URL“, např. https://abcdefghijkl.supabase.co
 *   supabaseAnonKey  – veřejný klíč „anon“ / „publishable“
 *
 * Oba údaje jsou veřejné (vidí je každý prohlížeč); data chrání přihlášení a oprávnění v databázi.
 * NIKDY sem nevkládejte klíč „service_role“ / „secret“ ani heslo k databázi.
 */
window.APP_CONFIG = {
    supabaseUrl: "https://oudniizkiccgtrsdiieo.supabase.co",
    supabaseAnonKey: "sb_publishable_eVhh9gFs4hXE6xYx3QWNvA_tT5dFr8S"
};
