-- 048: nový typ vlastního sloupce 'range-noyear' = termín od–do, který se v tabulce a exportu
-- zobrazuje bez roku (např. „3. 5. – 10. 5.“). Hodnota položky je stejná jako u 'range':
-- 'RRRR-MM-DD/RRRR-MM-DD' (celé datum zůstává uložené a je vidět v okně položky).

alter table public.chapter_columns drop constraint if exists chapter_columns_type_check;
alter table public.chapter_columns add constraint chapter_columns_type_check
    check (type ~ '^(text|number|date|range|range-noyear|currency:[A-Z]{3})$');
