-- 031: nové typy vlastních sloupců hlavních kapitol.
--   'currency:KÓD' = částka v měně sloupce (ISO 4217, např. 'currency:EUR'), v kapitolách se sčítá;
--   'date'         = datum, hodnota položky 'RRRR-MM-DD';
--   'range'        = termín od–do, hodnota položky 'RRRR-MM-DD/RRRR-MM-DD'.
-- Měna je součástí typu, takže ji bez dalších změn převezmou všechny kopie sloupců
-- (duplikace rozpočtu, nový rok, přesun kapitoly) i historie změn (změna typu = změna měny).
-- Hodnoty se dál ukládají jako text v items.extra; ověřuje a převádí je aplikace.

do $$
declare
    v_name text;
begin
    for v_name in
        select con.conname from pg_constraint con
        where con.conrelid = 'public.chapter_columns'::regclass and con.contype = 'c'
          and pg_get_constraintdef(con.oid) ilike '%type%'
    loop
        execute format('alter table public.chapter_columns drop constraint %I', v_name);
    end loop;
end $$;

alter table public.chapter_columns add constraint chapter_columns_type_check
    check (type ~ '^(text|number|date|range|currency:[A-Z]{3})$');
