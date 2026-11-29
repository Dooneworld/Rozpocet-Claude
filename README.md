# Rozpočet ČSMP – webová aplikace

Jednoduchá webová aplikace pro správu rozpočtů po letech. Vychází ze zadání a datového modelu projektu
[Budget-CSMP](https://github.com/Dooneworld/Budget-CSMP) (Google Apps Script), ale **nepotřebuje Google Sheets,
server ani žádnou placenou službu**.

- Čisté HTML, CSS a JavaScript, **žádné knihovny ani sestavování** (žádné `npm install`).
- Data se ukládají **v prohlížeči** (localStorage) a zálohují se exportem do souboru JSON.
- Funguje na počítači, tabletu i telefonu; lze ji „nainstalovat“ na plochu a funguje i offline.

## Co umí (verze 0.1)

| Oblast | Funkce |
|---|---|
| Roky a rozpočty | více roků, v každém libovolné rozpočty (výchozí REPRE, MLADEZ, SVAZ); nový rok jako kopie struktury předchozího (s vynulovaným čerpáním nebo všemi částkami) |
| Struktura | Rozpočet → Kapitola → Podkapitoly (libovolná hloubka) → Položky; výdajové i příjmové kapitoly se číslují každé samostatně od `1` |
| Číslování | automatické: položky `N.M`; přímé položky jsou před podkapitolami a sdílejí s nimi pořadí (kapitola 1 se dvěma položkami má položky `1.1`, `1.2` a podkapitolu `1.3`, její položky `1.3.1` …) |
| Položka | název, přiděleno, vyčerpáno, zbývá (dopočet), poznámka, volitelné „Údaj 1/2“ (jejich název určuje kapitola) |
| Souhrn | příjmy (plán / přijato), přiděleno na výdaje, k rozdělení, vyčerpáno, zbývá dočerpat; ukazatele čerpání, překročení červeně |
| Úpravy | přidat / upravit / smazat položku i kapitolu (smazání kapitoly maže celý podstrom a ukáže počet položek), posun nahoru/dolů, přesun do jiné kapitoly, přesun kapitoly i se změnou úrovně (do vlastního podstromu nelze) |
| Bezpečí dat | tlačítko **Zpět** (posledních 30 změn, i Ctrl+Z), automatické ukládání, upozornění, když prohlížeč data uložit nemůže, synchronizace mezi záložkami |
| Export | záloha JSON (export/import), CSV pro Excel za vybraný rozpočet, tisk / PDF |
| Nastavení | záložka ⚙ Nastavení: režim zobrazení světlý / tmavý / podle systému |
| Ostatní | hledání v položkách a poznámkách, sbalení/rozbalení kapitol |

Pravidla převzatá z Budget-CSMP: kapitola sčítá přímé položky + podkapitoly (každá položka právě jednou),
přímé položky jsou před podkapitolami, nelze smazat poslední výdajovou ani příjmovou kořenovou kapitolu,
„K rozdělení“ = příjmy − přiděleno na výdaje.

## Spuštění

Stačí otevřít `index.html` v prohlížeči. Pro plnou funkčnost (offline režim, instalace na plochu) ji servírujte přes HTTP:

```bash
npm start        # = python3 -m http.server 8080, pak otevřete http://localhost:8080
```

### Zveřejnění zdarma přes GitHub Pages

1. V repozitáři: **Settings → Pages → Build and deployment → Source: Deploy from a branch**, větev `main`, složka `/ (root)`.
2. Za minutu je aplikace na `https://<uživatel>.github.io/Rozpocet-Claude/`.

GitHub Pages jen doručí soubory aplikace; **data nikam neodcházejí**, zůstávají v prohlížeči každého uživatele.
(U soukromého repozitáře jsou Pages zdarma jen s placeným GitHub plánem; alternativou je zdarma Cloudflare Pages / Netlify, nebo spouštět lokálně.)

## Testy

```bash
npm test         # vestavěný node:test, bez závislostí (Node 18+)
```

Testy pokrývají datový model (`js/model.js`): číslování, součty, souhrn, mazání podstromu, přesuny, kopii roku, import a CSV.

## Struktura

```
index.html            stránka
css/app.css           vzhled (responzivní, tmavý režim, tisk)
js/model.js           datový model a logika (bez DOM, testovatelné v Node)
js/app.js             uživatelské rozhraní
sw.js                 service worker (offline)
manifest.webmanifest  instalace na plochu
tests/                testy modelu
```

## Omezení a možné další kroky

- **Data jsou jen v jednom prohlížeči.** Sdílení mezi lidmi a zařízeními je zatím ruční (export → import zálohy).
  Smazání dat prohlížeče data smaže – proto pravidelně exportujte zálohu (aplikace ukazuje, kdy byla poslední).
- **Nejsou uživatelé ani role.** Kdo má aplikaci otevřenou, může vše upravovat. Model rolí z Budget-CSMP
  (ADMIN, BUDGET_MANAGER, VIEWER, trenéři) vyžaduje serverovou část s přihlášením.
- Možné pokračování bez placených služeb: malý vlastní server (např. Node.js + soubor/SQLite) na vlastním počítači
  nebo NAS, nebo import přímo z původní tabulky `.xlsx`.
