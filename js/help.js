/*
 * Rozpočet ČSMP – obsah nápovědy a úvodního průvodce (bez DOM).
 *
 * Stránka Nápověda (menu ☰ → Nápověda, adresa #/napoveda) ukazuje časté dotazy po skupinách.
 * Úvodní průvodce se ukáže novému uživateli po prvním přihlášení (po změně dočasného hesla) a dá se
 * kdykoli spustit znovu z Nápovědy. Kroky průvodce ukazují na prvky stránky (CSS selektor); krok,
 * jehož prvek uživatel nemá (např. bez práva měnit strukturu), se vynechá. Vykreslení je v js/app.js.
 * Texty jsou HTML (jen <b>, <i>, <br>) – píšou je vývojáři, ne uživatelé.
 */
(function (global) {
    "use strict";

    /**
     * Kroky průvodce. view = pohled, který se pro krok otevře ("overview" | "budget"); target = prvek, na který krok
     * ukazuje (bez něj nebo když prvek není vidět, je karta uprostřed); needs = podmínka z kontextu (tourSteps).
     */
    const TOUR = [
        {
            id: "welcome",
            title: "Vítejte v Rozpočtu ČSMP",
            text: "Za minutu vám ukážeme, kde co najdete. Průvodce můžete kdykoli přeskočit a později ho spustit znovu v nabídce <b>☰ → Nápověda</b>."
        },
        {
            id: "overview", view: "overview", needs: "year", target: ".tab-overview",
            title: "Přehled roku",
            text: "Ikona grafu vlevo otevře souhrn všech rozpočtů roku, ke kterým máte přístup: kolik je alokováno a vyčerpáno, srovnání s minulým rokem a co si zaslouží pozornost."
        },
        {
            id: "tabs", view: "budget", needs: "budget", target: ".tab-budget.active, .tab-budget",
            title: "Záložky rozpočtů",
            text: "Každá záložka je jeden rozpočet. Vidíte jen ty, ke kterým máte přístup. Pravým tlačítkem myši (na telefonu podržením prstu) na záložce otevřete nabídku rozpočtu."
        },
        {
            id: "year", needs: "year", target: "#yearBtn",
            title: "Výběr roku",
            text: "Tlačítkem s letopočtem přepnete rok, jehož rozpočty vidíte. Zámek u letopočtu znamená, že je rok uzavřený a jde jen prohlížet."
        },
        {
            id: "history", needs: "history", target: ".tab-bell",
            title: "Historie a novinky",
            text: "Ikona hodin ukazuje, co se změnilo od vaší poslední návštěvy (<b>Novinky</b>), a historii změn rozpočtu. Číslo na ikoně je počet novinek."
        },
        {
            id: "notify", needs: "notify", target: "#menuBtn",
            title: "Notifikace",
            text: "V nabídce <b>☰ → Nastavení → Notifikace</b> si vyberete, o čem chcete dostávat upozornění (změny ve sledovaných rozpočtech, čerpání přes práh, nový rok) a zda e-mailem, push oznámením, nebo obojím."
        },
        {
            id: "search", view: "budget", needs: "budget", target: "#searchInput",
            title: "Hledání",
            text: "Napište část názvu položky nebo poznámky a rozpočet se zúží jen na shody. Po klepnutí do hledání se pod ním vysune panel: zapnutím <b>Hledat všude</b> hledáte ve všech rozpočtech roku najednou (a volbou <b>I minulé roky</b> i ve starších). Vedle jsou tlačítka <b>Rozbalit vše</b> a <b>Sbalit vše</b> pro kapitoly."
        },
        {
            id: "mode", view: "budget", needs: "editMode", target: "#editModeBtn",
            title: "Režim zobrazení a úprav",
            text: "Ikona ukazuje, v jakém režimu jste. <b>Oko</b> znamená, že si rozpočet jen prohlížíte. Klepnutím na něj přepnete do <b>režimu úprav</b> – ikona se změní na <b>tužku</b> a objeví se tlačítka <b>+ Kapitola</b>, <b>+ Položka</b> a úchyty pro přesouvání. Dalším klepnutím se vrátíte k zobrazení. Po každém přihlášení začínáte v režimu zobrazení."
        },
        {
            id: "overspent", view: "budget", needs: "allocation", target: ".item-row.is-over .settle-btn, .item-row.is-over, .settle-btn",
            title: "Přečerpaná alokace",
            text: "Když je u položky <b>vyčerpáno víc, než bylo alokováno</b>, celý řádek zčervená. Co s tím: klepněte na zvýrazněnou částku ve sloupci <b>Alokováno</b> a v okně <b>Vyrovnat alokaci</b> vyberte kteroukoli jinou výdajovou položku rozpočtu – chybějící částka se vezme z její nevyčerpané alokace. Když nestačí, zbytek vezmete z další položky. Alokaci přečerpané položky lze jen navýšit. Pokud v rozpočtu nic nezbývá, domluvte se se správcem rozpočtu."
        },
        {
            id: "link", view: "budget", needs: "budget", target: ".item-row .more, .tab-budget.active",
            title: "Kopírovat odkaz",
            text: "Tři tečky <b>⋯</b> na konci řádku položky nebo kapitoly nabízejí <b>Kopírovat odkaz</b> (na telefonu stačí řádek podržet). Odkaz pošlete kolegovi e-mailem nebo zprávou a otevře se mu přímo na tomto místě, pokud má k rozpočtu přístup. Odkaz na celý rozpočet je v nabídce záložky."
        },
        {
            id: "help", target: "#menuBtn",
            title: "Nápověda",
            text: "Když si nebudete vědět rady, otevřete <b>☰ → Nápověda</b>. Najdete tam odpovědi na časté dotazy a tohoto průvodce."
        }
    ];

    /**
     * Kroky průvodce pro daného uživatele. ctx: { year, budget, editMode, history, notify } – co uživatel má
     * (rok, aspoň jeden rozpočet, tlačítko režimu úprav, panel historie, nastavení notifikací).
     */
    function tourSteps(ctx) {
        const c = ctx || {};
        return TOUR.filter(s => !s.needs || !!c[s.needs]);
    }

    /**
     * Časté dotazy po skupinách. id slouží jako kotva. needs = dotaz se ukáže jen tomu, kdo danou věc má (faqFor):
     * edit = smí něco měnit, structure = smí měnit strukturu (tlačítko režimu úprav), incomeReadOnly = nesmí měnit Zdroje,
     * history / notify = má historii / notifikace, keyboard = počítač s myší a klávesnicí (klávesové zkratky).
     */
    const FAQ = [
        {
            title: "Proč nemůžu nic upravit",
            items: [
                {
                    id: "uzavreny-rok",
                    q: "Proč nejde upravit nic v celém roce?",
                    a: "Rok je <b>uzavřený</b> – u letopočtu v záhlaví je zámek. V uzavřeném roce jsou všechny rozpočty jen ke čtení. Rok může znovu otevřít jen ten, kdo má oprávnění <b>Správa roků</b> (v nabídce roku klepnutím na zámek)."
                },
                {
                    id: "zamcena-kapitola",
                    q: "Proč nejde upravit zamčená kapitola nebo položka?",
                    a: "Řádek se zámkem je <b>zamčený</b>: částky ani názvy se už nemění. Zamčená kapitola zamyká i vše pod sebou (položky pod ní jsou zašedlé). Odemknout ji může ten, kdo má oprávnění <b>Uzamykat položky</b>, v nabídce <b>⋯</b> na konci řádku. Zamčenou položku nebo kapitolu lze dál přesouvat."
                },
                {
                    id: "bez-prava",
                    q: "Klepnu na položku a nic se neotevře.",
                    a: "Okno položky se otevře jen tomu, kdo v ní smí něco změnit. Možné důvody: máte k rozpočtu jen <b>čtení</b>, v této kapitole vám role nedovoluje měnit částky, položka je zamčená, nebo je rok uzavřený."
                },
                {
                    id: "zdroje-bez-uprav",
                    needs: "incomeReadOnly",
                    q: "Proč nemůžu upravit Zdroje?",
                    a: "Zdroje (odkud jsou peníze) mění jen <b>správce rozpočtu</b>. Kolik se ze zdrojů čerpá, se počítá samo z výdajových položek."
                },
                {
                    id: "chybi-pole",
                    needs: "edit",
                    q: "Proč v okně položky nevidím pole Vyčerpáno nebo některý sloupec?",
                    a: "Pole, která vaše role nesmí měnit, se v okně nezobrazují. Čerpání zadávají jen lidé s právem čerpání. Sloupce, které máte skryty, nevidíte ani v tabulce. Vlastní skryté sloupce si nastavíte v <b>Nastavení → Zobrazení</b>."
                }
            ]
        },
        {
            title: "Práce s rozpočtem",
            items: [
                {
                    id: "hledat-vsude",
                    q: "Jak najdu položku, když nevím, ve kterém rozpočtu je?",
                    a: "Klepněte do hledání vedle nadpisu Výdaje, v panelu, který se vysune, zapněte <b>Hledat všude</b> a napište část názvu, poznámky nebo hodnoty ve sloupci. Výsledky ze všech rozpočtů roku se seskupí podle rozpočtu, s číslem položky a částkami Alokováno a Vyčerpáno. Zapnutím <b>I minulé roky</b> prohledáte i starší roky. Klepnutím na výsledek se rozpočet otevře a položka se zvýrazní. Rozpočty, ke kterým nemáte přístup, se neprohledávají."
                },
                {
                    id: "presouvani",
                    needs: "structure",
                    q: "Proč se nedají přesouvat položky?",
                    a: "Úchyty pro přesouvání jsou jen v <b>režimu úprav</b>. Klepněte na ikonu oka vpravo vedle hledání (změní se na tužku) – objeví se úchyty na začátku řádků a tažením za ně přesunete položku nebo podkapitolu (i do jiné kapitoly). Tlačítko režimu vidí jen ten, kdo smí v rozpočtu měnit strukturu; bez toho práva přesouvat nelze."
                },
                {
                    id: "pridat",
                    needs: "structure",
                    q: "Kde přidám kapitolu, podkapitolu nebo položku?",
                    a: "Přepněte se do <b>režimu úprav</b> (ikona oka u hledání se změní na tužku). Tlačítko <b>+ Kapitola</b> je u nadpisů Výdaje a Zdroje, <b>+ Položka</b> na konci každé kapitoly. Podkapitolu nebo položku na konkrétní místo vložíte z nabídky <b>⋯</b> u řádku."
                },
                {
                    id: "cervena",
                    q: "Proč je řádek červený?",
                    a: "Položka je <b>přečerpaná</b> – vyčerpáno je víc, než bylo alokováno. Pruhy čerpání mění barvu podle toho, kolik procent je vyčerpáno."
                },
                {
                    id: "vyrovnat",
                    needs: "allocation",
                    q: "Jak vyrovnat přečerpanou položku?",
                    a: "Klepněte na zvýrazněnou částku ve sloupci <b>Alokováno</b>. V okně <b>Vyrovnat alokaci</b> vyberte kteroukoli jinou výdajovou položku rozpočtu (nabízejí se jen kapitoly, kde smíte měnit alokace). Chybějící částka se vezme z její nevyčerpané alokace, aby se nepřečerpala ona. Když nestačí, zbytek vezmete z další položky. Alokaci přečerpané položky lze jen navýšit."
                },
                {
                    id: "odkaz",
                    q: "Jak pošlu kolegovi odkaz na položku nebo rozpočet?",
                    a: "U položky nebo kapitoly otevřete <b>⋯</b> na konci řádku a zvolte <b>Kopírovat odkaz</b>. Odkaz na celý rozpočet je v nabídce záložky rozpočtu (pravé tlačítko myši, na telefonu podržení). Kolegovi se odkaz otevře jen tehdy, když má k rozpočtu přístup."
                },
                {
                    id: "zkratky",
                    needs: "keyboard",
                    q: "Jaké klávesové zkratky můžu na počítači použít?",
                    a: "Stiskněte <b>?</b> a otevře se přehled zkratek, které můžete použít. Nejčastější jsou <b>/</b> pro hledání a <b>Esc</b> pro zavření okna. Kdo smí měnit strukturu rozpočtu, má navíc <b>E</b> pro přepnutí režimu zobrazení a úprav a <b>N</b> pro novou položku v kapitole, na které je myš (nebo do které jste naposledy klikli). Zkratky nefungují, když píšete do pole."
                },
                {
                    id: "nevidim-rozpocet",
                    q: "Nevidím rozpočet některý rozpočet.",
                    a: "Vidíte jen rozpočty, ke kterým máte přístup."
                },
                {
                    id: "telefon",
                    q: "Jak to funguje na telefonu?",
                    a: "Podržením prstu na řádku nebo záložce otevřete stejnou nabídku jako pravým tlačítkem myši. Aplikaci si můžete přidat na plochu (v Safari <b>Sdílet → Přidat na plochu</b>, v Chrome <b>Instalovat aplikaci</b>) – pak se otevírá jako samostatná aplikace a umí i push oznámení."
                }
            ]
        },
        {
            title: "Notifikace a historie",
            items: [
                {
                    id: "notifikace",
                    needs: "notify",
                    q: "Jak si zapnu upozornění?",
                    a: "V <b>☰ → Nastavení → Notifikace</b> vyberte, co sledovat (celý rozpočet nebo jen některé kapitoly), události a kanál – e-mail, push, nebo obojí. Vlastní změny se vám nehlásí. Na iPhonu fungují push oznámení jen v aplikaci přidané na plochu."
                },
                {
                    id: "historie",
                    needs: "history",
                    q: "Kde zjistím, kdo co změnil?",
                    a: "Ikona hodin vpravo nahoře otevře <b>Novinky</b> (změny od vaší poslední návštěvy) a historii změn rozpočtu. Filtry nahoře zúží seznam na částky, strukturu nebo ostatní změny."
                },
                {
                    id: "stav-k-datu",
                    needs: "history",
                    q: "Jak zobrazím rozpočet k určitému dni (třeba k 30. 6.)?",
                    a: "V nabídce záložky rozpočtu (pravé tlačítko myši, na telefonu podržení) nebo v <b>☰</b> zvolte <b>Zobrazit k datu…</b> a vyberte den. Rozpočet se ukáže jen pro čtení tak, jak vypadal na konci toho dne – stav se dopočítá z historie změn. V oranžovém pruhu nahoře je <b>Tisk / PDF</b> a <b>Excel</b> (datum je v záhlaví) a tlačítko <b>Zpět na dnešek</b>. Slouží ke zpětnému reportu, ne k hlídání plánu."
                }
            ]
        },
        {
            title: "Účet a heslo",
            items: [
                {
                    id: "zapomenute-heslo",
                    q: "Zapomněl(a) jsem heslo. Jak ho obnovím?",
                    a: "Na přihlašovací stránce zadejte svůj e-mail a klepněte na <b>Zapomenuté heslo?</b>. Přijde vám e-mail s odkazem, po jeho otevření si zvolíte nové heslo. Pokud odkaz nevidíte nebo e-mail nepřišel (zkontrolujte i spam), požádejte administrátora o dočasné heslo."
                },
                {
                    id: "docasne-heslo",
                    q: "Dostal(a) jsem dočasné heslo. Co dál?",
                    a: "Přihlaste se jím a aplikace vás hned vyzve ke zvolení vlastního hesla (alespoň 8 znaků). Dočasné heslo pak přestane platit."
                },
                {
                    id: "zmena-hesla",
                    q: "Jak si změním heslo?",
                    a: "Heslo změníte v <b>☰ → Nastavení → Účet → Změnit heslo</b>."
                },
                {
                    id: "vzhled",
                    q: "Jak si nastavím vzhled a zobrazení?",
                    a: "Světlý nebo tmavý vzhled, hustotu řádků, co se otevře po přihlášení a skryté sloupce nastavíte v <b>Nastavení → Zobrazení</b>. Nastavení se ukládá k účtu, takže platí na všech zařízeních."
                },
                {
                    id: "odhlaseni",
                    q: "Proč mě aplikace sama odhlásila?",
                    a: "Aplikace vás na počítači z bezpečnostních důvodů odhlásí po určité době nečinnosti. Stačí se znovu přihlásit; rozepsaná položka se po otevření nabídne jako koncept. Na telefonu se aplikace sama neodhlašuje."
                }
            ]
        }
    ];

    /**
     * Klávesové zkratky (jen počítač s klávesnicí; okno „?“ v app.js). keys = co se zobrazí v klávesách,
     * needs = podmínka z kontextu nápovědy (helpContext), bez ní platí pro všechny.
     */
    const SHORTCUTS = [
        { id: "search", keys: ["/"], label: "Hledat v rozpočtu (v Nápovědě hledat v nápovědě)" },
        { id: "mode", keys: ["E"], label: "Přepnout režim zobrazení a úprav", needs: "structure" },
        { id: "new-item", keys: ["N"], label: "Nová položka v kapitole, na které je myš (nebo do které jste naposledy klikli); jen v režimu úprav", needs: "structure" },
        { id: "close", keys: ["Esc"], label: "Zavřít okno, nabídku nebo panel" },
        { id: "help", keys: ["?"], label: "Tento přehled zkratek" }
    ];

    /** Zkratky, které daný uživatel může použít (ctx jako u faqFor; bez ctx = všechny). */
    function shortcutsFor(ctx) {
        return SHORTCUTS.filter(s => !ctx || !s.needs || !!ctx[s.needs]);
    }

    /** Skupiny dotazů pro daného uživatele (ctx jako u tourSteps; bez ctx = vše). Prázdné skupiny vynechá. */
    function faqFor(ctx) {
        const ok = it => !ctx || !it.needs || !!ctx[it.needs];
        return FAQ.map(g => ({ title: g.title, items: g.items.filter(ok) })).filter(g => g.items.length);
    }

    /** Dotazy (pro daného uživatele) v jednom seznamu – pro hledání a kotvy. */
    function faqItems(ctx) {
        const out = [];
        faqFor(ctx).forEach(g => g.items.forEach(it => out.push(Object.assign({ group: g.title }, it))));
        return out;
    }

    /** Odstraní diakritiku a velikost písmen (hledání v nápovědě „zamcena“ najde „zamčená“). */
    function fold(s) {
        return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    }

    /** Dotazy, které odpovídají hledanému textu (všechna slova v otázce nebo odpovědi, bez HTML značek). */
    function searchFaq(query, ctx) {
        const words = fold(query).split(/\s+/).filter(Boolean);
        if (!words.length) return faqItems(ctx);
        return faqItems(ctx).filter(it => {
            const hay = fold(it.q + " " + it.a.replace(/<[^>]*>/g, " ") + " " + it.group);
            return words.every(w => hay.indexOf(w) >= 0);
        });
    }

    const api = { TOUR, tourSteps, FAQ, faqFor, faqItems, searchFaq, fold, SHORTCUTS, shortcutsFor };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.BudgetHelp = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
