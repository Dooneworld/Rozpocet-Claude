-- Testy migrace 046: zamykání kapitol a podkapitol.
\set QUIET on

-- příprava (vlastník databáze): uživatel ff04 má k rozpočtu ZAMEK jen úpravy (bez práva uzamykat)
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff04', 'zamek@example.org');
insert into roles (name, position) values ('Zámek úpravy', 53);
insert into role_permissions (role_id, budget_code, access) select id, 'ZAMEK', 'edit' from roles where name = 'Zámek úpravy';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff04', id from roles where name = 'Zámek úpravy';
insert into years (year) values (2084);
insert into budgets (year, code, name) values (2084, 'ZAMEK', 'Zámek');

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2084 and code = 'ZAMEK');
    inc uuid; e uuid; e2 uuid; s uuid; s2 uuid; o uuid; a uuid; x uuid; y uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Zdroje')).id;
    perform add_item(inc, null, 'Dotace', 100000, 0, '', '{}');
    e := (add_chapter(b, 'expense', null, 'Provoz')).id;
    e2 := (add_chapter(b, 'expense', null, 'Akce')).id;
    s := (add_chapter(b, 'expense', e, 'Kancelář')).id;
    s2 := (add_chapter(b, 'expense', s, 'Papír')).id;
    o := (add_chapter(b, 'expense', e, 'Ostatní')).id;
    a := (add_item(s, null, 'Nájem', 1000, 0, '', '{}')).id;
    x := (add_item(s2, null, 'A4', 200, 0, '', '{}')).id;
    y := (add_item(o, null, 'Volná', 300, 0, '', '{}')).id;

    -- zamknout podkapitolu
    perform set_chapter_final(s, null, true);
    assert (select final_at is not null and final_by = auth.uid() from chapters where id = s), 'kapitola uzamčena';
    assert exists (select 1 from change_log where entity = 'chapter' and entity_id = s and field = 'final' and new_value = 'true'::jsonb),
        'historie uzamčení kapitoly';
    assert _chapter_lock(s2) = s and _chapter_lock(e) is null and _subtree_lock(e) = s, 'zámek se dědí dolů';

    -- položky pod zámkem (i ve vnořené podkapitole) jsou jen pro čtení, i pro administrátora
    perform expect_error(format('select update_item(%L, %s, %L, 1000, 0, %L, %L)', a, (select version from items where id = a), 'Nájem2', '', '{}'), 'RB400');
    perform expect_error(format('select update_item(%L, %s, %L, 250, 0, %L, %L)', x, (select version from items where id = x), 'A4', '', '{}'), 'RB400');
    perform expect_error(format('select delete_item(%L, %s)', x, (select version from items where id = x)), 'RB400');
    perform expect_error(format('select add_item(%L, null, %L, 0, 0, %L, %L)', s2, 'Nová', '', '{}'), 'RB400');
    perform expect_error(format('select add_chapter(%L, %L, %L, %L)', b, 'expense', s, 'Nová'), 'RB400');
    -- nic dovnitř ani ven
    perform expect_error(format('select move_item(%L, null, %L, null)', y, s), 'RB400');
    perform expect_error(format('select move_item(%L, null, %L, null)', a, o), 'RB400');
    perform expect_error(format('select move_chapter(%L, null, %L, null, null)', o, s), 'RB400');
    perform expect_error(format('select move_chapter(%L, null, %L, null, null)', s2, o), 'RB400');
    -- přejmenovat ani smazat nejde (ani nadřazenou kapitolu se zamčenou podkapitolou)
    perform expect_error(format('select update_chapter(%L, %s, %L)', s, (select version from chapters where id = s), 'X'), 'RB400');
    perform expect_error(format('select update_chapter(%L, %s, %L)', s2, (select version from chapters where id = s2), 'X'), 'RB400');
    perform expect_error(format('select delete_chapter(%L, %s)', s2, (select version from chapters where id = s2)), 'RB400');
    perform expect_error(format('select delete_chapter(%L, %s)', e, (select version from chapters where id = e)), 'RB400');
    -- pořadí uvnitř smí, zamčenou kapitolu lze přesunout jako celek
    perform move_item(a, null, s, 1);
    perform move_chapter(s, null, e2, null, null);
    assert (select parent_id from chapters where id = s) = e2 and (select final_at is not null from chapters where id = s), 'přesun zamčené';
    perform move_chapter(s, null, e, null, 0);
    -- ostatní kapitoly beze změny
    perform update_item(y, (select version from items where id = y), 'Volná2', 300, 0, '', '{}');

    -- vlastní zámek položky zůstává po odemčení kapitoly
    perform set_item_final(x, null, true);
    perform set_chapter_final(s, null, false);
    assert exists (select 1 from change_log where entity = 'chapter' and entity_id = s and field = 'final' and new_value = 'false'::jsonb),
        'historie odemčení kapitoly';
    perform update_item(a, (select version from items where id = a), 'Nájem2', 1000, 0, '', '{}');
    perform expect_error(format('select update_item(%L, %s, %L, 250, 0, %L, %L)', x, (select version from items where id = x), 'A4', '', '{}'), 'RB400');
    perform set_item_final(x, null, false);

    -- zamčená hlavní kapitola
    perform set_chapter_final(e, null, true);
    perform expect_error(format('select update_item(%L, %s, %L, 300, 0, %L, %L)', y, (select version from items where id = y), 'Y', '', '{}'), 'RB400');
    perform expect_error(format('select update_chapter(%L, %s, %L)', o, (select version from chapters where id = o), 'X'), 'RB400');
    perform set_chapter_final(e, null, false);
    perform delete_chapter(s2, (select version from chapters where id = s2));
end $$;

-- bez práva uzamykat nelze zamknout ani odemknout
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff04', false);
do $$
declare
    s uuid := (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2084 and c.name = 'Kancelář');
begin
    perform expect_error(format('select set_chapter_final(%L, null, true)', s), '42501');
    perform expect_error(format('update chapters set final_at = now() where id = %L', s), '42501');
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- kopie roku začíná odemčená
update chapters set final_at = now() where name = 'Kancelář' and budget_id in (select id from budgets where year = 2084);
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2085, 2084);
do $$
begin
    assert exists (select 1 from chapters c join budgets b on b.id = c.budget_id where b.year = 2085 and c.name = 'Kancelář' and c.final_at is null),
        'kopie roku odemčená';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);

-- smazání celého rozpočtu se zamčenou kapitolou projde (kaskáda)
delete from years where year = 2085;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
delete from budgets where year = 2084;
reset role;
select set_config('request.jwt.claim.sub', '', false);
delete from years where year = 2084;
