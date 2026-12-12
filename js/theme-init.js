// Režim zobrazení (a hustotu tabulky) nastavit ještě před vykreslením stránky, aby neproblikl.
// Kdo si vzhled nezvolil, má výchozí motiv z Administrace → Nastavení (uložená kopie).
(function () {
    try {
        var t = (JSON.parse(localStorage.getItem("rozpocet-csmp:settings:v1")) || {}).theme
            || (JSON.parse(localStorage.getItem("rozpocet-csmp:app-settings:v1")) || {}).defaultTheme;
        if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
        var d = (JSON.parse(localStorage.getItem("rozpocet-csmp:prefs:v1")) || {}).density;
        if (d === "compact" || d === "dense") document.documentElement.setAttribute("data-density", d);
    } catch (e) { /* bez uložených nastavení */ }
})();
