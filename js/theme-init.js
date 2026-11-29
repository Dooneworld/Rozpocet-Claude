// Režim zobrazení nastavit ještě před vykreslením stránky, aby neproblikla.
(function () {
    try {
        var t = (JSON.parse(localStorage.getItem("rozpocet-csmp:settings:v1")) || {}).theme;
        if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
    } catch (e) { /* bez uložených nastavení */ }
})();
