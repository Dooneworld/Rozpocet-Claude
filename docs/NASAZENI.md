# Nasazení se sdílenými daty (Supabase + Cloudflare Pages)

Tento návod převede aplikaci z režimu „data jen v prohlížeči“ na **sdílená data pro všechny uživatele**:
přihlášení, oprávnění k rozpočtům, okamžité zobrazení změn ostatních a ochrana proti přepsání
souběžných úprav. Vše běží na **bezplatných plánech**. Účty a klíče zakládáte sami, aplikace žádné
tajné údaje neobsahuje.

| Služba | K čemu | Cena |
|---|---|---|
| **Supabase** | databáze PostgreSQL, přihlášení, oprávnění (RLS), realtime | Free plán |
| **Cloudflare Pages** | hosting aplikace (statické soubory), HTTPS, ochrana | Free plán |
| **GitHub Actions** | denní šifrovaná záloha databáze, automatické testy | zdarma |

Cloudflare Workers ani R2 zatím nejsou potřeba: veškerou serverovou logiku (oprávnění, kontrola
souběžných úprav) dělá databáze. R2 (10 GB zdarma) nebo Supabase Storage (1 GB zdarma) se hodí,
až budete chtít k položkám přikládat dokumenty.

Odhadovaný čas: 30–45 minut.

---

## 1. Supabase: projekt a databáze

1. Na <https://supabase.com> zvolte **Start your project** a přihlaste se (nejjednodušší je účtem GitHub).
2. **New project**:
   - *Name*: např. `rozpocet-csmp`
   - *Database Password*: vygenerujte a **uložte si ho** (password manager). Budete ho potřebovat pro zálohy.
   - *Region*: **Central EU (Frankfurt)**, nejblíže ČR
   - *Plan*: Free
3. Počkejte asi 2 minuty, než se projekt vytvoří.
4. Vlevo **SQL Editor** → **New query** → vložte **celý** obsah souboru
   [`supabase/migrations/001_schema.sql`](../supabase/migrations/001_schema.sql) → **Run**.
   Má skončit hláškou *Success. No rows returned*.
5. Stejně spusťte postupně **všechny další soubory** ze složky
   [`supabase/migrations`](../supabase/migrations) podle čísla (`002_…`, `003_…`). Každý stačí spustit
   jednou; když přibude nový soubor (po sloučení změny do `main`), spusťte jen ten nový.

## 2. Supabase: přihlašování

1. **Authentication → Sign In / Providers** (případně *Providers → Email*):
   - **Allow new users to sign up**: **vypnout**. Účty zakládá jen administrátor.
   - Přihlášení e-mailem a heslem nechte zapnuté.
2. **Authentication → Users → Add user → Create new user**:
   - zadejte **svůj** e-mail a heslo,
   - zaškrtněte **Auto Confirm User**.
3. Udělejte ze sebe administrátora: **SQL Editor** → nový dotaz:
   ```sql
   insert into public.user_roles (user_id, role_id)
   select u.user_id, r.id from public.app_users u, public.roles r
   where u.email = 'vas@email.cz' and r.name = 'Administrátor';
   ```
   (Nikdo jiný se administrátorem nestane automaticky. Další administrátory už nastavíte v aplikaci.)

> **Proč hesla zakládá administrátor a ne e-mailové pozvánky?** Vestavěné e-maily Supabase na
> bezplatném plánu chodí **jen na adresy členů týmu projektu** a nejvýš **2 zprávy za hodinu**.
> Pozvánky a obnovu hesla e-mailem by šlo zapnout až s vlastním SMTP serverem (např. Brevo má
> bezplatný tarif). Bez toho: administrátor založí účet s dočasným heslem a uživatel si ho po
> přihlášení změní v **☰ → Nastavení → Změnit heslo**. Zapomenuté heslo nastaví administrátor
> v Supabase: *Authentication → Users → uživatel → Reset password* (nebo smazat a založit znovu).

## 3. Propojení aplikace s databází

1. V Supabase **Project Settings → API Keys** (nebo tlačítko **Connect** nahoře) zkopírujte:
   - **Project URL**, např. `https://abcdefghijkl.supabase.co`
   - **Publishable key** (`sb_publishable_…`), nebo starší **anon public** klíč
2. Na GitHubu otevřete v repozitáři soubor `js/config.js` → ikona tužky (Edit) → vyplňte:
   ```js
   window.APP_CONFIG = {
       supabaseUrl: "https://abcdefghijkl.supabase.co",
       supabaseAnonKey: "sb_publishable_..."
   };
   ```
   → **Commit changes**.

> Tyto dva údaje jsou **veřejné**: uvidí je každý prohlížeč a nic neodemykají. Data chrání přihlášení
> a pravidla v databázi (Row Level Security). **Nikdy** do aplikace ani do repozitáře nevkládejte
> **service_role / secret** klíč ani heslo k databázi.

## 4. Cloudflare Pages: zveřejnění aplikace

1. Na <https://dash.cloudflare.com> si založte účet (zdarma).
2. **Workers & Pages → Create → Pages → Connect to Git** → povolte přístup k GitHubu →
   vyberte repozitář `Rozpocet-Claude`.
3. Nastavení sestavení:
   - *Production branch*: `main`
   - *Framework preset*: **None**
   - *Build command*: **prázdné**
   - *Build output directory*: `/`
4. **Save and Deploy**. Za minutu je aplikace na adrese `https://<název>.pages.dev`.
5. Zpět v Supabase: **Authentication → URL Configuration → Site URL** nastavte na tuto adresu.

Každý commit do `main` se nasadí automaticky; pull requesty dostanou vlastní náhledovou adresu.
Vlastní doménu přidáte v Pages → *Custom domains* (DNS a ochranu pak zajišťuje Cloudflare).
Soubor [`_headers`](../_headers) nastaví bezpečnostní hlavičky (aplikace smí komunikovat jen se
Supabase).

## 5. První přihlášení a uživatelé

1. Otevřete `https://<název>.pages.dev` a přihlaste se svým účtem.
2. **☰ → Přidat rok** a **☰ → Přidat rozpočet** (např. REPRE, MLADEZ, SVAZ).
3. Další lidi založte přímo v aplikaci: **🛡 Administrace → Uživatelé → Nový uživatel** (potřebuje
   serverovou funkci z kroku [5a](#5a-zakládání-účtů-v-aplikaci-serverová-funkce)). Bez ní je lze založit
   v Supabase (*Authentication → Users → Add user*, s **Auto Confirm User**).
4. V aplikaci na záložce **🛡 Administrace** (vidí ji jen administrátor):
   - Administrace má záložky **Uživatelé** (nový uživatel, role uživatelů, dočasné heslo, zablokování),
     **Oprávnění** (práva rolí k rozpočtům a podrobná práva v kapitolách) a **Role**.
   - **Role**: výchozí jsou *Administrátor*, *Manažer*, *Člen VV* a *Repre trenér*. Role můžete
     přidávat, přejmenovávat a mazat. Plný přístup ke všemu má jen role *Administrátor*
     (nelze ji smazat ani tento přístup dát jiné roli); ostatním rolím se nastavují práva níže.
   - **Práva rolí k rozpočtům**: u každé role a každého rozpočtu zvolte
     - **nic**: rozpočet vůbec nevidí,
     - **čtení**: vidí rozpočet, nic nemění,
     - **úpravy**: mění výdajové kapitoly podle podrobných práv (bez nastavení: přidává, upravuje,
       přesouvá a maže položky a podkapitoly, mění naplánováno, poznámky a hodnoty sloupců),
     - **správce rozpočtu**: smí v rozpočtu vše (administrátor smí vždy vše).

     Příjmové kapitoly (včetně položek), čerpáno (kromě čerpání po zdrojích, viz níže), zakládání, mazání a přesun hlavních
     kapitol a pořadí sloupců částek mění **jen správce rozpočtu a administrátor**.

     **Nový rozpočet** (i kopie pod novým názvem) vidí jen ten, kdo ho založil (dostane osobní právo
     správce rozpočtu), a administrátor; ostatním rolím přidá přístup administrátor. Osobní přístupy
     jsou v tabulce pod rolemi (nastavením *nic* se odeberou). Sloupec **Všechny** nastaví roli všechny
     dnešní rozpočty najednou, rozpočty založené později se tím nepřidávají (migrace 040). Práva se vážou
     na kód rozpočtu (např. REPRE), takže platí ve všech letech a po založení nového roku se nic nenastavuje.
   - **Podrobná práva v kapitolách**: zvolte roli a rozpočet aktuálního roku a u každé hlavní kapitoly
     zaškrtněte, co role s právem *úpravy* smí: *Naplánováno*, *Hodnoty sloupců*, *Poznámka*,
     *Položky a podkapitoly* (přidat, smazat, přejmenovat, přesunout), *Spravovat sloupce* (přidat,
     smazat, upravit a přehazovat volitelné sloupce kapitoly). Ve sloupci *Skryté sloupce* vyberte,
     které sloupce role v kapitole neuvidí (platí i pro roli s právem *čtení*; hodnoty se jen nezobrazují).
     Ve sloupci *Čerpání po zdrojích* zvolte, zda role v okně výdajové položky čerpání z jednotlivých
     zdrojů (příjmových položek rozpočtu) *nevidí* (vidí jen součet ve sloupci Čerpáno), *vidí*, nebo ho
     *mění* (jen s právem *úpravy*; u práva *čtení* platí jako *vidí*). Výchozí je *nevidí*.
     Tlačítko *Výchozí* nastavení zruší. Nastavení patří rozpočtu daného roku; kopie roku ho přenese.
     Všechna zápisová práva hlídá i databáze.
   - **Uživatelé a jejich role**: zaškrtněte každému jednu nebo více rolí. Při více rolích platí
     nejvyšší právo; sloupec *Výsledný přístup* ukazuje, co uživatel skutečně uvidí.

   Roky a rozpočty zakládá a maže jen administrátor. Databáze nedovolí odebrat posledního
   administrátora (ani smazáním jeho účtu v Supabase), aby se do aplikace dalo vždy dostat.

## 5a. Zakládání účtů v aplikaci (serverová funkce)

Založit účet nebo nastavit heslo jinému uživateli smí jen „tajný“ klíč projektu, který nesmí do
prohlížeče. Proto to dělá malá **serverová funkce Supabase** (Edge Function, na Free plánu zdarma:
500 000 volání měsíčně). Potvrzovací e-maily se neposílají – účet je potvrzený hned.

1. V Supabase → **SQL Editor** spusťte migraci
   [`supabase/migrations/017_sprava_uzivatelu.sql`](../supabase/migrations/017_sprava_uzivatelu.sql) (pokud ještě neběžela).
2. Vlevo **Edge Functions → Deploy a new function → Via Editor**.
3. Smažte ukázkový kód a vložte **celý** obsah souboru
   [`supabase/functions/admin-users/index.ts`](../supabase/functions/admin-users/index.ts).
4. Jako název funkce zadejte přesně **`admin-users`** a klikněte **Deploy function** (trvá asi půl minuty).
5. V detailu funkce (**Details** / nastavení funkce) **vypněte ověřování JWT** (přepínač *Verify JWT* /
   *Enforce JWT verification*) a uložte. Funkce si přihlášení a roli administrátora ověřuje sama;
   s novými klíči (`sb_publishable_…`) by brána Supabase volání z aplikace jinak odmítla.
   Tajný klíč se nikam nekopíruje, Supabase ho funkci předává sám.
6. V aplikaci: **🛡 Administrace → Uživatelé**:
   - **Nový uživatel**: e-mail, jméno (nepovinné), dočasné heslo (aplikace ho vygeneruje, lze přepsat)
     a role. Po založení aplikace ukáže údaje k předání (tlačítka *Kopírovat* a *Odeslat údaje e-mailem*).
     Uživatel si po prvním přihlášení musí zvolit vlastní heslo.
   - **Odeslat údaje e-mailem** (u nového účtu i po *Nastavit dočasné heslo*): funkce pošle adresu aplikace,
     e-mail a dočasné heslo na e-mail uživatele (jinam poslat nejde) ve stejném vzhledu jako obnova hesla.
     Používá stejná tajemství jako upozornění (`EMAIL_API_KEY`, `EMAIL_FROM`, případně `EMAIL_PROVIDER`,
     `EMAIL_FROM_NAME`, `APP_URL` – krok 5b); tajemství Edge Functions platí pro celý projekt, nic se nepřidává.
   - **Zobrazované jméno** se doplňuje přímo v tabulce uživatelů (sloupec *Zobrazované jméno*, uloží se po opuštění pole).
   - **⋯ u uživatele**: *Nastavit dočasné heslo* (zapomenuté heslo; staré přestane platit)
     a *Zablokovat* / *Odblokovat*. Zablokovaný se nepřihlásí a hned ztratí přístup ke všem rozpočtům;
     účet, role i historie změn zůstávají. Sebe ani posledního aktivního administrátora zablokovat nelze.
   - **⋯ → Změnit e-mail** (migrace `025_smazani_a_email_uzivatele.sql`): nový e-mail platí hned i pro
     přihlášení, nic se nepotvrzuje, heslo zůstává.
   - **⋯ → Smazat uživatele** (migrace 025): účet se trvale smaže i s rolemi; historie změn zůstane
     a autor je v ní dál uveden jménem. Sebe ani posledního aktivního administrátora smazat nelze.
   - Sloupec **Stav** ukazuje *zablokován*, *dočasné heslo* (uživatel si ho ještě nezměnil) a poslední přihlášení.

Svoje heslo si každý mění v **☰ → Nastavení → Změnit heslo** (zadá současné a nové heslo).

Aktualizace funkce: otevřete ji v **Edge Functions**, vložte nový obsah souboru a **Deploy updates**
(např. po migraci 025 kvůli změně e-mailu a mazání uživatelů, nebo kvůli odesílání údajů e-mailem;
*Verify JWT* nechte vypnuté).
Kdo používá Supabase CLI: `supabase functions deploy admin-users --no-verify-jwt`.

## 5b. Upozornění e-mailem (Brevo, zdarma)

Upozornění si každý nastaví v **☰ → Nastavení → Notifikace**. Zprávy připravuje databáze (migrace 037)
a každou minutu je předá serverové funkci `notify-send`, která je odešle (migrace 038 to naplánuje
sama přes pg_cron). Odesílá služba **Brevo**: bezplatný plán, **300 e-mailů denně**, bez vlastní domény
stačí ověřit jednu odesílací adresu.

**Účet Brevo**

1. Na <https://www.brevo.com> založte bezplatný účet (*Sign up free*) a potvrďte e-mail. Brevo se může
   zeptat na údaje o organizaci – vyplňte je, jinak nepustí odesílání.
2. Vpravo nahoře jméno účtu → **Senders, Domains & Dedicated IPs → Senders → Add a sender**: jméno
   (např. *Rozpočet ČSMP*) a e-mail, ze kterého se bude posílat. Brevo na něj pošle ověřovací kód.
   Bez vlastní domény hrozí, že část e-mailů skončí ve spamu – po pořízení domény ji ověřte
   v záložce *Domains* (stačí přidat DNS záznamy, které Brevo ukáže).
3. Jméno účtu → **SMTP & API → API Keys → Generate a new API key** (název např. *rozpocet*).
   Klíč se ukáže jen jednou – zkopírujte ho. Musí začínat `xkeysib-` (SMTP klíč `xsmtpsib-` sem nepatří).
4. **Security → Authorised IPs → Deactivate blocking.** Brevo jinak odmítá odesílání z neznámých IP
   adres (hláška *Unauthorized IP addresses are blocked…*) a serverová funkce Supabase ani SMTP
   Supabase stálou IP adresu nemají.

**Serverová funkce `notify-send`**

5. Supabase → **Edge Functions → Deploy a new function → Via Editor**, vložte celý obsah souboru
   [`supabase/functions/notify-send/index.ts`](../supabase/functions/notify-send/index.ts),
   název přesně **`notify-send`**, **Deploy function**.
6. V detailu funkce **vypněte Verify JWT** (stejně jako u `admin-users`). Funkci smí spustit jen
   databáze – ověřuje si tajný klíč, který si databáze vygenerovala sama.
7. **Edge Functions → Secrets** (*Manage secrets*) přidejte:
   - `EMAIL_API_KEY` = API klíč z kroku 3
   - `EMAIL_FROM` = ověřená odesílací adresa z kroku 2
   - nepovinně `EMAIL_FROM_NAME` (výchozí *Rozpočet* + název organizace), `EMAIL_DAILY_LIMIT`
     (výchozí 280, rezerva pro e-maily s obnovou hesla) a `APP_URL` (výchozí `https://rozpocet-csmp.pages.dev`).
8. Přihlaste se do aplikace jako **administrátor** – aplikace databázi sama sdělí adresu funkce.
9. **☰ → Nastavení → Notifikace → Poslat zkušební e-mail**. Do minuty by měl přijít; když ne,
   administrátor vidí na stejné kartě **Stav odesílání**: poslední chyby s radou, co opravit, a tlačítko
   *Znovu poslat neodeslané*. Podrobnosti jsou v Supabase → Edge Functions → `notify-send` → *Logs*.

**Jak šetří denní limit:** „ihned“ posílá jednomu člověku nejvýš jeden e-mail za interval
z **Administrace → Nastavení** (výchozí 10 minut; změny mezitím přijdou v jednom e-mailu), souhrn je
jeden e-mail denně. Když se limit přesto vyčerpá, zbylé e-maily počkají ve frontě do dalšího dne
(UTC). Zprávy, které se nepodaří odeslat do 3 dnů, se zahodí.

**Jiná služba:** stačí změnit `EMAIL_PROVIDER` (umí `brevo` a `resend`) a klíč. Další službu lze
doplnit do funkce `sendEmail()` v `notify-send/index.ts`.

**Push oznámení** (migrace 039) nepotřebují žádný účet ani klíč: funkce `notify-send` si klíče
pro podepisování (VAPID) vytvoří sama při prvním běhu a uloží je do databáze. Po sloučení migrace 039
jen **znovu nasaďte funkci** (Edge Functions → `notify-send` → vložit nový obsah souboru → *Deploy updates*).
Totéž po migraci 045: odkazy z e-mailů a push oznámení přímo na změněnou položku fungují až s novou verzí funkce.
Každý uživatel si pak push zapne na svém zařízení v **☰ → Nastavení → Notifikace → Zapnout na tomto
zařízení** (prohlížeč se zeptá na povolení). Na **iPhonu a iPadu** fungují jen v aplikaci přidané na
plochu (Safari → Sdílet → Přidat na plochu, iOS 16.4 a novější).

## 5c. Obnova zapomenutého hesla e-mailem

Bezplatný plán Supabase posílá přihlašovací e-maily jen členům týmu projektu, proto se použije SMTP
od Brevo (počítá se do stejného denního limitu 300 e-mailů).

1. Brevo → jméno účtu → **SMTP & API → SMTP**: opište *SMTP server* (`smtp-relay.brevo.com`),
   *Port* (`587`) a *Login*; tlačítkem **Generate a new SMTP key** vytvořte heslo pro SMTP.
2. Supabase → **Authentication → Emails → SMTP Settings → Enable custom SMTP**:
   *Sender email* = ověřená adresa z 5b, *Sender name* = *Rozpočet ČSMP*, *Host* `smtp-relay.brevo.com`,
   *Port* `587`, *Username* = Login z Brevo, *Password* = SMTP klíč. **Save**.
3. **Authentication → URL Configuration**: *Site URL* = `https://rozpocet-csmp.pages.dev`,
   do *Redirect URLs* přidejte `https://rozpocet-csmp.pages.dev/**`.
4. **Authentication → Emails → Templates → Reset Password**: *Subject* `Obnova hesla – Rozpočet ČSMP`,
   *Message body* např.:

   ```html
   <p>Dobrý den,</p>
   <p>někdo (nejspíš vy) požádal o nové heslo do aplikace Rozpočet ČSMP.</p>
   <p><a href="{{ .ConfirmationURL }}">Nastavit nové heslo</a></p>
   <p>Pokud jste o obnovu nežádali, e-mail ignorujte – heslo zůstává beze změny.</p>
   ```
5. V aplikaci **Administrace → Nastavení → Obnova zapomenutého hesla e-mailem** zaškrtněte a uložte.
   Na přihlašovací stránce se pod tlačítkem **Přihlásit se** objeví **Zapomenuté heslo?**: uživatel napíše e-mail, přijde mu odkaz,
   po kliknutí se aplikace otevře a vyzve ho k zadání nového hesla.

## 6. Zálohy zdarma (GitHub Actions)

Bezplatný plán Supabase **nemá automatické zálohy**. Repozitář proto obsahuje workflow
[`zaloha-databaze.yml`](../.github/workflows/zaloha-databaze.yml), které každý den v 02:17 UTC
stáhne celou databázi, **zašifruje ji** a uloží jako artefakt běhu na 90 dní.

1. V Supabase klikněte **Connect** → záložka *Connection string* → **Session pooler** (funguje přes
   IPv4, kterou GitHub používá) → zkopírujte URI a místo `[YOUR-PASSWORD]` doplňte heslo k databázi
   z kroku 1.
2. Na GitHubu: **Settings → Secrets and variables → Actions → New repository secret**:
   - `SUPABASE_DB_URL` = URI z předchozího bodu
   - `BACKUP_PASSPHRASE` = dlouhé náhodné heslo pro šifrování záloh (**uložte si ho**, bez něj
     zálohu neotevřete)
3. **Actions → Záloha databáze → Run workflow** a ověřte, že běh skončí zeleně a v *Artifacts*
   je soubor `rozpocet-zaloha-RRRR-MM-DD`.

Šifruje se proto, že artefakty veřejného repozitáře si může stáhnout kdokoli přihlášený na GitHubu.
Každý uživatel si navíc může kdykoli stáhnout JSON přes **☰ → Exportovat zálohu**.

**Obnova** (doporučujeme si ji jednou vyzkoušet na druhém, zkušebním projektu):

```bash
gpg -d rozpocet-zaloha-2026-12-01.tar.gz.gpg | tar xzf -
# do NOVÉHO prázdného projektu Supabase (URI z Connect → Session pooler):
psql "$NOVA_DB_URL" -c "set session_replication_role = replica" -f uzivatele.sql   # účty (vč. hesel)
psql "$NOVA_DB_URL" -f schema-a-data.sql                                             # tabulky, funkce, data
```

Pak v novém projektu spusťte z `001_schema.sql` ještě jednou jen část *uživatelé* (trigger
`on_auth_user_created`) a řádek `alter publication supabase_realtime …`, protože tyto dvě věci
nejsou součástí schématu `public`.

## 6a. Automatické spouštění migrací (GitHub Actions)

Nové SQL migrace se už nemusí spouštět ručně v SQL Editoru. Po sloučení změny v
`supabase/migrations/` do `main` je workflow
[`migrace-databaze.yml`](../.github/workflows/migrace-databaze.yml) samo spustí na Supabase:

1. uloží zašifrovanou zálohu databáze (artefakt `rozpocet-pred-migraci-…`, 90 dní),
2. spustí jen migrace, které v databázi ještě neproběhly (skript [`supabase/migrate.sh`](../supabase/migrate.sh)).

- Provedené migrace se evidují v tabulce `migrace.provedene` (samostatné schéma, aplikace ho nevidí).
  Při prvním běhu na stávající databázi se migrace 001–029 zapíšou jako provedené ručně; od 030 dál
  běží automaticky (030 je bezpečné spustit i podruhé).
- Každá migrace běží v jedné transakci. Když selže, nic z ní se neuloží, další se nespustí, běh
  zčervená a GitHub pošle e-mail. Chybu je pak potřeba opravit **novou** migrací (nebo opravou
  té neproběhlé) a sloučit znovu; ručně lze běh zopakovat přes **Actions → Migrace databáze → Run workflow**.
- Používá stejné tajné hodnoty jako záloha (`SUPABASE_DB_URL`, `BACKUP_PASSPHRASE`).
- **Edge Functions** (`supabase/functions/`) se automaticky nenasazují, dál podle kroků 5a a 5b.
- **Testovací prostředí:** větev `test` spouští migrace na testovací databázi (`SUPABASE_DB_URL_TEST`),
  jen `main` na ostré. Postup viz [TESTOVACI-PROSTREDI.md](TESTOVACI-PROSTREDI.md).
- Cloudflare nasazuje aplikaci souběžně, takže nová verze stránky může pár desítek sekund běžet
  proti databázi ještě bez nové migrace.

## 7. Limity bezplatných plánů

**Supabase Free** (stav 11/2026, <https://supabase.com/pricing>):

| Co | Limit | Pro tuto aplikaci |
|---|---|---|
| Databáze | 500 MB | rozpočty zaberou jednotky MB |
| Úložiště souborů | 1 GB (soubor max. 50 MB) | zatím nevyužito |
| Aktivní uživatelé | 50 000 měsíčně | 10–15 uživatelů |
| Přenos dat | 5 GB měsíčně | dostačuje |
| Projekty | 2 aktivní | potřebujete 1 |
| **Uspání** | po **7 dnech nečinnosti** | viz níže |
| **Zálohy** | **nejsou** | řeší GitHub Actions (krok 6) |
| E-maily | jen členům týmu, 2 za hodinu | proto hesla zakládá admin |

**Uspání projektu:** když se týden nikdo nepřihlásí, Supabase projekt uspí (předem pošle varovný
e-mail). Data zůstanou zachovaná; obnovíte ho v Supabase dashboardu tlačítkem **Resume project**
(do 1 roku od uspání). Denní záloha z kroku 6 přistupuje do databáze, takže uspání nejspíš
zabrání. Podle Supabase stačí „několik dotazů denně“, garantované to ale není.

**Hlídání limitů v aplikaci (migrace 056):** workflow
[`hlidani-limitu.yml`](../.github/workflows/hlidani-limitu.yml) každou hodinu změří ostrou i testovací
databázi (velikost vůči 500 MB, historie změn, fronta zpráv, e-maily odeslané dnes) a stav obou projektů
Supabase. Přehled vidí administrátor v **Administraci → Nastavení → Limity bezplatných plánů**, při 80 %
(nebo uspané testovací databázi) mu přijde upozornění a může tam pročistit staré zprávy fronty.
Hodinový dotaz zároveň obě databáze udržuje vzhůru. Využívá už nastavené tajné hodnoty `SUPABASE_DB_URL`,
`SUPABASE_DB_URL_TEST` a `SUPABASE_ACCESS_TOKEN`. Nepovinně `BREVO_API_KEY` (API klíč Brevo s právem číst
statistiky): pak se e-maily dnes berou přímo z Brevo (celý účet včetně obnovy hesla), jinak jako součet
odeslaných zpráv z obou aplikací.

**Cloudflare Pages Free:** neomezený provoz statických stránek, 500 nasazení měsíčně.

## 8. Jak funguje ochrana souběžných úprav

- Každá kapitola a položka má **číslo verze**. Uložení i smazání posílá verzi, kterou uživatel
  viděl při otevření formuláře.
- Když mezitím stejný záznam změnil někdo jiný:
  - **změnil jiná pole** (např. jeden poznámku, druhý částku): změny se **sloučí automaticky**,
  - **změnil stejné pole**: aplikace ukáže obě hodnoty a uživatel zvolí *Ponechat aktuální*,
    nebo *Přepsat mými hodnotami*,
  - **záznam smazal**: uživatel dostane upozornění a nic se nepřepíše.
- Přesuny a přidávání v rámci jednoho rozpočtu databáze provádí postupně (zámek na rozpočet), takže
  se pořadí nerozbije ani při současné práci více lidí.
- Změny ostatních se zobrazí automaticky (Supabase Realtime). Při otevřeném formuláři se ukáže
  upozornění, že záznam mezitím někdo změnil.

## 9. Bez databáze

Když `js/config.js` necháte prázdný, aplikace běží jako dřív s daty jen v prohlížeči. Hodí se to na
vyzkoušení nebo jako náhradní řešení.
