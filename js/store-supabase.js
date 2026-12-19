/*
 * Rozpočet ČSMP – sdílená data v databázi Supabase (PostgreSQL).
 *
 * Všechny zápisy jdou přes databázové funkce (supabase/migrations/001_schema.sql), které
 * ověří oprávnění a verzi záznamu. Když záznam mezitím změnil jiný uživatel, funkce vrátí
 * chybu RB409 a tady se z ní stane ConflictError s aktuálními hodnotami z databáze.
 * Změny ostatních uživatelů přicházejí přes Supabase Realtime a stav se znovu načte.
 */
(function (global) {
    "use strict";

    const M = global.BudgetModel;

    class ConflictError extends Error {
        constructor(message, current) {
            super(message);
            this.name = "ConflictError";
            this.current = current; // aktuální záznam (ve tvaru modelu) nebo null, pokud byl smazán
        }
    }

    const toItem = r => ({
        id: r.id, name: r.name, allocated: Number(r.allocated) || 0, spent: Number(r.spent) || 0,
        note: r.note || "", extra: Object.assign({}, r.extra || {}),
        version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by,
        final: !!r.final_at // konečná položka = jen pro čtení (migrace 032)
    });

    const toChapter = r => ({
        id: r.id, name: r.name, columns: [],
        amountOrder: M.isAmountOrder(r.amount_order) ? r.amount_order.slice() : M.AMOUNT_COLUMNS.slice(),
        items: [], children: [], version: r.version, updatedAt: r.updated_at, updatedBy: r.updated_by,
        final: !!r.final_at, // zamčená kapitola = vše pod ní jen pro čtení (migrace 046)
        ...(M.normalizeHue(r.hue) !== null ? { hue: M.normalizeHue(r.hue) } : {}) // vlastní barva (migrace 047)
    });

    /**
     * Místa podkapitol mezi položkami: položky a podkapitoly jedné kapitoly mají v databázi společné pořadí
     * (position, migrace 036). Podkapitola dostane at = počet položek kapitoly s menším pořadím.
     */
    function attachSlots(chapterRows, itemRows) {
        const itemPos = new Map();
        itemRows.forEach(r => {
            if (!itemPos.has(r.chapter_id)) itemPos.set(r.chapter_id, []);
            itemPos.get(r.chapter_id).push(Number(r.position) || 0);
        });
        const at = new Map();
        chapterRows.forEach(r => {
            if (!r.parent_id) return;
            const pos = Number(r.position) || 0;
            at.set(r.id, (itemPos.get(r.parent_id) || []).filter(p => p < pos).length);
        });
        return at;
    }

    /** Databázová funkce chybí (migrace ještě neproběhla). */
    function isMissingFn(error) {
        return !!error && (error.code === "PGRST202" || error.code === "42883");
    }

    /** Převede chybu z Supabase na srozumitelnou českou zprávu. */
    function friendlyError(error) {
        if (!error) return new Error("Neznámá chyba.");
        const code = error.code || "";
        const msg = error.message || "";
        if (code === "RB409") return new ConflictError(msg, null);
        if (code === "RB400") return new Error(msg);
        if (code === "42501") return new Error(/oprávnění|administrátor/.test(msg) ? msg : "Nemáte oprávnění k této operaci.");
        if (code === "23503") return new Error("Z tohoto zdroje se čerpá u výdajových položek. Nejdřív u nich čerpání z tohoto zdroje odeberte.");
        if (code === "23505") return new Error("Záznam se stejným názvem nebo kódem už existuje.");
        if (code === "23514") return new Error("Neplatná hodnota (zkontrolujte kód, délku textu nebo rok).");
        if (code === "PGRST301" || /JWT/i.test(msg)) return new Error("Přihlášení vypršelo. Obnovte stránku a přihlaste se znovu.");
        if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) {
            const e = new Error("Nelze se spojit se serverem. Zkontrolujte připojení k internetu.");
            e.offline = true;
            return e;
        }
        return new Error(msg || "Operace se nezdařila.");
    }

    /** Obsah záznamů rozpočtu, který v databázi zvyšuje verzi (bez pořadí) – id → otisk. */
    function recordSignatures(b) {
        const m = new Map();
        const walk = (list, parentId, kind) => (list || []).forEach(ch => {
            m.set(ch.id, JSON.stringify([ch.name, ch.hue === undefined ? null : ch.hue, !!ch.final, parentId, kind]));
            (ch.items || []).forEach(it => m.set(it.id, JSON.stringify([it.name, it.allocated, it.spent, it.note, it.extra || {}, !!it.final, ch.id])));
            walk(ch.children, ch.id, kind);
        });
        walk(b.expense, null, "expense");
        walk(b.income, null, "income");
        return m;
    }

    /**
     * Po změně promítnuté do načtených dat zvýší verzi záznamům, jejichž obsah se změnil – stejně jako
     * databáze (trigger verze). Další úprava hned po uložení tak nehlásí falešný konflikt.
     * Záznamy s verzí z řádku vráceného databází si apply nastaví samo (pak se tu už nezmění).
     */
    function bumpChangedVersions(b, before) {
        const after = recordSignatures(b);
        const byId = new Map();
        const walk = list => (list || []).forEach(ch => { byId.set(ch.id, ch); (ch.items || []).forEach(it => byId.set(it.id, it)); walk(ch.children); });
        walk(b.expense); walk(b.income);
        after.forEach((sig, id) => {
            const rec = byId.get(id);
            if (!rec || rec._fresh) { if (rec) delete rec._fresh; return; }
            if (before.has(id) && before.get(id) !== sig && typeof rec.version === "number") rec.version += 1;
        });
    }

    /** Údaje z řádku vráceného databází (id, verze, kdo a kdy) – záznam je pak aktuální. */
    function stamp(rec, row) {
        if (!rec || !row || !row.id) return rec;
        rec.id = row.id;
        rec.version = row.version;
        rec.updatedAt = row.updated_at;
        rec.updatedBy = row.updated_by;
        rec._fresh = true;
        return rec;
    }

    function SupabaseStore(config) {
        this.mode = "remote";
        this.config = config;
        this.client = global.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
            auth: { persistSession: true, autoRefreshToken: true }
        });
        this.state = M.createState();
        this.user = null;          // { id, email, isAdmin, roleNames }
        this.access = {};          // budgetId → 'admin' | 'manage' | 'edit' | 'read'
        this.rights = {};          // id hlavní kapitoly → podrobná práva (my_chapter_rights)
        this.histAccess = {};      // práva k rozpočtům jiných roků (jen pro historii změn)
        this.histRights = {};
        this.histYears = new Set();
        this.lastOpened = null;    // předchozí spuštění aplikace (od té doby jsou „Novinky“)
        this.loadedYear = null;
        this.targetYear = null;    // rok, který se má zobrazit (poslední vyžádané načtení)
        this._loadToken = 0;       // pořadí načtení roku: starší odpověď nepřepíše novější
        this._latestLoad = null;
        this.listeners = [];
        this.channel = null;
        this.lastOwnWrite = 0;
        this.reloadTimer = null;
        this.warning = null;
        this.appSettings = M.normalizeAppSettings(null); // Administrace → Nastavení (migrace 021)
        this.settingsReady = false;
        this.settingsChannel = null;
    }

    SupabaseStore.ConflictError = ConflictError;

    SupabaseStore.prototype = {
        canUndo: false,
        undoLabel: "",

        onChange(fn) { this.listeners.push(fn); },
        _emit(message) { this.listeners.forEach(fn => fn(message)); },

        // ---------------------------------------------------------------- přihlášení
        async init() {
            const { data } = await this.client.auth.getSession();
            if (!data.session) return { signedIn: false };
            await this._afterSignIn(data.session.user);
            return { signedIn: true };
        },

        /** onAuthenticated (nepovinné) se zavolá hned po ověření hesla, ještě před načtením dat. */
        async signIn(email, password, onAuthenticated) {
            const { data, error } = await this.client.auth.signInWithPassword({ email, password });
            if (error) {
                if (/invalid login credentials/i.test(error.message)) throw new Error("Neplatný e-mail nebo heslo.");
                if (/email not confirmed/i.test(error.message)) throw new Error("E-mail účtu není potvrzený. Požádejte administrátora.");
                if (/banned/i.test(error.message)) throw new Error("Účet je zablokovaný. Obraťte se na administrátora.");
                throw friendlyError(error);
            }
            if (onAuthenticated) onAuthenticated();
            await this._afterSignIn(data.user);
        },

        /**
         * Odhlášení. Výchozí jen toto zařízení (scope local); everywhere = ze všech zařízení (Supabase zruší
         * všechna přihlášení účtu, databáze ostatním zařízením hned přestane dávat data – migrace 057).
         */
        async signOut(everywhere) {
            if (everywhere && this.user) {
                await this.client.rpc("push_unsubscribe_all").then(() => {}, () => {}); // bez migrace 057 chybí – nevadí
                const { error } = await this.client.auth.signOut({ scope: "global" });
                if (error && !/session.*(not.*found|missing)|not.*logged/i.test(error.message || "")) throw friendlyError(error);
            }
            if (this.channel) await this.client.removeChannel(this.channel);
            this.channel = null;
            if (this.settingsChannel) await this.client.removeChannel(this.settingsChannel);
            this.settingsChannel = null;
            await this.client.auth.signOut({ scope: "local" });
            this.user = null;
            this.state = M.createState();
        },

        /** Moje přihlášená zařízení [{ id, created_at, last_active, user_agent, current }], null = migrace 057 chybí. */
        async mySessions() {
            const { data, error } = await this.client.rpc("my_sessions");
            if (error) {
                if (isMissingFn(error)) return null;
                throw friendlyError(error);
            }
            return data || [];
        },

        /** 'ok' | 'revoked' (přihlášení zrušené odhlášením všude) | 'blocked'; při chybě spojení 'ok'. */
        async sessionStatus() {
            if (!this.user) return "ok";
            const { data, error } = await this.client.rpc("session_status");
            if (error) return "ok"; // bez spojení nebo bez migrace 057 nic nedělat
            return data || "ok";
        },

        /** Administrátor odhlásí uživatele ze všech zařízení; vrací počet zrušených přihlášení. */
        async adminSignOutUser(userId) {
            const { data, error } = await this.client.rpc("admin_sign_out_user", { p_user: userId });
            if (error) {
                if (isMissingFn(error)) throw new Error("Odhlášení všude potřebuje v databázi migraci 057_prihlasena_zarizeni.sql.");
                throw friendlyError(error);
            }
            return Number(data) || 0;
        },

        /** Pošle odkaz na obnovu hesla (Supabase Auth přes nastavený SMTP); po kliknutí se aplikace otevře s volbou nového hesla. */
        async requestPasswordReset(email) {
            const redirectTo = location.origin + location.pathname;
            const { error } = await this.client.auth.resetPasswordForEmail(email, { redirectTo });
            if (error) {
                if (/rate limit|too many|seconds/i.test(error.message)) throw new Error("Příliš mnoho pokusů. Zkuste to za chvíli.");
                throw new Error(error.message);
            }
        },

        /** Změna vlastního hesla; currentPassword (je-li zadané) se nejdřív ověří přihlášením. */
        async changePassword(password, currentPassword) {
            if (currentPassword !== undefined) {
                const { error } = await this.client.auth.signInWithPassword({ email: this.user.email, password: currentPassword });
                if (error) throw new Error(/invalid login credentials/i.test(error.message) ? "Současné heslo není správné." : friendlyError(error).message);
            }
            const { error } = await this.client.auth.updateUser({ password });
            if (error) {
                if (/different from the old/i.test(error.message)) throw new Error("Nové heslo musí být jiné než dosavadní.");
                if (/should be at least|weak|characters/i.test(error.message)) throw new Error("Heslo je příliš slabé (alespoň 8 znaků, podle nastavení i písmena a číslice).");
                throw new Error(error.message);
            }
            await this.client.rpc("password_changed"); // bez migrace 017 funkce chybí – nevadí
            if (this.user) this.user.mustChangePassword = false;
        },

        async _afterSignIn(authUser) {
            this.user = { id: authUser.id, email: authUser.email, isAdmin: false, roleNames: [] };
            await Promise.all([this._loadMe(), this._loadYears(), this.loadAppSettings()]);
            // adresa serverové funkce pro odesílání upozornění (migrace 038; databáze ji jinak nezná)
            if (this.user.isAdmin) {
                const endpoint = String(this.config.supabaseUrl || "").replace(/\/+$/, "") + "/functions/v1/notify-send";
                this.client.rpc("notify_register", { p_endpoint: endpoint }).then(() => {}, () => {});
            }
            // čas předchozího spuštění (bez migrace 015 funkce chybí – historie pak není)
            const opened = await this.client.rpc("app_opened");
            this.historyReady = !opened.error;
            this.lastOpened = opened.error ? null : opened.data;
            this._subscribe();
        },

        /** Načte role přihlášeného uživatele (administrátor je může kdykoli změnit). */
        async _loadMe() {
            // vše nezávislé najednou (dřív dotaz po dotazu – po každém uložení i při spuštění se čekalo na ~10 odpovědí za sebou)
            const ok = r => (r && !r.error ? r.data : null);
            const [admin, mine, roles, own, years, hue, mgr] = await Promise.all([
                this._q(this.client.rpc("is_admin")),
                this._q(this.client.from("user_roles").select("role_id").eq("user_id", this.user.id)),
                this._q(this.client.from("roles").select("id, name, position").order("position")),
                this.client.from("app_users").select("display_name, must_change_password, blocked_at, theme, prefs, notify").eq("user_id", this.user.id).maybeSingle(),
                this.client.rpc("can_manage_years"),     // právo Správa roků (migrace 020; bez ní jen administrátor)
                this.client.rpc("can_color_chapters"),   // právo Barvy kapitol (migrace 047; bez ní barvu nemění nikdo)
                this.client.rpc("is_budget_manager"),    // správce rozpočtu smí zakládat rozpočty a roky (migrace 028)
                this._loadUserNames()
            ]);
            const ids = new Set(mine.map(r => r.role_id));
            this.user.isAdmin = admin === true;
            if (own && !own.error) {
                const d = own.data || {};
                this.user.displayName = String(d.display_name || "").trim();
                this.user.mustChangePassword = !!d.must_change_password;
                this.user.blocked = !!d.blocked_at;
                this.user.themeReady = true;
                this.user.theme = d.theme || null;
                this.user.prefsReady = true;
                this.user.prefs = d.prefs || {};
                this.user.notifyReady = true;
                this.user.notify = d.notify || {};
            } else {
                await this._loadMeColumns(); // starší databáze bez některého sloupce: po jednom
            }
            if (this.user.displayName) this.userNames.set(this.user.id, this.user.displayName);
            this.user.canManageYears = this.user.isAdmin || ok(years) === true;
            this.user.canColorChapters = ok(hue) === true;
            this.user.isBudgetManager = !this.user.isAdmin && ok(mgr) === true;
            this.user.roleNames = roles.filter(r => ids.has(r.id)).map(r => r.name);
        },

        /** Údaje účtu po jednotlivých sloupcích (databáze bez migrací 017, 022, 023 nebo 037). */
        async _loadMeColumns() {
            const col = c => this.client.from("app_users").select(c).eq("user_id", this.user.id).maybeSingle();
            const [own, me, look, own2, nt] = await Promise.all([col("display_name"), col("must_change_password, blocked_at"), col("theme"), col("prefs"), col("notify")]);
            this.user.displayName = !own.error && own.data ? String(own.data.display_name || "").trim() : "";
            this.user.mustChangePassword = !me.error && !!(me.data && me.data.must_change_password);
            this.user.blocked = !me.error && !!(me.data && me.data.blocked_at);
            this.user.themeReady = !look.error;
            this.user.theme = !look.error && look.data ? look.data.theme || null : null;
            this.user.prefsReady = !own2.error;
            this.user.prefs = !own2.error && own2.data ? own2.data.prefs || {} : null;
            this.user.notifyReady = !nt.error;
            this.user.notify = !nt.error && nt.data ? nt.data.notify || {} : {};
        },

        /** Zobrazovaná jména všech uživatelů (migrace 018; bez ní jen vlastní). */
        async _loadUserNames() {
            const names = new Map();
            const r = await this.client.rpc("user_names");
            if (!r.error) (r.data || []).forEach(u => { if (u.display_name) names.set(u.user_id, u.display_name); });
            if (this.user && this.user.displayName) names.set(this.user.id, this.user.displayName);
            this.userNames = names;
        },
        /** Uloží motiv k účtu přihlášeného uživatele (null = výchozí motiv administrátora). */
        async setMyTheme(theme) {
            if (!this.user || !this.user.themeReady) return;
            await this._rpc("set_my_theme", { p_theme: theme || null });
            this.user.theme = theme || null;
        },
        /** Uloží osobní nastavení k účtu přihlášeného uživatele (celý objekt). */
        async savePrefs(prefs) {
            if (!this.user || !this.user.prefsReady) return;
            await this._rpc("set_my_prefs", { p_prefs: prefs });
            this.user.prefs = prefs;
        },
        /** Uloží nastavení upozornění přihlášeného uživatele (celý objekt). */
        async saveNotify(notify) {
            if (!this.user || !this.user.notifyReady) return;
            const { error } = await this.client.rpc("set_my_notify", { p_notify: notify }); // bez načítání dat znovu
            if (error) throw friendlyError(error);
            this.user.notify = notify;
        },
        // ---------------------------------------------------------------- push oznámení (migrace 039)
        /** Veřejný klíč VAPID (vytvoří ho serverová funkce), nebo null; undefined = bez migrace 039. */
        async pushPublicKey() {
            const { data, error } = await this.client.rpc("push_public_key");
            return error ? undefined : data || null;
        },
        async pushSubscribe(sub, device) {
            const j = sub.toJSON();
            const { error } = await this.client.rpc("push_subscribe", {
                p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_device: device || ""
            });
            if (error) throw friendlyError(error);
        },
        async pushUnsubscribe(endpoint) {
            const { error } = await this.client.rpc("push_unsubscribe", { p_endpoint: endpoint });
            if (error) throw friendlyError(error);
        },
        /** { devices, thisDevice } */
        async pushStatus(endpoint) {
            const { data, error } = await this.client.rpc("push_status", { p_endpoint: endpoint || null });
            if (error || !data || !data.length) return { devices: 0, thisDevice: false };
            return { devices: data[0].devices, thisDevice: data[0].this_device };
        },
        /** Pošle zkušební upozornění sobě (do minuty, migrace 038). */
        async sendTestNotify(channel) {
            const { error } = await this.client.rpc("notify_test", { p_channel: channel });
            if (error) throw friendlyError(error);
        },
        /** Stav odesílání upozornění pro administrátora (migrace 041); null, když migrace chybí. */
        async notifyStatus() {
            const { data, error } = await this.client.rpc("notify_status");
            if (error) {
                if (error.code === "PGRST202" || /notify_status/.test(error.message || "")) return null;
                throw friendlyError(error);
            }
            return data;
        },
        /** Znovu poslat neodeslané zprávy; vrací jejich počet. */
        async notifyRetry() {
            const { data, error } = await this.client.rpc("notify_retry");
            if (error) throw friendlyError(error);
            return data || 0;
        },
        /** Skryje dosavadní chyby a zahodí neodeslané zprávy (migrace 042, 043); vrací počet zahozených. */
        async notifyClearErrors() {
            const { data, error } = await this.client.rpc("notify_clear_errors");
            if (error) throw friendlyError(error);
            return data || 0;
        },
        /** Spustí kontrolu konzistence dat hned (migrace 054); vrací { at, count, new_count }. */
        async integrityRun() {
            const { data, error } = await this.client.rpc("integrity_run");
            if (error) throw friendlyError(error);
            return data || { count: 0 };
        },
        /** Jméno uživatele pro výpisy, nebo "" (pak se použije e-mail). */
        userName(userId) { return (userId && this.userNames && this.userNames.get(userId)) || ""; },

        // ---------------------------------------------------------------- oprávnění
        isAdmin() { return !!(this.user && this.user.isAdmin); },
        /** Přejmenovat, smazat, uzavřít a odemknout rok smí admin a role s právem Správa roků. */
        canCreateBudgets() { return !!(this.user && (this.user.isAdmin || this.user.isBudgetManager)); },
        canManageYears() { return !!(this.user && (this.user.isAdmin || this.user.canManageYears)); },
        /** Barvu kapitol mění administrátor a role s právem Barvy kapitol (migrace 047). */
        canColorChapters() { return !!(this.user && this.user.canColorChapters); },
        isBudgetLocked(budget) { return M.isBudgetLocked(this.state, budget); },
        canEdit(budget) {
            if (!budget || this.isBudgetLocked(budget)) return false;
            const a = this._accessOf(budget.id);
            return this.isAdmin() || a === "edit" || a === "manage";
        },
        /** Správce rozpočtu (nebo admin) smí v rozpočtu vše: hlavní kapitoly, příjmy, vyčerpáno, pořadí částek. */
        canManageBudget(budget) {
            if (!budget || this.isBudgetLocked(budget)) return false;
            return this._manages(budget);
        },
        /** Spravuje rozpočet (admin nebo správce rozpočtu), i v uzavřeném roce – např. pro kopii do jiného roku. */
        managesBudget(budget) { return !!budget && this._manages(budget); },
        _manages(budget) { return this.isAdmin() || this._accessOf(budget.id) === "manage"; },
        /**
         * Podrobná práva ke kapitole podle její hlavní kapitoly (rootId):
         * { allocated, spent, extra, note, structure, columns, spending, hidden: Set }. Hlídá je i databáze.
         */
        chapterRights(budget, rootId) {
            const rights = this._chapterRights(budget, rootId);
            return this.isBudgetLocked(budget) ? M.readOnlyRights(rights) : rights;
        },
        _chapterRights(budget, rootId) {
            // administrátor smí vše; správce rozpočtu podle podrobných práv (migrace 029, bez nastavení vše)
            if (budget && this.isAdmin()) return M.FULL_RIGHTS;
            const r = this.rights[rootId] || this.histRights[rootId];
            if (!r) return budget && this._manages(budget) ? M.FULL_RIGHTS : M.NO_RIGHTS;
            return {
                allocated: !!r.allocated, spent: !!r.spent, extra: !!r.extra, note: !!r.note,
                structure: !!r.structure, columns: !!r.columns, finalize: r.finalize === true,
                spending: M.SPENDING_LEVELS.indexOf(r.spending) >= 0 ? r.spending : "none",
                hidden: new Set(r.hidden || [])
            };
        },
        _accessOf(budgetId) { return this.access[budgetId] || this.histAccess[budgetId]; },
        roleLabel(budget) {
            if (this.isAdmin()) return "administrátor";
            const r = budget && this.access[budget.id];
            return r === "manage" ? "správce rozpočtu" : r === "edit" ? "úpravy (podle kapitol)" : r === "read" ? "jen čtení" : "bez přístupu";
        },

        // ---------------------------------------------------------------- načítání
        async _q(promise) {
            const { data, error } = await promise;
            if (error) throw friendlyError(error);
            return data;
        },

        async _loadYears() {
            // locked_at = uzavřený rok (migrace 020; bez ní sloupec chybí a žádný rok uzavřený není)
            const res = await this.client.from("years").select("year, locked_at").order("year");
            const years = res.error ? await this._q(this.client.from("years").select("year").order("year")) : res.data;
            const keep = new Map(this.state.years.map(y => [y.year, y]));
            this.state.years = years.map(r => {
                const y = keep.get(r.year) || { year: r.year, budgets: [] };
                if (r.locked_at) y.locked = true; else delete y.locked;
                return y;
            });
        },

        /**
         * Cíl odkazu podle id rozpočtu (migrace 045): { status: "ok", year, code } | { status: "denied" } | { status: "missing" }.
         * Bez migrace 045 (funkce chybí) jen podle toho, co databáze uživateli vydá: nenalezený = „missing“.
         */
        async linkTarget(budgetId) {
            if (!/^[0-9a-f-]{36}$/i.test(String(budgetId))) return { status: "missing" };
            const r = await this.client.rpc("link_target", { p_budget: budgetId });
            if (!r.error && r.data && r.data.status) return r.data;
            const rows = await this._q(this.client.from("budgets").select("year, code").eq("id", budgetId));
            return rows.length ? { status: "ok", year: rows[0].year, code: rows[0].code } : { status: "missing" };
        },

        /**
         * Načte rozpočty, kapitoly a položky jednoho roku (jen ty, ke kterým má uživatel přístup).
         * Platí vždy poslední vyžádané načtení: když mezitím začalo novější (přepnutí roku, obnova po
         * zápisu), starší odpověď se zahodí a volající počká na to novější.
         */
        loadYear(year) {
            if (year === null || year === undefined) return Promise.resolve();
            year = Number(year);
            this.targetYear = year;
            const token = ++this._loadToken;
            const p = this._loadYearNow(year, token);
            this._latestLoad = p;
            const settle = () => (this._latestLoad && this._latestLoad !== p ? this._latestLoad.then(settle, settle) : undefined);
            return p.then(settle, e => { if (this._latestLoad !== p) return settle(); throw e; });
        },

        async _loadYearNow(year, token) {
            const budgets = await this._q(this.client.from("budgets").select("id, year, code, name, position, created_at").eq("year", year).order("position").order("created_at"));
            const ids = budgets.map(b => b.id);
            let chapters = [], items = [], access = [], columns = [], rights = [], spending = [];
            if (ids.length) {
                [chapters, items, access, columns, rights, spending] = await Promise.all([
                    this._q(this.client.from("chapters").select("*").in("budget_id", ids).order("position")),
                    this._q(this.client.from("items").select("*").in("budget_id", ids).order("position")),
                    this._q(this.client.rpc("my_budget_access", { p_year: year })),
                    this._q(this.client.from("chapter_columns").select("id, chapter_id, budget_id, name, type, position, width").in("budget_id", ids).order("position")),
                    // bez migrace 009 funkce chybí: role s právem úprav pak nic nemění (databáze by to stejně nedovolila jinak než dřív)
                    this._q(this.client.rpc("my_chapter_rights", { p_year: year }).then(r => r.error ? { data: [], error: null } : r)),
                    // rozpad čerpání po zdrojích vydá databáze jen tomu, kdo ho smí vidět (bez migrace 012 tabulka chybí)
                    this._q(this.client.from("item_spending").select("item_id, source_id, amount").in("budget_id", ids).then(r => r.error ? { data: [], error: null } : r))
                ]);
            }
            if (token !== this._loadToken) return; // mezitím začalo novější načtení
            this.access = {};
            (access || []).forEach(a => { this.access[a.budget_id] = a.access; });
            this.rights = {};
            (rights || []).forEach(r => { this.rights[r.chapter_id] = r; });

            const byId = new Map();
            const built = budgets.map(b => ({
                id: b.id, code: b.code, name: b.name, expense: [], income: []
            }));
            const budgetById = new Map(built.map(b => [b.id, b]));
            const slotOf = attachSlots(chapters, items);
            chapters.forEach(r => byId.set(r.id, Object.assign(toChapter(r), { _row: r }, slotOf.has(r.id) ? { at: slotOf.get(r.id) } : {})));
            chapters.forEach(r => {
                const ch = byId.get(r.id);
                const parent = r.parent_id ? byId.get(r.parent_id) : null;
                if (parent) parent.children.push(ch);
                else if (!r.parent_id) budgetById.get(r.budget_id)[r.kind === "income" ? "income" : "expense"].push(ch);
            });
            items.forEach(r => { const ch = byId.get(r.chapter_id); if (ch) ch.items.push(toItem(r)); });
            (columns || []).forEach(c => { const ch = byId.get(c.chapter_id); if (ch) ch.columns.push(c.width ? { id: c.id, name: c.name, type: c.type, width: c.width } : { id: c.id, name: c.name, type: c.type }); });
            byId.forEach(ch => { delete ch._row; });
            // čerpání po zdrojích: u výdajových položek, kde ho uživatel smí vidět (jinak sources chybí = neznámé)
            const bySource = new Map();
            (spending || []).forEach(r => {
                if (!bySource.has(r.item_id)) bySource.set(r.item_id, {});
                bySource.get(r.item_id)[r.source_id] = Number(r.amount) || 0;
            });
            built.forEach(b => M.walkChapters(b, (ch, info) => {
                const see = info.kind === M.KIND.EXPENSE && M.canViewSpending(this.chapterRights(b, info.root.id));
                ch.items.forEach(it => { if (see) it.sources = bySource.get(it.id) || {}; else delete it.sources; });
            }));

            let y = M.getYear(this.state, year);
            if (!y) {
                y = { year, budgets: [] };
                this.state.years.push(y);
                this.state.years.sort((a, b) => a.year - b.year);
            }
            y.budgets = built;
            this.loadedYear = year;
        },

        /**
         * Rozpočty roku jen pro čtení (přehled celého roku, srovnání s minulým rokem) – nemění načtený rok.
         * Databáze (RLS) vydá jen rozpočty, ke kterým má uživatel přístup. Vrací strom kapitol s položkami.
         */
        async yearBudgets(year, opts) {
            year = Number(year);
            const full = !!(opts && opts.full); // i poznámky a vlastní sloupce (hledání napříč rozpočty)
            if (year === this.loadedYear) return (M.getYear(this.state, year) || { budgets: [] }).budgets;
            const budgets = await this._q(this.client.from("budgets").select("id, year, code, name, position, created_at").eq("year", year).order("position").order("created_at"));
            const ids = budgets.map(b => b.id);
            if (!ids.length) return [];
            const [chapters, items] = await Promise.all([
                this._q(this.client.from("chapters").select("id, budget_id, parent_id, kind, name, position").in("budget_id", ids).order("position")),
                this._q(this.client.from("items").select("id, chapter_id, name, allocated, spent, position" + (full ? ", note, extra" : "")).in("budget_id", ids).order("position")),
                // práva ke kapitolám toho roku: skryté sloupce se ve výsledcích hledání neukážou
                full && !this.histYears.has(year) ? this._loadRightsOf(year) : null
            ]);
            const built = budgets.map(b => ({ id: b.id, code: b.code, name: b.name, expense: [], income: [] }));
            const budgetById = new Map(built.map(b => [b.id, b]));
            const slotOf = attachSlots(chapters, items);
            const byId = new Map(chapters.map(r => [r.id, Object.assign({ id: r.id, name: r.name, items: [], children: [], columns: [] },
                slotOf.has(r.id) ? { at: slotOf.get(r.id) } : {})]));
            chapters.forEach(r => {
                const ch = byId.get(r.id);
                const parent = r.parent_id ? byId.get(r.parent_id) : null;
                if (parent) parent.children.push(ch);
                else if (!r.parent_id && budgetById.has(r.budget_id)) budgetById.get(r.budget_id)[r.kind === "income" ? "income" : "expense"].push(ch);
            });
            items.forEach(r => {
                const ch = byId.get(r.chapter_id);
                if (ch) ch.items.push(Object.assign({ id: r.id, name: r.name, allocated: Number(r.allocated) || 0, spent: Number(r.spent) || 0 },
                    full ? { note: r.note || "", extra: Object.assign({}, r.extra || {}) } : {}));
            });
            return built;
        },

        async refresh() {
            this.histAccess = {}; this.histRights = {}; this.histYears = new Set();
            await Promise.all([this.loadAppSettings(), this._loadMe(), this._loadYears()]);
            const year = this.targetYear !== null ? this.targetYear : this.loadedYear;
            if (year !== null) await this.loadYear(year);
        },

        /**
         * Po vlastním zápisu dat roku: dočte jen data roku (nastavení, účet ani seznam roků se zápisem
         * položky nebo kapitoly nemění) a pak aplikaci překreslí. Běží na pozadí, okno už je zavřené.
         */
        _reloadData() {
            const year = this.targetYear !== null ? this.targetYear : this.loadedYear;
            if (year === null) return Promise.resolve();
            this.lastOwnWrite = Date.now();
            const p = this.loadYear(year).then(() => {
                this.lastOwnWrite = Date.now();
                if (this._dataReload === p) this._dataReload = null;
                this._emit(null);
            }, () => { if (this._dataReload === p) this._dataReload = null; /* další pokus při příští změně */ });
            this._dataReload = p;
            return p;
        },

        // ---------------------------------------------------------------- realtime
        _subscribe() {
            if (this.channel) return;
            const onChange = () => {
                clearTimeout(this.reloadTimer);
                this.reloadTimer = setTimeout(async () => {
                    try {
                        // ozvěna vlastního zápisu: data roku se právě načítají nebo načetla, stačí je dočíst
                        // (kdyby se mezitím změnilo i něco cizího, načte se tím také)
                        if (Date.now() - this.lastOwnWrite < 3000) {
                            if (!this._dataReload) await this._reloadData();
                            return;
                        }
                        await this.refresh();
                        this._emit("Data aktualizována – změny od jiného uživatele.");
                    } catch (e) { /* další pokus při příští změně */ }
                }, 400);
            };
            this.channel = this.client.channel("rozpocet-zmeny");
            ["items", "item_spending", "chapters", "budgets", "chapter_columns", "years", "roles", "role_permissions", "user_roles", "role_chapter_rights"].forEach(table => {
                this.channel.on("postgres_changes", { event: "*", schema: "public", table }, onChange);
            });
            this.channel.subscribe();
            // nastavení aplikace má vlastní kanál: bez migrace 021 tabulka chybí a nesmí shodit ten hlavní
            if (this.settingsReady && !this.settingsChannel) {
                this.settingsChannel = this.client.channel("rozpocet-nastaveni")
                    .on("postgres_changes", { event: "*", schema: "public", table: "app_settings" }, async () => {
                        try {
                            await this.loadAppSettings();
                            const own = Date.now() - this.lastOwnWrite < 3000;
                            this._emit(own ? null : "Nastavení aplikace bylo změněno.");
                        } catch (e) { /* další pokus při příští změně */ }
                    });
                this.settingsChannel.subscribe();
            }
            // pojistka, kdyby se spojení přerušilo (telefon v kapse, uspaný počítač)
            document.addEventListener("visibilitychange", () => { if (!document.hidden) onChange(); });
        },

        /** Zavolá databázovou funkci a po úspěchu znovu načte aktuální rok. */
        async _rpc(name, args) {
            this.lastOwnWrite = Date.now();
            const { data, error } = await this.client.rpc(name, args);
            if (error) throw friendlyError(error);
            await this.refresh();
            this.lastOwnWrite = Date.now();
            return data;
        },

        /**
         * Zápis dat roku (položky, kapitoly): po potvrzení databáze promítne změnu hned do načtených dat
         * (apply = stejná operace modelu nad aktuálním rozpočtem, s řádkem, který databáze vrátila), takže
         * okno se zavře a tabulka i součty se překreslí bez čekání. Zbytek dat se dočte na pozadí
         * (_reloadData) a případné rozdíly srovná. Kontroly i souběžné úpravy dál hlídá databáze.
         */
        async _rpcData(name, args, b, apply, noReload) {
            this.lastOwnWrite = Date.now();
            const { data, error } = await this.client.rpc(name, args);
            if (error) throw friendlyError(error);
            this.lastOwnWrite = Date.now();
            const live = b && this._liveBudget(b.id);
            if (live && apply) {
                const before = recordSignatures(live);
                try {
                    apply(live, data);
                    bumpChangedVersions(live, before);
                } catch (e) { /* data srovná načtení na pozadí */ }
            }
            if (!noReload) this._reloadData();
            return data;
        },

        /** Rozpočet s daným id v načtených datech (po obnově na pozadí je to jiný objekt než dřív). */
        _liveBudget(id) {
            for (const y of this.state.years) {
                const b = (y.budgets || []).find(x => x.id === id);
                if (b) return b;
            }
            return null;
        },

        async _write(promise) {
            this.lastOwnWrite = Date.now();
            await this._q(promise);
            await this.refresh();
            this.lastOwnWrite = Date.now();
        },

        async _fetchItem(id) {
            const row = await this._q(this.client.from("items").select("*").eq("id", id).maybeSingle());
            if (!row) return null;
            const it = toItem(row);
            const rows = await this.client.from("item_spending").select("source_id, amount").eq("item_id", id);
            if (!rows.error) {
                it.sources = {};
                (rows.data || []).forEach(r => { it.sources[r.source_id] = Number(r.amount) || 0; });
            }
            return it;
        },

        async _fetchChapter(id) {
            const row = await this._q(this.client.from("chapters").select("*").eq("id", id).maybeSingle());
            return row ? toChapter(row) : null;
        },

        /** Při konfliktu doplní aktuální stav záznamu z databáze. */
        async _withConflict(kind, id, fn) {
            try {
                return await fn();
            } catch (e) {
                if (e instanceof ConflictError) {
                    const current = kind === "item" ? await this._fetchItem(id) : await this._fetchChapter(id);
                    await this.refresh();
                    throw new ConflictError(current ? (kind === "item" ? "Položku" : "Kapitolu") + " mezitím upravil jiný uživatel."
                        : (kind === "item" ? "Položku" : "Kapitolu") + " mezitím smazal jiný uživatel.", current);
                }
                throw e;
            }
        },

        // ---------------------------------------------------------------- roky a rozpočty (administrátor)
        /**
         * opts: resetAllocated (vynulovat naplánované částky), codes (kódy rozpočtů ke zkopírování, chybí = všechny),
         * structure (false = jen prázdné rozpočty). Výběr a strukturu umí databáze od migrace 021.
         */
        async addYear(year, copyFrom, opts) {
            opts = opts || {};
            const args = {
                p_year: Number(year),
                p_source: copyFrom === null || copyFrom === undefined || copyFrom === "" ? null : Number(copyFrom),
                p_reset_allocated: !!opts.resetAllocated
            };
            if (Array.isArray(opts.codes)) args.p_codes = opts.codes;
            if (opts.structure === false) args.p_structure = false;
            try {
                await this._rpc("create_year", args);
            } catch (e) {
                if (("p_codes" in args || "p_structure" in args) && /create_year|function/i.test(e.message || ""))
                    throw new Error("Výběr rozpočtů a kopie bez struktury potřebují v databázi migraci 021_nastaveni_aplikace.sql.");
                throw e;
            }
        },
        /** Kódy (skryté) a názvy rozpočtů roku (pro výběr při založení nového roku). */
        async listYearBudgets(year) {
            return this._q(this.client.from("budgets").select("code, name, position, created_at").eq("year", Number(year))
                .order("position").order("created_at"));
        },
        async deleteYear(year) {
            year = Number(year);
            const loaded = this.loadedYear, target = this.targetYear;
            if (loaded === year) this.loadedYear = null;
            if (target === year) this.targetYear = null;
            try {
                // funkce delete_year (migrace 020) smí i role se Správou roků; bez ní přímé smazání (admin)
                const r = await this.client.rpc("delete_year", { p_year: year });
                if (r.error && r.error.code === "PGRST202") await this._write(this.client.from("years").delete().eq("year", year));
                else if (r.error) throw friendlyError(r.error);
                else { this.lastOwnWrite = Date.now(); await this.refresh(); }
            } catch (e) {
                this.loadedYear = loaded; this.targetYear = target;
                throw e;
            }
            if (M.getYear(this.state, year)) {
                this.loadedYear = loaded; this.targetYear = target;
                throw new Error("Rok se nepodařilo smazat (nemáte oprávnění Správa roků).");
            }
        },
        async renameYear(year, newYear) {
            year = Number(year); newYear = Number(newYear);
            const loaded = this.loadedYear, target = this.targetYear;
            if (loaded === year) this.loadedYear = newYear;
            if (target === year) this.targetYear = newYear;
            try {
                await this._rpc("rename_year", { p_old: year, p_new: newYear });
            } catch (e) {
                this.loadedYear = loaded; this.targetYear = target;
                throw e;
            }
        },
        async setYearLocked(year, locked) {
            await this._rpc("set_year_locked", { p_year: Number(year), p_locked: !!locked });
        },
        /** code prázdný = skrytý kód vygeneruje aplikace (jedinečnost hlídá databáze; od migrace 026 umí kód doplnit i sama). */
        async addBudget(year, code, name, starter) {
            code = String(code || "").trim().toUpperCase() || M.newBudgetCode(this.state);
            if (!/^[A-Z0-9_]{1,20}$/.test(code)) throw new Error("Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).");
            name = String(name || "").trim();
            if (!name) throw new Error("Zadejte název rozpočtu.");
            this.lastOwnWrite = Date.now();
            // bez vrácení řádku: správci ho zpřístupní až trigger (migrace 028), id se dočte zvlášť
            await this._q(this.client.from("budgets").insert({ year: Number(year), code, name }));
            const row = await this._q(this.client.from("budgets").select("id").eq("year", Number(year)).eq("code", code).single());
            if (starter) {
                await this._q(this.client.rpc("add_chapter", { p_budget: row.id, p_kind: "expense", p_parent: null, p_name: "Výdaje" }));
                await this._q(this.client.rpc("add_chapter", { p_budget: row.id, p_kind: "income", p_parent: null, p_name: "Zdroje" }));
            }
            await this.refresh();
            return code;
        },
        async moveBudget(year, code, index) {
            const b = M.getBudget(this.state, year, code);
            if (!b) return;
            // index je pořadí mezi rozpočty, které uživatel vidí (správce nemusí vidět všechny) – databáze
            // dostane souseda, před kterého rozpočet patří (migrace 027); starší databáze jen index
            const others = M.getYear(this.state, year).budgets.filter(x => x !== b);
            const before = others[Math.max(0, Math.min(Number(index) || 0, others.length))] || null;
            try {
                await this._rpc("move_budget_before", { p_budget: b.id, p_before: before ? before.id : null });
            } catch (e) {
                if (!/move_budget_before|function/i.test(e.message || "")) throw e;
                await this._rpc("move_budget", { p_budget: b.id, p_index: index });
            }
        },
        async renameBudget(year, code, name, newCode) {
            const b = M.getBudget(this.state, year, code);
            if (!b) throw new Error("Rozpočet mezitím smazal jiný uživatel.");
            if (!String(name || "").trim()) throw new Error("Zadejte název rozpočtu.");
            // stejná kontrola kódu a jmen jako lokálně (hláška hned, rozhoduje databáze)
            const next = M.renameBudget(M.deepClone(this.state), year, code, name, newCode);
            await this._write(this.client.from("budgets").update({ code: next, name: String(name || "").trim() || next }).eq("id", b.id));
            return next;
        },
        /** newCode prázdný = kód určí databáze (migrace 026). Vrací kód kopie. */
        async duplicateBudget(year, code, targetYear, newCode, newName, amounts) {
            const b = M.getBudget(this.state, year, code);
            if (!b) throw new Error("Rozpočet mezitím smazal jiný uživatel.");
            newCode = String(newCode || "").trim().toUpperCase();
            if (newCode && !/^[A-Z0-9_]{1,20}$/.test(newCode)) throw new Error("Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).");
            let id;
            try {
                id = await this._rpc("duplicate_budget", {
                    p_budget: b.id, p_year: Number(targetYear), p_code: newCode || null,
                    p_name: String(newName || "").trim() || b.name, p_amounts: amounts || "allocated"
                });
            } catch (e) {
                if (!newCode && /Kód rozpočtu smí/.test(e.message || ""))
                    throw new Error("Kopie rozpočtu bez kódu potřebuje v databázi migraci 026_skryty_kod_rozpoctu.sql.");
                throw e;
            }
            const row = await this._q(this.client.from("budgets").select("code").eq("id", id).single());
            return row.code;
        },
        async deleteBudget(year, code) {
            const b = M.getBudget(this.state, year, code);
            await this._write(this.client.from("budgets").delete().eq("id", b.id));
        },

        /**
         * Ověří operaci nanečisto na kopii načteného rozpočtu (stejná pravidla jako model: čerpání,
         * naplánováno ≤ příjmy, …), aby uživatel dostal hlášku hned. Rozhoduje ale databáze.
         */
        _dry(b, fn) {
            if (b) fn(M.deepClone(b));
        },

        /**
         * Pořadí, které po operaci fn (nanečisto na kopii) bude mít položka nebo podkapitola id mezi položkami
         * a podkapitolami své kapitoly – to databáze dostane jako p_index (společné pořadí, migrace 036).
         * Hlavní kapitola: pořadí mezi hlavními kapitolami. fn může vrátit id nového záznamu.
         */
        _placed(b, id, fn) {
            const c = M.deepClone(b);
            const made = fn(c);
            const key = id || (made && made.id);
            const pos = M.entryPos(c, key);
            if (pos) return pos.index;
            const f = M.findChapter(c, key);
            return f ? f.index : null;
        },

        // ---------------------------------------------------------------- kapitoly
        async addChapter(b, kind, parentId, data) {
            await this._rpcData("add_chapter", {
                p_budget: b.id, p_kind: kind || null, p_parent: parentId || null, p_name: data.name
            }, b, (live, row) => stamp(M.addChapter(live, kind, parentId, data), row));
        },
        async updateChapter(b, id, data, version) {
            if (data.name !== undefined) {
                await this._withConflict("chapter", id, () => this._rpcData("update_chapter", {
                    p_chapter: id, p_version: version, p_name: data.name
                }, b, (live, row) => stamp(M.updateChapter(live, id, { name: data.name }), row)));
            }
            if (data.hue !== undefined) {
                await this._rpcData("set_chapter_hue", { p_chapter: id, p_hue: M.normalizeHue(data.hue) },
                    b, (live, row) => stamp(M.updateChapter(live, id, { hue: data.hue }), row));
            }
        },
        async deleteChapter(b, id, version) {
            this._dry(b, c => M.deleteChapter(c, id));
            await this._withConflict("chapter", id, () => this._rpcData("delete_chapter", { p_chapter: id, p_version: version },
                b, live => M.deleteChapter(live, id)));
        },
        async shiftChapter(b, id, delta) {
            const f = M.findChapter(b, id);
            if (!f) return;
            const c = M.deepClone(b);
            if (!M.shiftChapter(c, id, delta)) return;
            await this._rpcData("move_chapter", {
                p_chapter: id, p_version: null, p_parent: f.parent ? f.parent.id : null, p_kind: f.kind,
                p_index: this._placed(b, id, x => M.shiftChapter(x, id, delta))
            }, b, live => M.shiftChapter(live, id, delta));
        },
        async moveChapter(b, id, target) {
            this._dry(b, c => M.moveChapter(c, id, target));
            const index = target.parentId || typeof target.index === "number"
                ? this._placed(b, id, x => M.moveChapter(x, id, target)) : null;
            await this._rpcData("move_chapter", {
                p_chapter: id, p_version: null, p_parent: target.parentId || null, p_kind: target.kind || null, p_index: index
            }, b, live => M.moveChapter(live, id, target));
        },

        // ---------------------------------------------------------------- položky
        async addItem(b, chapterId, data, position) {
            this._dry(b, c => M.addItem(c, chapterId, data));
            const index = this._placed(b, null, c => M.addItem(c, chapterId, data, position));
            const sources = M.cleanSources(data.sources);
            const withSources = Object.keys(sources).length > 0;
            const args = {
                p_chapter: chapterId, p_index: index, p_name: data.name,
                p_allocated: M.toAmount(data.allocated), p_spent: withSources ? 0 : M.toAmount(data.spent), p_note: data.note || "",
                p_extra: data.extra || {}
            };
            // s čerpáním po zdrojích se položka promítne až po druhém zápisu (save_item), aby nebyla chvíli bez čerpání
            // položka v načtených datech: nová, nebo (kdyby ji mezitím dočetla obnova na pozadí) jen doplněná
            const apply = (live, r) => stamp(M.findItem(live, r.id) ? M.updateItem(live, r.id, data) : M.addItem(live, chapterId, data, position), r);
            // s čerpáním po zdrojích se položka promítne a data dočtou až po druhém zápisu (save_item)
            const row = withSources ? await this._rpcData("add_item", args, null, null, true)
                : await this._rpcData("add_item", args, b, apply);
            // čerpání po zdrojích se uloží hned po založení položky
            if (withSources && row && row.id) {
                await this._rpcData("save_item", {
                    p_item: row.id, p_version: row.version, p_name: row.name, p_allocated: Number(row.allocated) || 0,
                    p_spent: M.toAmount(data.spent), p_note: row.note || "", p_extra: row.extra || {}, p_sources: sources
                }, b, apply);
            }
        },
        /** data.sources (čerpání po zdrojích) = nahradit rozpad; bez něj se rozpad nemění. */
        /** Uzamčení (konečná položka, jen pro čtení) nebo odemčení. */
        async setItemFinal(b, id, final, version) {
            await this._withConflict("item", id, () => this._rpcData("set_item_final", { p_item: id, p_version: version, p_final: !!final },
                b, live => M.setItemFinal(live, id, final)));
        },
        /** Uzamčení kapitoly (vše pod ní jen pro čtení) nebo odemčení. */
        async setChapterFinal(b, id, final, version) {
            await this._withConflict("chapter", id, () => this._rpcData("set_chapter_final", { p_chapter: id, p_version: version, p_final: !!final },
                b, live => M.setChapterFinal(live, id, final)));
        },
        /** Vyrovná alokaci položky na vyčerpáno, rozdíl převede na položku otherId (výdaje: z celého rozpočtu, zdroje: ze stejné kapitoly). */
        async settleItem(b, id, otherId) {
            this._dry(b, c => M.settleItem(c, id, otherId));
            const f = M.findItem(b, id), o = M.findItem(b, otherId);
            await this._rpcData("settle_item", {
                p_item: id, p_version: f ? f.item.version : null, p_other: otherId, p_other_version: o ? o.item.version : null
            }, b, live => M.settleItem(live, id, otherId));
        },
        async updateItem(b, id, data, version) {
            const allocated = M.toAmount(data.allocated), spent = M.toAmount(data.spent);
            if (isNaN(allocated) || isNaN(spent)) throw new Error("Neplatná částka.");
            this._dry(b, c => { if (M.findItem(c, id)) M.updateItem(c, id, data); });
            const args = {
                p_item: id, p_version: version, p_name: data.name, p_allocated: allocated, p_spent: spent,
                p_note: data.note || "", p_extra: data.extra || {}
            };
            const apply = (live, row) => stamp(M.updateItem(live, id, data), row);
            if (data.sources !== undefined) {
                args.p_sources = M.cleanSources(data.sources);
                await this._withConflict("item", id, () => this._rpcData("save_item", args, b, apply));
            } else {
                await this._withConflict("item", id, () => this._rpcData("update_item", args, b, apply));
            }
        },
        // ---------------------------------------------------------------- historie změn (migrace 015)
        get hasHistory() { return !!this.historyReady; },
        /**
         * Záznamy historie od nejnovějšího. opts: { budgetId (jen jeden rozpočet), entityId, since (ISO čas,
         * jen novější), notMine (bez vlastních změn), before (id, od kterého načíst starší), limit }.
         * Záznamy o čerpání po zdrojích vydá databáze jen tomu, kdo smí rozpad vidět; skryté sloupce
         * odfiltruje aplikace (k tomu se dočtou práva i pro rozpočty jiných roků).
         */
        async loadHistory(opts) {
            opts = opts || {};
            const limit = opts.limit || 50;
            let q = this.client.from("change_log")
                .select("id, at, budget_id, user_id, user_label, entity, entity_id, entity_name, entity_number, chapter_id, root_id, kind, action, field, detail, old_value, new_value, budgets(code, year, name)")
                .order("id", { ascending: false }).limit(limit + 1);
            if (opts.budgetId) q = q.eq("budget_id", opts.budgetId);
            if (opts.entityId) q = q.eq("entity_id", opts.entityId);
            if (opts.since) q = q.gt("at", opts.since);
            if (opts.notMine && this.user) q = q.or("user_id.is.null,user_id.neq." + this.user.id);
            if (opts.before) q = q.lt("id", opts.before);
            const { data, error } = await q;
            if (error) {
                if (error.code === "42P01" || error.code === "PGRST205" || /change_log/.test(error.message || "")) {
                    throw new Error("Historie změn zatím není v databázi zapnutá (chybí migrace 015_historie_zmen.sql).");
                }
                throw friendlyError(error);
            }
            const rows = data || [];
            const years = new Set(rows.map(r => r.budgets && r.budgets.year).filter(y => y && y !== this.loadedYear && !this.histYears.has(y)));
            for (const y of years) await this._loadRightsOf(y);
            return { entries: rows.slice(0, limit), more: rows.length > limit };
        },

        /**
         * Záznamy historie potřebné pro graf vývoje čerpání (M.spendingTimeline): u výdajů změny alokováno
         * a vyčerpáno, vznik a smazání položek a smazání kapitol. Od nejstarších, po stránkách.
         */
        async loadSpendingLog(budgetIds) {
            if (!budgetIds || !budgetIds.length) return [];
            const PAGE = 1000;
            const out = [];
            for (let from = 0; ; from += PAGE) {
                const { data, error } = await this.client.from("change_log")
                    .select("id, at, budget_id, entity, entity_id, chapter_id, root_id, action, field, old_value, new_value")
                    .in("budget_id", budgetIds).eq("kind", "expense").in("entity", ["item", "chapter"])
                    .or("field.in.(allocated,spent),action.in.(insert,delete)")
                    .order("id", { ascending: true }).range(from, from + PAGE - 1);
                if (error) throw friendlyError(error);
                out.push(...(data || []));
                if (!data || data.length < PAGE) break;
            }
            return out;
        },

        /**
         * Historie rozpočtu pro stav k datu (M.budgetAsOf, migrace 055): { entries (od nejstaršího, u smazání se zálohou),
         * shift (změna Vyčerpáno zdrojů od okamžiku at), created_at }. at = ISO čas konce zvoleného dne.
         */
        async loadBudgetHistory(budgetId, at) {
            const { data, error } = await this.client.rpc("budget_history_state", { p_budget: budgetId, p_at: at });
            if (error) {
                if (error.code === "PGRST202" || /budget_history_state/.test(error.message || "")) {
                    throw new Error("Stav k datu zatím není v databázi zapnutý (chybí migrace 055_stav_k_datu.sql).");
                }
                throw friendlyError(error);
            }
            return data || { entries: [], shift: {} };
        },

        /** Práva k rozpočtům jiného roku (aby historie skryla, co uživatel v tabulce nevidí). */
        async _loadRightsOf(year) {
            const [access, rights] = await Promise.all([
                this._q(this.client.rpc("my_budget_access", { p_year: year })),
                this._q(this.client.rpc("my_chapter_rights", { p_year: year }).then(r => r.error ? { data: [], error: null } : r))
            ]);
            (access || []).forEach(a => { this.histAccess[a.budget_id] = a.access; });
            (rights || []).forEach(r => { this.histRights[r.chapter_id] = r; });
            this.histYears.add(year);
        },

        /**
         * Zápis tisku / PDF ("print") nebo exportu do Excelu ("xlsx") do historie změn (migrace 044).
         * scope "budget" = jeden rozpočet, "year" = celý rok (záznam ke každému rozpočtu).
         */
        async logExport(budgetIds, format, scope) {
            const { error } = await this.client.rpc("log_export", { p_budgets: budgetIds, p_format: format, p_scope: scope || "budget" });
            if (error) throw friendlyError(error);
        },

        /** Aktivita uživatelů: poslední přihlášení a spuštění aplikace (jen administrátor). */
        async userActivity() {
            return this._q(this.client.rpc("user_activity"));
        },

        async deleteItem(b, id, version) {
            this._dry(b, c => { if (M.findItem(c, id)) M.deleteItem(c, id); });
            await this._withConflict("item", id, () => this._rpcData("delete_item", { p_item: id, p_version: version },
                b, live => M.deleteItem(live, id)));
        },
        async shiftItem(b, id, delta) {
            const f = M.findItem(b, id);
            if (!f) return;
            const c = M.deepClone(b);
            if (!M.shiftItem(c, id, delta)) return;
            await this._rpcData("move_item", {
                p_item: id, p_version: null, p_target: f.chapter.id, p_index: this._placed(b, id, x => M.shiftItem(x, id, delta))
            }, b, live => M.shiftItem(live, id, delta));
        },
        /** position = pořadí mezi položkami cíle, mixed = pořadí mezi položkami i podkapitolami cíle (má přednost). */
        async moveItem(b, id, targetChapterId, position, mixed) {
            this._dry(b, c => M.moveItem(c, id, targetChapterId));
            await this._rpcData("move_item", {
                p_item: id, p_version: null, p_target: targetChapterId,
                p_index: this._placed(b, id, c => M.moveItem(c, id, targetChapterId, position, mixed))
            }, b, live => M.moveItem(live, id, targetChapterId, position, mixed));
        },

        // ---------------------------------------------------------------- vlastní sloupce hlavních kapitol
        async addColumn(b, chapterId, data, index) {
            this._dry(b, c => M.addColumn(c, chapterId, data, index));
            const width = M.columnWidth(data.width);
            const row = await this._rpc("add_column", {
                p_chapter: chapterId, p_name: String(data.name || "").trim(), p_type: data.type || "text",
                p_index: typeof index === "number" ? index : null
            });
            if (width && row && row.id) await this._rpc("set_column_width", { p_column: row.id, p_width: width });
        },
        async updateColumn(b, id, data) {
            const f = M.findColumn(b, id);
            const oldWidth = f ? f.column.width || null : null;
            this._dry(b, c => { if (M.findColumn(c, id)) M.updateColumn(c, id, data); });
            await this._rpc("update_column", { p_column: id, p_name: String(data.name || "").trim(), p_type: data.type || "text" });
            const width = "width" in (data || {}) ? M.columnWidth(data.width) : oldWidth;
            if (width !== oldWidth) await this._rpc("set_column_width", { p_column: id, p_width: width });
        },
        async deleteColumn(b, id) {
            await this._rpc("delete_column", { p_column: id });
        },
        async moveColumn(b, id, index) {
            await this._rpc("move_column", { p_column: id, p_index: index });
        },
        async shiftColumn(b, id, delta) {
            const f = M.findColumn(b, id);
            if (!f) return;
            const target = f.index + delta;
            if (target < 0 || target >= f.root.columns.length) return;
            await this.moveColumn(b, id, target);
        },
        async setAmountOrder(b, chapterId, order) {
            this._dry(b, c => M.setAmountOrder(c, chapterId, order));
            await this._rpc("set_amount_order", { p_chapter: chapterId, p_order: order });
        },

        // ---------------------------------------------------------------- nastavení aplikace (migrace 021)
        /** Načte nastavení platné pro všechny; bez migrace 021 zůstanou výchozí hodnoty. */
        async loadAppSettings() {
            const res = await this.client.from("app_settings").select("*").maybeSingle();
            this.settingsReady = !res.error && !!res.data;
            this.notifyBatchReady = this.settingsReady && "notify_batch_minutes" in res.data; // migrace 037
            this.passwordResetReady = this.settingsReady && "password_reset" in res.data; // migrace 038
            this.appSettings = M.normalizeAppSettings(this.settingsReady ? res.data : null);
            return this.appSettings;
        },
        /** Pro přihlašovací stránku (bez přihlášení): název organizace a kontakt na správce, nebo null. */
        async loadLoginSettings() {
            try {
                const { data, error } = await this.client.rpc("login_settings");
                if (error || !data || !data.length) return null;
                return M.normalizeAppSettings(data[0]);
            } catch (e) {
                return null;
            }
        },
        /** Uloží nastavení (jen administrátor; hlídá i databáze). values = pole jako v normalizeAppSettings. */
        async saveAppSettings(values) {
            if (!this.settingsReady) throw new Error("Nastavení potřebuje v databázi migraci 021_nastaveni_aplikace.sql.");
            const v = M.normalizeAppSettings(Object.assign({}, this.appSettings, values));
            this.lastOwnWrite = Date.now();
            const row = {
                org_name: v.orgName, warn_percent: v.warnPercent, admin_contact: v.adminContact,
                announcement: v.announcement, idle_minutes: v.idleMinutes, default_theme: v.defaultTheme
            };
            if (this.notifyBatchReady) row.notify_batch_minutes = v.notifyBatchMinutes;
            if (this.passwordResetReady) row.password_reset = v.passwordReset;
            const rows = await this._q(this.client.from("app_settings").update(row).eq("id", true).select());
            if (!rows || !rows.length) throw new Error("Nastavení smí měnit jen administrátor.");
            this.appSettings = M.normalizeAppSettings(rows[0]);
            this.lastOwnWrite = Date.now();
            return this.appSettings;
        },

        // ---------------------------------------------------------------- administrace: role a práva
        /** Vše pro záložku Administrace jedním voláním. */
        async loadAdmin() {
            const [users, roles, permissions, userRoles, budgets, chapterRights, userAccess, sessions] = await Promise.all([
                // user_activity přidá poslední přihlášení a stav účtu (migrace 017); starší schéma jen základ
                this.client.rpc("user_activity").then(r => r.error || !r.data || !r.data.length || !("blocked_at" in r.data[0])
                    ? this._q(this.client.from("app_users").select("user_id, email, display_name").order("email"))
                    : r.data.slice().sort((a, b) => a.email.localeCompare(b.email))),
                this._q(this.client.from("roles").select("*").order("position")), // can_manage_years od migrace 020
                this._q(this.client.from("role_permissions").select("role_id, budget_code, access")),
                this._q(this.client.from("user_roles").select("user_id, role_id")),
                this._q(this.client.from("budgets").select("code, name, year").order("year")),
                this._q(this.client.from("role_chapter_rights").select("*")),
                // osobní přístupy zakladatelů rozpočtů (migrace 040); před migrací prázdné
                this.client.from("user_budget_access").select("user_id, budget_code, access").then(r => r.error ? [] : r.data || []),
                // přihlášená zařízení všech uživatelů (migrace 057); před migrací null
                this.client.rpc("admin_sessions").then(r => r.error ? null : r.data || [])
            ]);
            // kódy rozpočtů ze všech let (název z posledního roku) + kódy, které už mají práva
            const codes = new Map();
            budgets.forEach(b => codes.set(b.code, b.name));
            permissions.concat(userAccess).forEach(p => { if (p.budget_code !== "*" && !codes.has(p.budget_code)) codes.set(p.budget_code, ""); });
            // kód je skrytý: řadí se podle názvu (rozpočty bez názvu = jen práva po smazaném rozpočtu, na konec)
            const budgetCodes = [...codes.entries()].map(([code, name]) => ({ code, name }))
                .sort((a, b) => (!a.name - !b.name) || a.name.localeCompare(b.name, "cs") || a.code.localeCompare(b.code));
            return { users, roles, permissions, userRoles, budgetCodes, chapterRights, userAccess, sessions };
        },
        async _adminWrite(promise) {
            this.lastOwnWrite = Date.now();
            const data = await this._q(promise);
            await this.refresh(); // změna se může týkat i vlastních práv
            this.lastOwnWrite = Date.now();
            return data;
        },
        async addRole(name, position) {
            name = String(name || "").trim();
            if (!name) throw new Error("Zadejte název role.");
            await this._adminWrite(this.client.from("roles").insert({ name, position: Number(position) || 0 }));
        },
        async renameRole(id, name) {
            name = String(name || "").trim();
            if (!name) throw new Error("Název role nesmí být prázdný.");
            await this._adminWrite(this.client.from("roles").update({ name }).eq("id", id));
        },
        async setRoleManageYears(id, value) {
            await this._adminWrite(this.client.from("roles").update({ can_manage_years: !!value }).eq("id", id));
        },
        async setRoleColorChapters(id, value) {
            await this._adminWrite(this.client.from("roles").update({ can_color_chapters: !!value }).eq("id", id));
        },
        async deleteRole(id) {
            await this._adminWrite(this.client.from("roles").delete().eq("id", id));
        },
        /**
         * access: "read" | "edit" | "manage" | "" (bez přístupu); budgetCode = kód rozpočtu nebo pole kódů
         * (hromadné nastavení). „Všechny rozpočty“ ('*') od migrace 040 neexistuje – nový rozpočet vidí jen zakladatel.
         */
        async setRolePermission(roleId, budgetCode, access) {
            const codes = [].concat(budgetCode);
            if (!codes.length) return;
            if (!access) {
                await this._adminWrite(this.client.from("role_permissions").delete().eq("role_id", roleId).in("budget_code", codes));
            } else {
                await this._adminWrite(this.client.from("role_permissions").upsert(codes.map(c => ({ role_id: roleId, budget_code: c, access }))));
            }
        },
        /** Osobní přístup uživatele k rozpočtu (zakladatel rozpočtu, migrace 040); "" = odebrat. */
        async setUserBudgetAccess(userId, budgetCode, access) {
            if (!access) {
                await this._adminWrite(this.client.from("user_budget_access").delete().eq("user_id", userId).eq("budget_code", budgetCode));
            } else {
                await this._adminWrite(this.client.from("user_budget_access").upsert({ user_id: userId, budget_code: budgetCode, access }));
            }
        },
        /** Podrobná práva role k hlavní kapitole; rights = null vrátí výchozí stav. */
        async setChapterRights(roleId, chapterId, rights) {
            if (!rights) {
                await this._adminWrite(this.client.rpc("reset_chapter_rights", { p_role: roleId, p_chapter: chapterId }));
                return;
            }
            await this._adminWrite(this.client.rpc("set_chapter_rights", {
                p_role: roleId, p_chapter: chapterId, p_allocated: !!rights.allocated, p_extra: !!rights.extra,
                p_note: !!rights.note, p_structure: !!rights.structure, p_columns: !!rights.columns,
                p_hidden: [...(rights.hidden || [])],
                p_spending: M.SPENDING_LEVELS.indexOf(rights.spending) >= 0 ? rights.spending : "none",
                p_finalize: typeof rights.finalize === "boolean" ? rights.finalize : null
            }));
        },
        async setDisplayName(userId, name) {
            name = String(name || "").trim().slice(0, 100);
            await this._adminWrite(this.client.from("app_users").update({ display_name: name }).eq("user_id", userId));
            if (userId === this.user.id) this.user.displayName = name;
            await this._loadUserNames();
        },
        /**
         * Správa účtů přes serverovou funkci admin-users (supabase/functions/admin-users):
         * action "create" { email, password, displayName, roles } | "set-password" { userId, password } | "block" / "unblock" { userId }
         * | "set-email" { userId, email } | "delete" { userId }; e-mail s údaji: sendCredentials.
         */
        async manageUser(action, payload) {
            this.lastOwnWrite = Date.now();
            const data = await this._adminUsers(action, payload);
            if (action === "set-email" && this.user && payload.userId === this.user.id) {
                this.user.email = String(payload.email).trim().toLowerCase();
                await this.client.auth.refreshSession().catch(() => {});
            }
            await this.refresh();
            this.lastOwnWrite = Date.now();
            return data || {};
        },
        /** Pošle uživateli e-mail s přihlašovacími údaji (kind "new" = nový účet, "reset" = nové dočasné heslo). Vrací adresu. */
        async sendCredentials(userId, password, kind) {
            const data = await this._adminUsers("send-credentials", { userId, password, kind });
            return data && data.email;
        },
        async _adminUsers(action, payload) {
            const { data, error } = await this.client.functions.invoke("admin-users", { body: Object.assign({ action }, payload) });
            if (error) {
                const res = error.context;
                let msg = "";
                if (res && typeof res.json === "function") {
                    if (res.status === 404) msg = "Serverová funkce admin-users není v Supabase nasazená (docs/NASAZENI.md, krok 5a).";
                    else msg = await res.json().then(j => j && j.error, () => "") || "";
                }
                if (!msg && /Failed to send|fetch/i.test(error.message || "")) msg = "Serverová funkce admin-users neodpovídá. Je nasazená (docs/NASAZENI.md, krok 5a)?";
                throw new Error(msg || error.message || "Operace se nezdařila.");
            }
            return data;
        },
        async setUserRoles(userId, roleIds) {
            await this._adminWrite(this.client.rpc("set_user_roles", { p_user: userId, p_roles: roleIds }));
        },

        // ---------------------------------------------------------------- záloha
        /** Načte všechny roky, ke kterým má uživatel přístup (pro export JSON). */
        async exportState() {
            const current = this.loadedYear;
            const out = M.createState();
            for (const y of this.state.years.map(x => x.year)) {
                await this.loadYear(y);
                out.years.push(JSON.parse(JSON.stringify(M.getYear(this.state, y))));
            }
            if (current !== null) await this.loadYear(current);
            return out;
        }
    };

    global.SupabaseStore = SupabaseStore;
})(window);
