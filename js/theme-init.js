// Režim zobrazení (a hustotu tabulky) nastavit ještě před vykreslením stránky, aby neproblikl.
// Kdo si vzhled nezvolil, má výchozí motiv z Administrace → Nastavení (uložená kopie).
(function () {
    try {
        var t = (JSON.parse(localStorage.getItem("rozpocet-csmp:settings:v1")) || {}).theme
            || (JSON.parse(localStorage.getItem("rozpocet-csmp:app-settings:v1")) || {}).defaultTheme;
        if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
        if ((JSON.parse(localStorage.getItem("rozpocet-csmp:prefs:v1")) || {}).density === "compact") {
            document.documentElement.setAttribute("data-density", "compact");
        }
    } catch (e) { /* bez uložených nastavení */ }
})();
