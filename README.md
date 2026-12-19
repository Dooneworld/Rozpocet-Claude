# Rozpočet ČSMP – webová aplikace

Webová aplikace pro správu rozpočtů po letech. Vychází ze zadání a datového modelu projektu
[Budget-CSMP](https://github.com/Dooneworld/Budget-CSMP) (Google Apps Script), ale **nepotřebuje Google Sheets
ani placené služby**.

Aplikace má dva režimy:

| Režim | Kdy | Data |
|---|---|---|
| **Sdílená data** | vyplněný `js/config.js` | databáze **Supabase** (PostgreSQL, Free plán): přihlášení, oprávnění k rozpočtům, změny ostatních se zobrazují hned, ochrana proti přepsání souběžných úprav |
| **Jen v prohlížeči** | prázdný `js/config.js` | localStorage + export/import JSON, na vyzkoušení |

Hosting: **Cloudflare Pages** (Free), zálohy a testy: **GitHub Actions**. Kompletní postup založení účtů a nasazení
krok za krokem je v **[docs/NASAZENI.md](docs/NASAZENI.md)**.

- Čisté HTML, CSS a JavaScript, **žádné sestavování** (žádné `npm install`); jediná knihovna `supabase-js` je přiložená v `js/vendor/`.
- Funguje na počítači, tabletu i telefonu (na výšku jako karty: číslo a název, volitelné sloupce, dole částky; na šířku jako tabulka s vodorovným posouváním); lze ji „nainstalovat“ na plochu.

## Co umí

| Oblast | Funkce |
|---|---|
| Roky a rozpočty | více roků, v každém libovolné rozpočty (výchozí REPRE, MLADEZ, SVAZ); nový rok jako kopie vybraného roku: volba rozpočtů, zda kopírovat strukturu (kapitoly, podkapitoly, položky, sloupce) a zda naplánované/přidělené částky (čerpání se nekopíruje), včetně přístupů a podrobných práv rolí (migrace 021); administrátor a role s právem *Správa roků* (Administrace → Oprávnění, sekce Podrobná práva v kapitolách) rok ve výběru roku přejmenuje ikonou tužky (změní letopočet), uzavře ikonou zámku nebo smaže ikonou koše i se všemi rozpočty (potvrzení napsáním roku) |
| Přehled roku | záložka **Přehled roku** (první vlevo) ukáže rozpočty vybraného roku, ke kterým má uživatel přístup: karty Zdroje, Alokováno na výdaje, Vyčerpáno a Zbývá vyčerpat (velké částky v mil. Kč, u zdrojů a alokace změna proti minulému roku), pod nimi kartu každého rozpočtu (vyčerpáno z alokovaného s ukazatelem, zdroje, zbývá vyčerpat, nealokováno, přečerpané kapitoly/položky, změna alokace a loňská alokace s konečným vyčerpáním; kliknutím se rozpočet otevře) a seznam **Na co se podívat** (přečerpané hlavní kapitoly nebo položky, alokace nad zdroje, nealokované zdroje, nové a zrušené rozpočty). S minulým rokem se srovnává alokace s alokací (letošní rozpracované vyčerpání s loňským konečným se neporovnává); rozpočty se párují podle skrytého kódu, minulý rok = nejbližší starší rok v aplikaci. Karta **Vývoj čerpání** ukáže graf, jak po měsících rostlo Vyčerpáno proti Alokováno a proti rovnoměrnému čerpání (souhrn nebo vybraný rozpočet; věta pod nadpisem shrne stav a podíl 1. pololetí). Průběh se sestavuje z historie změn a dnešního stavu (jen se sdílenou databází); u rozpočtu se graf otevře klepnutím na kartu Vyčerpáno nebo z nabídky rozpočtu |
| Stav k datu | v nabídce rozpočtu (pravé tlačítko / podržení na záložce) nebo v ☰ volba **Zobrazit k datu…** ukáže rozpočet jen pro čtení tak, jak vypadal na konci zvoleného dne (rychlá volba 31. 3., 30. 6., 30. 9., 31. 12.), např. pro pololetní zprávu výboru. Stav se dopočítá z historie změn: od dnešního stavu se vrátí změny provedené po zvoleném dni (částky, poznámky, sloupce, přidané a smazané položky a kapitoly, přesuny, zamčení); Vyčerpáno zdrojů podle změn čerpání. Smazané položky a kapitoly se od migrace 055 zálohují i s obsahem (`change_log_snapshot`, čte jen funkce `budget_history_state`). Oranžový pruh nahoře nabízí **Tisk / PDF**, **Excel** (datum v záhlaví listu i tisku) a **Zpět na dnešek**. Omezení: pořadí položek se v historii neukládá (dnešní pořadí), změny před zavedením historie nejsou známé; jen se sdílenou databází. Neslouží k hlídání plánu |
| Uzavření roku | po uzávěrce se rok zámkem (s potvrzením) uzavře: všechny jeho rozpočty jsou pro všechny jen ke čtení, přístupy zůstávají; hlídá to databáze (triggery, migrace 020), ne jen aplikace. Uzavřený rok je ve výběru zašedlý, jde otevřít k prohlížení a má jen zámek, kterým ho role se Správou roků po potvrzení odemkne; přejmenovat ani smazat ho nejde. Kopii rozpočtu z uzavřeného roku do otevřeného udělat lze |
| Nastavení aplikace | Administrace → Nastavení (jen administrátor, platí pro všechny; migrace 021): název organizace (hlavička, přihlášení, název okna), od kolika % čerpání je ukazatel oranžový (100 % zelená, nad 100 % červená), kontakt na správce na přihlašovací stránce, oznámení pro všechny (každý si ho může skrýt), odhlášení po nečinnosti a výchozí motiv pro uživatele, kteří si vzhled nezvolili |
| Struktura | Rozpočet → Kapitola → Podkapitoly (libovolná hloubka) → Položky; výdajové i kapitoly zdrojů se číslují každé samostatně od `1` |
| Číslování | automatické: položky `N.M`; přímé položky jsou před podkapitolami a sdílejí s nimi pořadí (kapitola 1 se dvěma položkami má položky `1.1`, `1.2` a podkapitolu `1.3`, její položky `1.3.1` …) |
| Položka | název, *Alokováno*, *Vyčerpáno*, zbývá (dopočet), poznámka (stejné popisky u výdajů i zdrojů); skutečnost smí přesáhnout plán, celý řádek položky je pak červený, dokud se skutečnost nevyrovná s plánem nebo plán nezvýší; naplánované výdaje celkem nesmí přesáhnout zdroje rozpočtu (hlídá aplikace i databáze; zlepšení stavu projde vždy) |
| Čerpání po zdrojích | zdroje financování = položky v části Zdroje; v okně výdajové položky se čerpání zadává zvlášť pro každý zdroj (starší čerpání zůstává jako *bez určení zdroje*); sloupec Čerpáno i souhrn ukazují součet; u položky zdrojů je Čerpáno vždy součet čerpání všech výdajů z tohoto zdroje (ručně se nezadává a v okně položky se nezobrazuje) a nesmí přesáhnout přiděleno zdroje; zdroj, ze kterého se čerpá, nejde smazat ani přesunout do výdajů; kdo rozpad vidí a mění, určuje podrobné právo *Čerpání po zdrojích* (ostatní vidí jen součty) |
| Vlastní sloupce | každá hlavní kapitola má vlastní sloupce typu text, číslo, měna (s výběrem měny, např. EUR; celý sloupec má jednu měnu a sčítá se), datum nebo termín od–do (migrace 031); číslo a měna se v kapitolách sčítají; datum i termín se v okně položky napíšou ručně (např. 1. 3. 2026, „1. 3.“ doplní rok rozpočtu) nebo vyberou z vysouvacího kalendáře, platí i pro její podkapitoly; přidávají se tlačítkem **+** za „Název“ v záhlaví kapitoly, přejmenují kliknutím na záhlaví a přehazují přetažením; tři sloupce částek (naplánováno, čerpáno, zbývá) lze přehazovat jen mezi sebou a jejich pořadí platí pro celý rozpočet, takže jsou vždy pod sebou; na mobilu přes menu kapitoly → *Sloupce kapitoly…*; měnit je smí administrátor, správce rozpočtu nebo role s podrobným právem *Spravovat sloupce* v dané kapitole |
| Pořadí rozpočtů | administrátor mění pořadí záložek rozpočtů přetažením (nebo v nabídce rozpočtu → *Posunout doleva/doprava*); nový rok převezme pořadí |
| Nabídka rozpočtu | pravé tlačítko na záložce rozpočtu (na mobilu podržení prstu, z klávesnice Shift+F10) otevře plovoucí nabídku u kurzoru: otevřít, přejmenovat (i kód), duplikovat do stejného nebo jiného roku (zachovat částky / vynulovat čerpání / vynulovat vše), posunout, export do Excelu, tisk, smazat (potvrzení napsáním kódu); úpravy jen administrátor |
| Nabídka ☰ | export zálohy (JSON), export celého roku do Excelu (sešit .xlsx, každý rozpočet na vlastním listu), tisk / PDF celého roku (každý rozpočet od nové stránky), načtení ze serveru, Nastavení a na konci Odhlásit se |
| Souhrn | zdroje (plán / čerpáno), k rozdělení (+ naplánováno na výdaje), čerpáno, zbývá dočerpat; ukazatele čerpání |
| Zobrazení | podkapitola je na stejné úrovni jako položky nadřazené kapitoly (`3.2` a `3.3`), odsazují se až její položky (`3.3.1`); záhlaví hlubší úrovně je vždy světlejší |
| Úpravy | přidat / upravit / smazat položku i kapitolu (smazání kapitoly maže celý podstrom a ukáže počet položek), posun nahoru/dolů, přesun do jiné kapitoly (i **tažením za úchyt ⠿** myší nebo prstem: na položku = před/za ni, na záhlaví kapitoly = na začátek, na „+ Položka“ = na konec; jen kde má uživatel právo *Položky a podkapitoly* ve zdrojové i cílové kapitole; má-li cílová hlavní kapitola jiné volitelné sloupce, aplikace upozorní, že hodnoty v nich nebudou zachovány – *Přesto přesunout* / *Nepřesouvat* – a položka dostane sloupce cíle s prázdnými hodnotami, při stejných sloupcích se hodnoty zachovají), přesun kapitoly i se změnou úrovně (do vlastního podstromu nelze); **podkapitoly** se přesouvají také tažením za úchyt ⠿ v jejich záhlaví: horní část záhlaví jiné podkapitoly = před ni, dolní část = za ni, **prostředek záhlaví = vnořit** do ní o úroveň níž (na konec jejích podkapitol), záhlaví hlavní kapitoly nebo „+ Podkapitola“ = na konec jejích podkapitol; stejná práva a stejné upozornění na jiné sloupce jako u položek (hlavní kapitoly tažením nepřesouvají) |
| Sdílení (Supabase) | přihlášení e-mailem a heslem; vlastní role (Administrátor, Manažer, Člen VV, Repre trenér, …) s právy *nic* / *čtení* / *úpravy* / *správce rozpočtu* ke každému rozpočtu a podrobnými právy po hlavních kapitolách (naplánováno, hodnoty sloupců, poznámka, položky a podkapitoly, správa sloupců, skryté sloupce); zdroje a čerpáno mění jen správce rozpočtu a administrátor (čerpání po zdrojích i role s tímto právem); uživatel může mít více rolí; správa na záložce 🛡 Administrace (jen administrátor) se záložkami **Uživatelé**, **Oprávnění** a **Role**; změny ostatních se zobrazí automaticky |
| Uživatelé (Supabase) | administrátor zakládá účty přímo v aplikaci (e-mail, jméno, vygenerované dočasné heslo, role; bez potvrzovacího e-mailu), nastavuje nové dočasné heslo a uživatele blokuje bez smazání (zablokovaný se nepřihlásí a hned ztratí přístup, účet i historie zůstanou; sebe ani posledního administrátora zablokovat nelze); po přihlášení dočasným heslem si uživatel musí zvolit vlastní; vše přes serverovou funkci `supabase/functions/admin-users` (Edge Function zdarma, nasazení v docs/NASAZENI.md, krok 5a) |
| Historie změn | ikona historie (hodiny) vedle Nastavení otevře panel se záložkami: **Novinky** (změny ostatních od vašeho posledního spuštění aplikace, počet je na ikoně), **Rozpočet** (historie otevřeného rozpočtu; i z nabídky rozpočtu nebo odkazem v patičce), **Vše** (všechny rozpočty, ke kterým máte přístup) a **Uživatelé** (kdy se kdo naposledy přihlásil a spustil aplikaci; jen administrátor); u každé změny kdo, kdy a co (stará → nová hodnota) – položky (název, částky, poznámka, hodnoty sloupců, čerpání po zdrojích, přidání, smazání, přesun) i kapitol a volitelných sloupců, vždy s číslem a názvem (u smazané položky číslo před smazáním); změna čerpání ze zdroje se ukáže jen jako změna zdroje (bez duplicitního celkového čerpáno); místo e-mailu se ukazuje zobrazované jméno (nastavuje administrátor); skryté sloupce a čerpání po zdrojích se v historii ukazují podle podrobných práv stejně jako v tabulce; pod nadpisem záložek Novinky, Rozpočet a Vše jsou tři filtry vedle sebe – *Alokováno / Vyčerpáno* (změny částek i čerpání ze zdrojů), *Kapitoly a položky* (přidání, smazání, přesun, přejmenování kapitol, podkapitol a položek) a *Ostatní* (poznámky, hodnoty a správa sloupců, uzamčení…); zaškrtnutí si každá záložka pamatuje zvlášť u účtu (app_users.prefs); jen v databázovém režimu |
| Přihlášená zařízení | ☰ → Nastavení → Účet (migrace 056): seznam zařízení, kde je účet přihlášený (prohlížeč a zařízení, kdy přihlášeno, kdy naposledy aktivní, „toto zařízení“), tlačítko **Odhlásit ze všech zařízení** (Supabase zruší všechna přihlášení, databáze ostatním zařízením hned přestane dávat data – `is_blocked()` hlídá i zrušené přihlášení; push upozornění se odhlásí). Běžné Odhlásit odhlašuje jen toto zařízení. Administrátor vidí u uživatele poslední přihlášení a počet zařízení, v nabídce ⋯ → *Přihlášená zařízení…* jejich seznam a může ho odhlásit všude (např. po ztrátě telefonu). Aplikace zrušené přihlášení pozná při návratu do okna a jednou za minutu a odhlásí se |
| Upozornění | ☰ → Nastavení → **Notifikace** (migrace 037, jen v databázovém režimu): každý si vybere, co chce hlásit a jakým kanálem (e-mail, push) – změny ve sledovaných rozpočtech a kapitolách (celý rozpočet ve všech letech, nebo hlavní kapitoly vybraného roku, případně vše, k čemu má přístup), čerpání položky nebo zdroje přes nastavené prahy (výchozí 80 a 100 %), nový rok nebo rozpočet a neúspěšná noční záloha (jen administrátor; změny rolí a oprávnění se nehlásí); e-mail ihned (změny za interval z Administrace → Nastavení, výchozí 10 minut, v jednom e-mailu) nebo jako souhrn v nastavený čas ve vybrané dny; vlastní změny se nehlásí a hlásí se jen to, co by uživatel viděl v aplikaci (oprávnění, skryté sloupce, čerpání po zdrojích). Události připravuje databáze (`notify_build()`), každou minutu je pg_cron předá serverové funkci `supabase/functions/notify-send`, která posílá e-maily přes Brevo (zdarma 300 denně, hlídá limit; služba jde přepnout, návod docs/NASAZENI.md, krok 5b); tlačítko *Poslat zkušební e-mail*; **push oznámení** v telefonu i počítači si každý zapne na svém zařízení (Nastavení → Notifikace → *Zapnout na tomto zařízení*; na iPhonu jen v aplikaci přidané na plochu, iOS 16.4+), po odhlášení na zařízení nechodí a po dalším přihlášení se samy obnoví; podpis a šifrování push (VAPID, RFC 8291) dělá stejná funkce bez knihoven, klíče si vytvoří sama (migrace 039) |
| Odkazy | Adresa stránky nese, co je otevřené: `#/2026/<id rozpočtu>`, `…/polozka/<id>`, `…/kapitola/<id>`, `#/2026/prehled`, `#/nastaveni` (migrace 045). Odkaz používá stálá id, takže funguje i po přejmenování a přečíslování. **Kopírovat odkaz** je v nabídce ⋯ každé položky a kapitoly (i pro uživatele jen ke čtení) a v nabídce záložky rozpočtu. Otevřený odkaz rozbalí kapitoly, posune se na položku a zvýrazní ji. E-maily a push upozornění vedou rovnou na změněnou položku (u více změn na rozpočet). Bez práv k rozpočtu ukáže hlášku „K tomuto rozpočtu nemáte přístup“, u smazaného rozpočtu nebo položky také. Tlačítko Zpět v prohlížeči přepíná mezi rozpočty a pohledy. |
| Souběžné úpravy | verze záznamu: změny různých polí se sloučí automaticky, kolize stejného pole se ukáže a uživatel rozhodne, smazaný záznam se nepřepíše |
| Rozepsaný formulář | okno položky a kapitoly se při každé změně ukládá jako koncept v tomto zařízení (localStorage, odděleně pro každého uživatele); po výpadku spojení, obnovení stránky nebo nechtěném zavření okna se při dalším otevření stejné položky obnoví (s tlačítkem *Zahodit změny*); koncept se smaže po uložení nebo tlačítkem Zrušit, starší než 14 dní se zahodí; prohlížeč se před opuštěním stránky s neuloženými změnami zeptá; bez připojení hláška „Jste offline, změna se neuložila“ (koncept zůstává) |
| Bezpečí dat | databáze: oprávnění kontroluje server (Row Level Security), denní šifrovaná záloha přes GitHub Actions; v prohlížeči: tlačítko **Zpět** (30 změn) a export JSON |
| Export | záloha JSON (export, v režimu prohlížeče i import), Excel (.xlsx) za rozpočet nebo celý rok, tisk / PDF rozpočtu nebo celého roku |
| Nastavení | ☰ → Nastavení, části v levém bočním panelu (na mobilu záložky nahoře): **Účet** – účet (zobrazované jméno, e-mail, role, oprávnění pro vybraný rok) a změna hesla; **Zobrazení** – režim zobrazení světlý / tmavý / podle systému (ukládá se k účtu a platí na všech zařízeních, migrace 022; kdo si nevybral, má výchozí motiv od administrátora) a osobní nastavení níže; **Notifikace** – upozornění; změna hesla se zadáním současného hesla; jinde v aplikaci se místo e-mailu ukazuje zobrazované jméno |
| Osobní nastavení | ☰ → Nastavení → **Zobrazení** (ukládá se k účtu, migrace 023): co otevřít po přihlášení (naposledy otevřený, nebo pevně zvolený rok a rozpočet), rozbalení kapitol (pamatovat si z minula pro každý rozpočet / vše rozbalené / jen hlavní kapitoly), vlastní skryté sloupce pro rozpočet v konkrétním roce (jen zobrazení, oprávnění nemění) a zobrazení položek (běžné / kompaktní) |
| Ostatní | hledání v položkách a poznámkách, sbalení/rozbalení kapitol; formuláře se ukládají klávesou **Enter** (v poznámce Ctrl+Enter) |

Pravidla převzatá z Budget-CSMP: kapitola sčítá přímé položky + podkapitoly (každá položka právě jednou),
přímé položky jsou před podkapitolami, nelze smazat poslední výdajovou ani kořenovou kapitolu zdrojů,
„K rozdělení“ = zdroje − naplánováno na výdaje, „Zbývá dočerpat“ = zdroje − vyčerpáno. Ukazatele v přehledu jsou vždy podílem zdrojů (naplánováno, k rozdělení, vyčerpáno, zbývá). Řádek, kde je vyčerpáno 100 % (zbývá 0), má částky zeleně; přečerpaná položka (skutečnost > plán) je celá červeně. Kdo nesmí zadávat čerpání, nevidí v okně položky pole Vyčerpáno vůbec (v seznamu ji vidí dál).

## Spuštění lokálně

```bash
npm start        # = python3 -m http.server 8080, pak otevřete http://localhost:8080
```

S prázdným `js/config.js` běží v režimu „jen v prohlížeči“. Nasazení se sdílenými daty: [docs/NASAZENI.md](docs/NASAZENI.md).

## Testy

```bash
npm test                     # logika aplikace (vestavěný node:test, bez závislostí)
supabase/tests/run.sh        # databázové schéma, oprávnění a souběžné úpravy (potřebuje PostgreSQL, viz PGHOST/PGUSER)
```

Obojí se spouští automaticky na GitHubu (workflow *Testy*) u každého pull requestu.

## Struktura

```
index.html                      stránka
css/app.css                     vzhled (responzivní, tmavý režim, tisk)
js/config.js                    připojení k Supabase (veřejné údaje; prázdné = data v prohlížeči)
js/model.js                     datový model, číslování, součty (bez DOM, testovatelné v Node)
js/store-local.js               úložiště v prohlížeči
js/store-supabase.js            úložiště v databázi Supabase (přihlášení, realtime, konflikty)
js/app.js                       uživatelské rozhraní
js/vendor/                      supabase-js 2.119.0 (MIT)
supabase/migrations/            SQL schéma: tabulky, oprávnění (RLS), databázové funkce
supabase/functions/admin-users/ serverová funkce: zakládání účtů, dočasná hesla, blokování
supabase/tests/                 testy schématu nad čistým PostgreSQL
.github/workflows/              testy a denní záloha databáze
_headers                        bezpečnostní hlavičky pro Cloudflare Pages
docs/NASAZENI.md                návod: Supabase, Cloudflare Pages, zálohy, limity
docs/TESTOVACI-PROSTREDI.md     testovací prostředí: větev test, druhá databáze, postup vydání
```

## Omezení

- Import zálohy JSON funguje jen v režimu „jen v prohlížeči“; do databáze se data zatím zadávají v aplikaci.
- Tlačítko **Zpět** je jen v režimu prohlížeče; v databázi se jednotlivé hodnoty položek vracejí z historie změn (smazanou položku nebo kapitolu a přesun z historie vrátit nejde – jen ručně nebo ze zálohy).
- Obnova hesla e-mailem („Zapomenuté heslo?“ na přihlašovací stránce, migrace 038) vyžaduje vlastní SMTP (Brevo, docs/NASAZENI.md, krok 5c) a zapnutí v Administrace → Nastavení; odkaz je pod tlačítkem Přihlásit se, pod ním „V případě potíží se obraťte na administrátora“ s kontaktem z Nastavení.
