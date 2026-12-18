# Testovací prostředí

Změny se nejdřív vyzkoušejí v **testovacím prostředí**, které je stejné jako ostré (stejný kód, stejná
struktura databáze, stejné funkce a nastavení), jen má **vlastní data**. Do ostré aplikace se dostanou,
až když je schválíte.

| | Ostrá aplikace | Testovací prostředí |
|---|---|---|
| Adresa | <https://rozpocet-csmp.pages.dev> | <https://test.rozpocet-csmp.pages.dev> |
| Větev na GitHubu | `main` | `test` |
| Databáze Supabase | ostrý projekt | druhý projekt (např. `rozpocet-csmp-test`) |
| Tajná hodnota pro migrace | `SUPABASE_DB_URL` | `SUPABASE_DB_URL_TEST` |
| Poznáte ji | — | oranžový štítek **TEST** nahoře a „TEST ·“ v názvu karty |

## Jak to funguje

1. Každá změna (pull request) se slučuje **nejdřív do větve `test`**. Klidně jich může být víc najednou.
2. Cloudflare během minuty nasadí větev `test` na <https://test.rozpocet-csmp.pages.dev>; nové SQL
   migrace se samy spustí na **testovací** databázi (workflow *Migrace databáze*).
3. V testu změny vyzkoušíte. Když je potřeba něco doladit, opraví se další změnou do `test`.
4. Až řeknete „pustit do produkce“, vytvoří se pull request **`test` → `main`** a sloučí se
   (sloučením, ne „squash“, aby větve zůstaly stejné). Cloudflare nasadí ostrou aplikaci a migrace se
   spustí na **ostré** databázi (předtím se jako vždy uloží záloha).

Která databáze se použije, určuje adresa stránky (`js/config.js`): jen adresa ostré aplikace
(`rozpocet-csmp.pages.dev`) mluví s ostrou databází. Test, náhledy pull requestů i spuštění na vlastním
počítači používají testovací databázi, takže se ostrá data nikdy omylem nezmění.

Výjimka: opravdu naléhavou opravu lze výjimečně sloučit rovnou do `main`; potom je potřeba `main`
sloučit zpět do `test`, aby se větve nerozešly.

## Jednorázové nastavení

Na bezplatném plánu Supabase nelze projekt naklonovat tlačítkem, ale skoro nic se nenastavuje ručně:
tabulky, funkce, práva a naplánované úlohy vytvoří migrace z repozitáře samy. Ručně se dělá jen to,
co v repozitáři být nemůže (hesla, klíče, nastavení přihlašování).

### 1. Nový projekt Supabase (asi 3 minuty)

1. <https://supabase.com/dashboard> → **New project** (ve stejné organizaci jako ostrý; Free plán
   dovolí 2 projekty zdarma).
2. *Name* `rozpocet-csmp-test`, *Database Password* vygenerujte a **uložte si ho**, *Region* stejný
   jako u ostrého projektu, *Plan* Free → **Create new project**.
3. Po vytvoření: **Project Settings → API Keys** → zkopírujte **Project URL** a **Publishable key**
   (`sb_publishable_…`). Oba údaje jsou veřejné, můžete je poslat do chatu; doplní se do `js/config.js`
   (část `TEST`).
4. Tlačítko **Connect** nahoře → **Session pooler** → zkopírujte URI a místo `[YOUR-PASSWORD]` doplňte
   heslo z bodu 2. **Tohle do chatu neposílejte** – patří jen do GitHubu (další krok).

### 2. GitHub: tajná hodnota pro testovací databázi

Repozitář → **Settings → Secrets and variables → Actions → New repository secret**:
*Name* `SUPABASE_DB_URL_TEST`, *Secret* = URI z kroku 1.4 → **Add secret**.

Šifrovací heslo záloh `BACKUP_PASSPHRASE` se použije stejné jako pro ostrou databázi.

### 3. Vytvoření databáze (migrace)

**Actions → Migrace databáze → Run workflow →** *Use workflow from* **Branch: test** → **Run workflow**.
Za 1–2 minuty spustí na prázdné testové databázi všechny migrace od `001` a běh zezelená.
(Každá další migrace sloučená do `test` už se spustí sama.)

### 4. Cloudflare Pages

Cloudflare → **Workers & Pages → rozpocet-csmp → Settings → Build → Branch control**: *Preview branch*
nechte **All non-Production branches** (výchozí), nebo v *Custom branches* zahrňte `test`.
Větev `test` pak běží na <https://test.rozpocet-csmp.pages.dev>. Nic dalšího se nenastavuje.

### 5. Přihlašování v testovací Supabase

V **testovacím** projektu:

1. **Authentication → Sign In / Providers**: **Allow new users to sign up** vypnout.
2. **Authentication → Users → Add user → Create new user**: váš e-mail, heslo (může být jiné než
   v ostré), zaškrtnout **Auto Confirm User**.
3. **SQL Editor** → udělejte ze sebe administrátora:
   ```sql
   insert into public.user_roles (user_id, role_id)
   select u.user_id, r.id from public.app_users u, public.roles r
   where u.email = 'vas@email.cz' and r.name = 'Administrátor';
   ```
4. **Authentication → URL Configuration**: *Site URL* `https://test.rozpocet-csmp.pages.dev`,
   *Redirect URLs* přidat `https://test.rozpocet-csmp.pages.dev/**`.
5. **Authentication → Emails → SMTP Settings → Enable custom SMTP**: stejné údaje jako v ostrém
   projektu (Brevo: host `smtp-relay.brevo.com`, port `587`, login a SMTP klíč), jen *Sender name*
   např. `Rozpočet ČSMP – TEST`.
6. **Authentication → Emails → Templates → Reset Password**: zkopírujte předmět a obsah šablony
   z ostrého projektu.

### 6. Serverové funkce (Edge Functions)

V **testovacím** projektu stejně jako v ostrém ([NASAZENI.md](NASAZENI.md) kroky 5a a 5b):

1. **Edge Functions → Deploy a new function → Via Editor** → název `admin-users`, obsah souboru
   [`supabase/functions/admin-users/index.ts`](../supabase/functions/admin-users/index.ts) →
   *Deploy*, potom **vypnout Verify JWT**.
2. Totéž pro `notify-send` ([`supabase/functions/notify-send/index.ts`](../supabase/functions/notify-send/index.ts)),
   **Verify JWT vypnout**.
3. **Edge Functions → Secrets**: `EMAIL_API_KEY` a `EMAIL_FROM` stejné jako v ostrém projektu, navíc
   `APP_URL` = `https://test.rozpocet-csmp.pages.dev` (odkazy v e-mailech povedou do testu),
   `EMAIL_FROM_NAME` = `Rozpočet ČSMP – TEST` a `EMAIL_DAILY_LIMIT` = `50` (test sdílí s ostrou
   aplikací denní limit 300 e-mailů v Brevo).
4. Přihlaste se do <https://test.rozpocet-csmp.pages.dev> jako administrátor (aplikace databázi sama
   sdělí adresu funkce) a v **☰ → Nastavení → Notifikace** pošlete zkušební e-mail.

Když se funkce v repozitáři změní, je potřeba ji znovu nasadit **nejdřív v testu**, a po vydání do
produkce i v ostrém projektu.

### 7. Data v testu

Aktuální data z ostré aplikace nahraje do testu workflow **Actions → Kopie dat do testu → Run workflow**
(nebo stačí napsat Claudovi „obnov data v testu“). Spouští se jen na požádání. Kopíruje se **jen jedním
směrem, ostrá → test**: z ostré databáze se jen čte.

- V testu se nahradí data: roky, rozpočty, kapitoly, položky, role a jejich práva, historie a nastavení
  aplikace. Co jste v testu zkoušeli, se přepíše.
- **Účty se nekopírují.** Uživatelé testu zůstanou se svými hesly. Role si ponechají podle názvu role
  (administrátor testu zůstane administrátorem). Osobní přístupy k rozpočtům se v testu vymažou.
- Kopie se odmítne, když test nemá všechny migrace, které má ostrá (test smí být napřed, pozadu ne).
- Vše proběhne najednou: když se něco pokazí, test zůstane, jak byl.

### 8. Upozornění v testu

Test posílá **jen zkušební upozornění**: tlačítka *Poslat zkušební e-mail* a *push* v **☰ → Nastavení →
Notifikace**. Upozornění na změny, čerpání ani nové roky se v testu nepřipravují (migrace 050,
`notify_config.only_test`; nastaví ho workflow migrací na větvi `test` i kopie dat).

### 9. Kontrola oprávnění na testovací databázi

Workflow *Kontrola oprávnění* (`.github/workflows/kontrola-prav.yml`) spustí po každém sloučení do `test`
a u každého PR do `main` sadu `supabase/tests/kontrola-prav.sql` přímo na testovací databázi: čtenář
nesmí zapisovat, uzavřený rok a zamčená kapitola/položka nejdou změnit (ani administrátorem), uživatel
bez přístupu ani zablokovaný účet nevidí cizí rozpočet, nikdo si nepřidělí práva a podrobná práva po
kapitolách platí. Výsledek je vidět u PR vydání jako kontrola a v souhrnu běhu.

- Sada si založí vlastní zkušební uživatele, role, roky 2991–2993 a rozpočty `KP_*` a celá běží
  v jedné transakci zakončené `ROLLBACK` – v databázi nic nezůstane. Ostrou databázi nepoužije nikdy.
- Před kontrolou počká (max. 15 min), až na test DB doběhnou všechny migrace z repozitáře.
- Stejná sada běží i v čistém PostgreSQL u každého PR (workflow *Testy*, `supabase/tests/run.sh`).
- Nové pravidlo oprávnění = přidat kontrolu do `kontrola-prav.sql`.

## Udržování

- Testovací databáze se nezálohuje. Workflow *Záloha databáze* se jí ale každý den „ozve“, aby ji
  Supabase po 7 dnech bez provozu neuspal.
- Proběhlé migrace vidíte v obou databázích v tabulce `migrace.provedene`.
