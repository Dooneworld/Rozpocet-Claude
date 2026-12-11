/*
 * Zápis sešitu Excel (.xlsx) bez knihoven a bez maker: několik listů, text, čísla a vzorce (s poslední
 * vypočtenou hodnotou), styly (písmo, výplň, ohraničení, formát čísla, zarovnání), podmíněné formáty
 * a datové pruhy, sloučené buňky, podklad listu, ukotvení příček, skrytá mřížka a nastavení tisku. ZIP bez komprese (store).
 *
 *   XlsxWriter.build([{ name: "Reprezentace", widths: [10, 40], rows: [[{ v: "Číslo", s: { font: { b: true } } }, 123.5], …] }]) → Uint8Array
 *
 * Buňka: řetězec, číslo, null, nebo { v, s, f }: s je objekt stylu (viz styleRegistry) nebo číslo starého
 * stylu (0 obyčejný, 1 tučný, 2 částka, 3 tučná částka, 4 záhlaví), f vzorec bez „=“.
 */
(function (global) {
    "use strict";

    const enc = new TextEncoder();

    // ------------------------------------------------------------ ZIP (metoda 0 = bez komprese)

    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();

    function crc32(bytes) {
        let c = 0xffffffff;
        for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    function zip(files) {
        const chunks = [];
        const central = [];
        let offset = 0;
        const now = new Date();
        const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
        const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
        files.forEach(f => {
            const name = enc.encode(f.name);
            const data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
            const crc = crc32(data);
            const local = new DataView(new ArrayBuffer(30));
            local.setUint32(0, 0x04034b50, true);
            local.setUint16(4, 20, true);
            local.setUint16(6, 0x0800, true); // názvy v UTF-8
            local.setUint16(8, 0, true);
            local.setUint16(10, dosTime, true);
            local.setUint16(12, dosDate, true);
            local.setUint32(14, crc, true);
            local.setUint32(18, data.length, true);
            local.setUint32(22, data.length, true);
            local.setUint16(26, name.length, true);
            local.setUint16(28, 0, true);
            chunks.push(new Uint8Array(local.buffer), name, data);

            const cd = new DataView(new ArrayBuffer(46));
            cd.setUint32(0, 0x02014b50, true);
            cd.setUint16(4, 20, true);
            cd.setUint16(6, 20, true);
            cd.setUint16(8, 0x0800, true);
            cd.setUint16(10, 0, true);
            cd.setUint16(12, dosTime, true);
            cd.setUint16(14, dosDate, true);
            cd.setUint32(16, crc, true);
            cd.setUint32(20, data.length, true);
            cd.setUint32(24, data.length, true);
            cd.setUint16(28, name.length, true);
            cd.setUint32(42, offset, true);
            central.push(new Uint8Array(cd.buffer), name);
            offset += 30 + name.length + data.length;
        });
        const cdSize = central.reduce((n, c) => n + c.length, 0);
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true);
        end.setUint16(8, files.length, true);
        end.setUint16(10, files.length, true);
        end.setUint32(12, cdSize, true);
        end.setUint32(16, offset, true);
        const all = chunks.concat(central, [new Uint8Array(end.buffer)]);
        const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
        let p = 0;
        all.forEach(c => { out.set(c, p); p += c.length; });
        return out;
    }

    // ------------------------------------------------------------ SpreadsheetML

    const xmlEsc = s => String(s)
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    function colName(i) {
        let s = "";
        for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
        return s;
    }

    /** Název listu: max. 31 znaků, bez []:*?/\ a jedinečný v sešitu. */
    function sheetNames(names) {
        const used = new Set();
        return names.map(n => {
            const base = (String(n || "List").replace(/[[\]:*?/\\]/g, "_").trim() || "List").slice(0, 31);
            let name = base;
            for (let k = 2; used.has(name.toLowerCase()); k++) name = base.slice(0, 31 - String(k).length - 1) + "_" + k;
            used.add(name.toLowerCase());
            return name;
        });
    }

    /** Odkaz na list ve vzorci: 'Název listu'! (apostrof se zdvojí). */
    const sheetRef = name => "'" + String(name).replace(/'/g, "''") + "'!";

    // Číselné styly ze starší verze (0 obyčejný, 1 tučný, 2 částka, 3 tučná částka, 4 záhlaví).
    const LEGACY = [
        {},
        { font: { b: true } },
        { numFmt: "#,##0.00" },
        { numFmt: "#,##0.00", font: { b: true } },
        { font: { b: true }, fill: "DCE6F1" }
    ];

    /**
     * Registr stylů: buňka nese objekt stylu { font: { b, i, u, sz, color }, fill: "RRGGBB", numFmt,
     * align: { h, v, indent, wrap }, border: { top|bottom|left|right: { style, color } } } a sešit z nich
     * sestaví jedinečné záznamy cellXfs. Podmíněné formáty používají dxf ({ font, fill }).
     */
    function styleRegistry() {
        const fonts = ['<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'];
        const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
        const borders = ["<border><left/><right/><top/><bottom/><diagonal/></border>"];
        const numFmts = [];
        const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
        const dxfs = [];
        const idx = (list, xml) => { let i = list.indexOf(xml); if (i < 0) { list.push(xml); i = list.length - 1; } return i; };
        const color = c => `<color rgb="FF${String(c).replace(/^#/, "").toUpperCase()}"/>`;
        const fontXml = (f, dxf) => (f.b ? "<b/>" : "") + (f.i ? "<i/>" : "") + (f.u ? '<u/>' : "")
            + (dxf ? "" : `<sz val="${f.sz || 11}"/>`) + (f.color ? color(f.color) : "") + (dxf ? "" : '<name val="Calibri"/><family val="2"/>');
        const fillXml = (c, dxf) => dxf
            ? `<fill><patternFill patternType="solid"><bgColor rgb="FF${c.toUpperCase()}"/></patternFill></fill>`
            : `<fill><patternFill patternType="solid"><fgColor rgb="FF${c.toUpperCase()}"/><bgColor indexed="64"/></patternFill></fill>`;
        const side = (n, b) => b ? `<${n} style="${b.style || "thin"}">${b.color ? color(b.color) : ""}</${n}>` : `<${n}/>`;
        const numFmtId = f => {
            if (!f) return 0;
            let i = numFmts.indexOf(f);
            if (i < 0) { numFmts.push(f); i = numFmts.length - 1; }
            return 164 + i;
        };
        const cache = new Map();
        return {
            xf(st) {
                if (typeof st === "number") st = LEGACY[st] || {};
                if (!st) return 0;
                const key = JSON.stringify(st);
                if (cache.has(key)) return cache.get(key);
                const fontId = st.font ? idx(fonts, `<font>${fontXml(st.font)}</font>`) : 0;
                const fillId = st.fill ? idx(fills, fillXml(st.fill)) : 0;
                const b = st.border;
                const borderId = b ? idx(borders, `<border>${side("left", b.left)}${side("right", b.right)}${side("top", b.top)}${side("bottom", b.bottom)}<diagonal/></border>`) : 0;
                const nf = numFmtId(st.numFmt);
                const a = st.align;
                const align = a ? `<alignment${a.h ? ` horizontal="${a.h}"` : ""}${a.v ? ` vertical="${a.v}"` : ""}${a.indent ? ` indent="${a.indent}"` : ""}${a.wrap ? ' wrapText="1"' : ""}/>` : "";
                const xml = `<xf numFmtId="${nf}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"`
                    + (nf ? ' applyNumberFormat="1"' : "") + (fontId ? ' applyFont="1"' : "") + (fillId ? ' applyFill="1"' : "")
                    + (borderId ? ' applyBorder="1"' : "") + (align ? ` applyAlignment="1">${align}</xf>` : "/>");
                const id = idx(xfs, xml);
                cache.set(key, id);
                return id;
            },
            dxf(st) {
                return idx(dxfs, `<dxf>${st.font ? `<font>${fontXml(st.font, true)}</font>` : ""}${st.fill ? fillXml(st.fill, true) : ""}</dxf>`);
            },
            xml() {
                const nf = numFmts.length ? `<numFmts count="${numFmts.length}">${numFmts.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlEsc(f)}"/>`).join("")}</numFmts>` : "";
                return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${nf}<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${fills.length}">${fills.join("")}</fills><borders count="${borders.length}">${borders.join("")}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="${dxfs.length}">${dxfs.join("")}</dxfs></styleSheet>`;
            }
        };
    }

    /**
     * List: { name, rows, widths, heights: { řádek(1..): výška }, freeze: řádků | { rows, cols }, gridLines: false,
     *   background: "RRGGBB" (podklad celého listu), merges: ["B2:C2", …],
     *   conditional: [{ ref: "F5:F20", rules: [{ formula, style: { font, fill } } | { type: "dataBar", min, max, color }] }],
     *   print: { landscape, fitWidth, titleRows: "5:5", header (vpravo), footer (uprostřed) } }.
     * Buňka: hodnota, null, nebo { v, s, f } – f je vzorec bez „=“, v jeho poslední vypočtená hodnota.
     */
    function sheetXml(sheet, reg) {
        // podklad listu: styl sloupců (prázdné buňky mimo tabulku mají barvu pozadí, jako stránka aplikace)
        const bg = sheet.background ? ` style="${reg.xf({ fill: sheet.background })}"` : "";
        const widths = sheet.widths || [];
        const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"${bg}/>`).join("")
            + (bg ? `<col min="${widths.length + 1}" max="16384" width="9.140625"${bg}/>` : "");
        const heights = sheet.heights || {};
        const rows = sheet.rows.map((row, r) => {
            const cells = (row || []).map((cell, c) => {
                const o = cell !== null && typeof cell === "object" ? cell : { v: cell };
                const ref = colName(c) + (r + 1);
                const xf = o.s ? reg.xf(o.s) : 0;
                const st = xf ? ` s="${xf}"` : "";
                if (o.f) {
                    const num = typeof o.v === "number" && isFinite(o.v);
                    const val = o.v === null || o.v === undefined ? "" : (num ? `<v>${o.v}</v>` : `<v>${xmlEsc(o.v)}</v>`);
                    return `<c r="${ref}"${st}${num || !val ? "" : ' t="str"'}><f>${xmlEsc(o.f)}</f>${val}</c>`;
                }
                if (o.v === null || o.v === undefined || o.v === "") return xf ? `<c r="${ref}"${st}/>` : "";
                if (typeof o.v === "number" && isFinite(o.v)) return `<c r="${ref}"${st}><v>${o.v}</v></c>`;
                return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${xmlEsc(o.v)}</t></is></c>`;
            }).join("");
            const h = heights[r + 1] ? ` ht="${heights[r + 1]}" customHeight="1"` : "";
            return `<row r="${r + 1}"${h}>${cells}</row>`;
        }).join("");
        const fz = typeof sheet.freeze === "number" ? { rows: sheet.freeze, cols: 0 } : (sheet.freeze || { rows: 0, cols: 0 });
        let pane = "";
        if (fz.rows || fz.cols) {
            const active = fz.rows && fz.cols ? "bottomRight" : fz.rows ? "bottomLeft" : "topRight";
            pane = `<pane${fz.cols ? ` xSplit="${fz.cols}"` : ""}${fz.rows ? ` ySplit="${fz.rows}"` : ""} topLeftCell="${colName(fz.cols || 0)}${(fz.rows || 0) + 1}" activePane="${active}" state="frozen"/><selection pane="${active}"/>`;
        }
        const grid = sheet.gridLines === false ? ' showGridLines="0"' : "";
        const views = pane || grid ? `<sheetViews><sheetView${grid} workbookViewId="0">${pane}</sheetView></sheetViews>` : "";
        let prio = 1;
        const bars = []; // datové pruhy v rozšíření Excelu 2010+ (plná výplň bez přechodu)
        const cfRule = (rule, ref) => {
            if (rule.type !== "dataBar") {
                return `<cfRule type="expression" dxfId="${reg.dxf(rule.style)}" priority="${prio++}"${rule.stop === false ? "" : ' stopIfTrue="1"'}><formula>${xmlEsc(rule.formula)}</formula></cfRule>`;
            }
            const id = `{7A3C0000-0000-4000-8000-${String(bars.length + 1).padStart(12, "0")}}`;
            const min = rule.min !== undefined ? rule.min : 0, max = rule.max !== undefined ? rule.max : 1;
            const color = String(rule.color || "2B7BD1").toUpperCase();
            bars.push({ id, ref, min, max, color });
            return `<cfRule type="dataBar" priority="${prio++}"><dataBar minLength="0" maxLength="100"><cfvo type="num" val="${min}"/><cfvo type="num" val="${max}"/><color rgb="FF${color}"/></dataBar>`
                + `<extLst><ext uri="{B025F937-C7B1-47D3-B67F-A62EFF666E3E}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:id>${id}</x14:id></ext></extLst></cfRule>`;
        };
        const cf = (sheet.conditional || []).map(c => `<conditionalFormatting sqref="${c.ref}">${c.rules.map(rule => cfRule(rule, c.ref)).join("")}</conditionalFormatting>`).join("");
        const ext = bars.length ? `<extLst><ext uri="{78C0D931-6437-407d-A8EE-F0AAD7539E65}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:conditionalFormattings>${bars.map(b =>
            `<x14:conditionalFormatting xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:cfRule type="dataBar" id="${b.id}"><x14:dataBar minLength="0" maxLength="100" gradient="0" border="0"><x14:cfvo type="num"><xm:f>${b.min}</xm:f></x14:cfvo><x14:cfvo type="num"><xm:f>${b.max}</xm:f></x14:cfvo><x14:negativeFillColor rgb="FFC0392B"/><x14:axisColor rgb="FF5D6B7C"/></x14:dataBar></x14:cfRule><xm:sqref>${b.ref}</xm:sqref></x14:conditionalFormatting>`).join("")}</x14:conditionalFormattings></ext></extLst>` : "";
        const merges = (sheet.merges || []).length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map(m => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "";
        const p = sheet.print;
        const fit = p && p.fitWidth ? "<sheetPr><pageSetUpPr fitToPage=\"1\"/></sheetPr>" : "";
        const printXml = p ? `<printOptions horizontalCentered="1"/><pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>`
            + `<pageSetup paperSize="9" orientation="${p.landscape ? "landscape" : "portrait"}"${p.fitWidth ? ' fitToWidth="1" fitToHeight="0"' : ""}/>`
            + (p.header || p.footer ? `<headerFooter>${p.header ? `<oddHeader>${xmlEsc("&R" + p.header)}</oddHeader>` : ""}${p.footer ? `<oddFooter>${xmlEsc("&C" + p.footer)}</oddFooter>` : ""}</headerFooter>` : "") : "";
        return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${fit}${views}<sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ""}<sheetData>${rows}</sheetData>${merges}${cf}${printXml}${ext}</worksheet>`;
    }

    function build(sheets) {
        if (!sheets.length) throw new Error("Sešit musí mít aspoň jeden list.");
        const names = sheetNames(sheets.map(s => s.name));
        const reg = styleRegistry();
        const sheetFiles = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s, reg) }));
        const defined = sheets.map((s, i) => s.print && s.print.titleRows
            ? `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">${xmlEsc(sheetRef(names[i]) + s.print.titleRows.split(":").map(r => "$" + r).join(":"))}</definedName>` : "").join("");
        const files = [
            { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>` },
            { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
            { name: "xl/workbook.xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView activeTab="0"/></bookViews><sheets>${names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>${defined ? `<definedNames>${defined}</definedNames>` : ""}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>` },
            { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` }
        ].concat(sheetFiles, [{ name: "xl/styles.xml", data: reg.xml() }]);
        return zip(files);
    }

    const api = { build, crc32, sheetNames, sheetRef, colName };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.XlsxWriter = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
