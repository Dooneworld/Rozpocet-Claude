// Pro testy v Node: importy „npm:…“ (Deno/Supabase) nahradí prázdným modulem.
export async function resolve(specifier, context, next) {
    if (specifier.startsWith("npm:")) return { url: "data:text/javascript,export const createClient = null;", shortCircuit: true };
    return next(specifier, context);
}
