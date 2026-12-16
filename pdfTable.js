// pdfTable.js — reads a delivery-list table out of a PDF using the exact
// position of every word on the page (from Poppler's `pdftotext -tsv`).
//
// Why positions and not plain text: Hebrew tables exported from Excel come out
// of plain-text extraction in scrambled order, and cells that wrap onto two
// lines (e.g. "קומה 3 / דירה 5") get mixed into the neighbouring rows. Here we
//   1. find the header row and work out where each column starts and ends,
//   2. use the row numbers in the "route" column as anchors for the rows,
//   3. drop every word into its (row, column) cell by its coordinates,
// so each cell is rebuilt correctly no matter how it wrapped.
//
// Returns null when the PDF doesn't look like a table with known headers —
// the caller then falls back to simpler extraction.

const HEBREW = /[֐-׿]/;
const BIDI_CTRL = /[\u200C-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

// Header labels → field. Matched against the header text of each column.
const HEADER_RULES = [
  { field: 'route',  re: /^(מסלול|מס['׳]?|#|מספר סידורי)$/ },
  { field: 'street', re: /(עמודה\s*1|^רחוב$|^כתובת$)/ },
  { field: 'house',  re: /(עמודה\s*2|^מספר$|^מס['׳]? בית$|^מספר בית$|^בית$|^(מספר|מס['׳]?) בני?ין$|^בני?ין$)/ },
  { field: 'unit',   re: /(עמודה\s*3|קומה.*דירה|דירה.*קומה)/ },
  { field: 'floor',  re: /^(מספר\s+|מס['׳]?\s*)?קומה$/ },
  { field: 'apt',    re: /^(מספר\s+|מס['׳]?\s*)?דירה$/ },
  { field: 'qty',    re: /^(מספר\s+|מס['׳]?\s*)?(כמות|ספרים|חבילות|חוברות|גליונות|יח['׳]?|יחידות|עלונים)/ },
  { field: 'elevator', re: /מעלית/ },
  { field: 'area',   re: /^(שכונה|אזור|שכונה\/אזור)$/ },
  { field: 'place',  re: /^(בית כנסת|בית הכנסת|ביהכ"נ|מוסד|מקום|שם המקום)$|(^|\s)(שם\s+)?בית\s+ה?כנסת(\s|$)/ },
  { field: 'order',  re: /^(הזמנה|מס['׳]? הזמנה|מספר הזמנה)$/ },
  { field: 'ignore', re: /^[✓✔☐□]$/ },
  { field: 'first',  re: /^שם:?$/ },
  { field: 'last',   re: /משפחה/ },
  { field: 'phone',  re: /טלפון|נייד/ },
  { field: 'city',   re: /^עיר:?$/ },
  { field: 'notes',  re: /הערות/ },
];

// Map header labels to fields. When two columns claim the same field, a
// real name ("רחוב") beats a generic one ("עמודה1"); the loser is kept as an
// extra column whose text is added to the courier notes.
function assignFields(labels) {
  const fields = labels.map((raw) => {
    const label = String(raw == null ? '' : raw).replace(/[:]/g, '').replace(/\s+/g, ' ').trim();
    const rule = HEADER_RULES.find((r) => r.re.test(label));
    return { label, field: rule ? rule.field : null, generic: /עמודה\s*\d/.test(label) };
  });
  // "מספר בנין" next to "מספר בית": the building is the house number and
  // "בית" is the apartment
  const houses = fields.filter((f) => f.field === 'house');
  if (houses.length > 1 && houses.some((f) => /בני?ין/.test(f.label))) {
    houses.forEach((f) => { if (!/בני?ין/.test(f.label)) f.field = 'apt'; });
  }
  const taken = {};
  fields.forEach((f, i) => {
    if (!f.field) return;
    const j = taken[f.field];
    if (j === undefined) { taken[f.field] = i; return; }
    // conflict: keep the non-generic one
    if (fields[j].generic && !f.generic) { fields[j].field = 'extra'; taken[f.field] = i; }
    else f.field = 'extra';
  });
  fields.forEach((f) => { if (!f.field && f.label) f.field = 'extra'; });
  return fields;
}

// pdftotext -tsv gives Hebrew words in visual (reversed) letter order.
function logicalWord(w) {
  w = w.replace(BIDI_CTRL, '');
  // some files (Google Sheets) separate words with an invisible zero-width space
  if (!HEBREW.test(w)) return w.replace(/\u200B+/g, ' ').trim();
  return Array.from(w).reverse().join('')
    // brackets flip when reversed
    .replace(/[()]/g, (c) => (c === '(' ? ')' : '('))
    // numbers inside a Hebrew word read left-to-right: "כ170", not "כ071"
    .replace(/\d{2,}/g, (d) => Array.from(d).reverse().join(''))
    .replace(/\u200B+/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseTsv(tsv) {
  const words = [];
  const lines = tsv.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split('\t');
    if (c.length < 12 || c[0] !== '5') continue;
    const text = logicalWord(c[11] || '').trim();
    if (!text || /^https?:/i.test(text) || /^www\./i.test(text)) continue; // page footers
    const x0 = parseFloat(c[6]), y0 = parseFloat(c[7]);
    const w = parseFloat(c[8]), h = parseFloat(c[9]);
    words.push({
      page: +c[1], block: +c[2], par: +c[3], line: +c[4],
      x0, y0, x1: x0 + w, y1: y0 + h, xc: x0 + w / 2, yc: y0 + h / 2, text,
    });
  }
  return words;
}

// Join the words of one cell: lines top→bottom, words right→left (RTL).
// Punctuation tokens stick to the word before them.
function cellText(ws) {
  if (!ws.length) return '';
  const sorted = ws.slice().sort((a, b) => a.yc - b.yc);
  const rows = [];
  for (const w of sorted) {
    const r = rows.find((r) => Math.abs(r.yc - w.yc) < Math.max(4, (w.y1 - w.y0) * 0.45));
    if (r) { r.ws.push(w); } else rows.push({ yc: w.yc, ws: [w] });
  }
  return rows
    .map((r) => {
      let out = '';
      r.ws.sort((a, b) => b.x1 - a.x1).forEach((w) => {
        if (/^[.,;:'׳"״)]+$/.test(w.text) && out) out += w.text;
        else out += (out ? ' ' : '') + w.text;
      });
      return out;
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .trim();
}

// Group words into lines by block+line id (one text line inside one cell).
function groupLines(words) {
  const m = new Map();
  for (const w of words) {
    const k = w.page + ':' + w.block + ':' + w.par + ':' + w.line;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(w);
  }
  return [...m.values()];
}

// Header = the text line that matches the most header labels.
function findHeader(words) {
  const lines = groupLines(words);
  // Merge lines at nearly the same height into one header candidate.
  const bands = [];
  for (const ln of lines) {
    const yc = ln.reduce((s, w) => s + w.yc, 0) / ln.length;
    let b = bands.find((b) => Math.abs(b.yc - yc) < 6);
    if (!b) { b = { yc, lines: [] }; bands.push(b); }
    b.lines.push(ln);
  }
  let best = null;
  for (const b of bands) {
    // each "cell" in the header band = words of one block
    const cells = new Map();
    b.lines.flat().forEach((w) => {
      const k = w.block;
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(w);
    });
    const cols = [];
    for (const ws of cells.values()) {
      cols.push({
        label: cellText(ws),
        x0: Math.min(...ws.map((w) => w.x0)), x1: Math.max(...ws.map((w) => w.x1)),
        y1: Math.max(...ws.map((w) => w.y1)),
      });
    }
    assignFields(cols.map((c) => c.label)).forEach((f, i) => { cols[i].field = f.field; cols[i].label = f.label; });
    const known = cols.filter((c) => c.field && c.field !== 'extra');
    const fields = new Set(known.map((c) => c.field));
    if (fields.has('street') && fields.size >= 3 && (!best || known.length > best.known)) {
      best = { cols: cols.sort((a, b) => b.x1 - a.x1), known: known.length, yBottom: Math.max(...cols.map((c) => c.y1)) };
    }
  }
  return best;
}


// Fallback for headers whose labels share one text block with other labels
// (Google Sheets exports: "קומה / .דירה" on two lines, "טלפון נייד ליצירת
// קשר:" wrapped, tiny gaps between columns). Each text line is split at
// gaps, and pieces that sit one above the other are joined into one label.
function findHeaderLoose(words) {
  const frags = [];
  for (const ln of groupLines(words)) {
    const ws = ln.slice().sort((a, b) => b.x1 - a.x1);
    let cur = null;
    for (const w of ws) {
      if (cur && cur.x0 - w.x1 <= 5) { cur.ws.push(w); cur.x0 = Math.min(cur.x0, w.x0); }
      else { cur = { ws: [w], x0: w.x0, x1: w.x1 }; frags.push(cur); }
    }
  }
  frags.forEach((f) => { f.yc = f.ws.reduce((t, w) => t + w.yc, 0) / f.ws.length; f.y1 = Math.max(...f.ws.map((w) => w.y1)); f.text = cellText(f.ws); });
  const ys = [...new Set(frags.map((f) => Math.round(f.yc)))].sort((a, b) => a - b);
  let best = null;
  for (const y of ys) {
    const band = frags.filter((f) => Math.abs(f.yc - y) <= 12);
    if (band.some((f) => /\d{6,}/.test(f.text))) continue; // a data row, not a header
    const cells = [];
    band.sort((a, b) => a.yc - b.yc).forEach((f) => {
      const c = cells.find((c) => Math.min(c.x1, f.x1) - Math.max(c.x0, f.x0) > 2);
      if (c) { c.fs.push(f); c.x0 = Math.min(c.x0, f.x0); c.x1 = Math.max(c.x1, f.x1); c.y1 = Math.max(c.y1, f.y1); }
      else cells.push({ fs: [f], x0: f.x0, x1: f.x1, y1: f.y1 });
    });
    const cols = cells.map((c) => ({ label: c.fs.map((f) => f.text).join(' '), x0: c.x0, x1: c.x1, y1: c.y1 }));
    assignFields(cols.map((c) => c.label)).forEach((f, i) => { cols[i].field = f.field; cols[i].label = f.label; });
    const known = cols.filter((c) => c.field && c.field !== 'extra');
    const fields = new Set(known.map((c) => c.field));
    if (fields.has('street') && fields.size >= 3 && (!best || known.length > best.known)) {
      best = { cols: cols.sort((a, b) => b.x1 - a.x1), known: known.length, yBottom: Math.max(...cols.map((c) => c.y1)) };
    }
  }
  return best;
}

// Column edges: between each two neighbouring header labels, pick the x with
// the fewest data words crossing it (the empty gutter between the columns).
function columnEdges(headerCols, dataWords, shift) {
  const cols = headerCols; // right → left
  const edges = [];
  for (let i = 0; i < cols.length - 1; i++) {
    const right = cols[i], left = cols[i + 1];
    let lo = left.x1 + shift - 6, hi = right.x0 + shift + 6;
    if (hi < lo) [lo, hi] = [hi, lo];
    // coverage at each x; then take the WIDEST run of minimal coverage
    const xs = [], cov = [];
    for (let x = lo; x <= hi; x += 0.5) {
      xs.push(x);
      cov.push(dataWords.reduce((s, w) => s + (w.x0 < x && w.x1 > x ? 1 : 0), 0));
    }
    const min = Math.min(...cov);
    let bestX = (lo + hi) / 2, bestW = -1, start = null;
    for (let k = 0; k <= xs.length; k++) {
      if (k < xs.length && cov[k] === min) { if (start === null) start = k; continue; }
      if (start !== null) {
        const w = xs[k - 1] - xs[start];
        if (w > bestW) { bestW = w; bestX = (xs[start] + xs[k - 1]) / 2; }
        start = null;
      }
    }
    edges.push(bestX);
  }
  return edges; // edges[i] separates cols[i] (right) from cols[i+1] (left)
}

function colIndexForWord(w, edges) {
  for (let i = 0; i < edges.length; i++) if (w.xc > edges[i]) return i;
  return edges.length;
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

function parseDeliveryTable(tsv) {
  const words = parseTsv(tsv);
  if (!words.length) return null;
  const pages = [...new Set(words.map((w) => w.page))].sort((a, b) => a - b);

  let groupCity = null;    // city from a section title, if the file has one
  let header = null;       // last header seen (reused on pages without one)
  let headerRouteX = null; // x of the route column header, to detect page shifts
  const rows = [];

  for (const p of pages) {
    const pw = words.filter((w) => w.page === p);
    // two ways to read the header; take the one that recognises more columns
    // (in some files neighbouring labels run into each other: "שם פרטי ומשפחה טלפון נייד")
    let h = findHeader(pw);
    const hl = findHeaderLoose(pw);
    if (!h || (hl && hl.known > h.known)) h = hl;
    let shift = 0;
    let data = pw;
    if (h) {
      header = h;
      data = pw.filter((w) => w.yc > h.yBottom + 1);
      // a section title like "ביתר עילית (28)" above the table names the city
      if (!groupCity) {
        for (const ln of groupLines(pw.filter((w) => w.yc < h.yBottom - 4))) {
          const t = cellText(ln);
          const m = t.match(/^([א-ת][א-ת"'׳״\s-]{1,30}?)\s*[()]\d+[()]$/);
          if (m) { groupCity = m[1].trim(); break; }
        }
      }
    } else if (!header) {
      continue; // no header yet — can't interpret this page
    } else if (!pw.some((w) => HEBREW.test(w.text))) {
      continue; // an overflow page with only "Column 2 / Column 3" — no deliveries
    }
    const cols = header.cols;
    const routeIdx = cols.findIndex((c) => c.field === 'route');
    if (routeIdx === -1) {
      // No row-number column (e.g. a Google Sheets export): every row is one
      // text line — take the rows from the phone column (or the street).
      const edges0 = columnEdges(cols, data, 0);
      const anchorIdx = [cols.findIndex((c) => c.field === 'phone'), cols.findIndex((c) => c.field === 'street')].find((i) => i >= 0);
      const streetIdx = cols.findIndex((c) => c.field === 'street');
      // a row = a line with a phone — or with a street (a row whose phone is missing)
      const isAnchor = (w) => { const ci = colIndexForWord(w, edges0);
        return (ci === anchorIdx && (cols[anchorIdx].field !== 'phone' || /\d{6,}/.test(w.text))) || (streetIdx >= 0 && ci === streetIdx && /[א-ת]{2,}/.test(w.text)); };
      const bandsY = [];
      data.filter(isAnchor).sort((a, b) => a.yc - b.yc).forEach((w) => {
        const b = bandsY.find((y) => Math.abs(y - w.yc) < Math.max(3, (w.y1 - w.y0) * 0.6));
        if (b === undefined) bandsY.push(w.yc);
      });
      if (!bandsY.length) continue;
      const gaps0 = bandsY.slice(1).map((y, i) => y - bandsY[i]).sort((a, b) => a - b);
      const gap0 = gaps0.length ? gaps0[Math.floor(gaps0.length / 2)] : 12;
      const pr = bandsY.map((y) => ({ yc: y, cells: cols.map(() => []) }));
      for (const w of data) {
        if (w.yc < bandsY[0] - gap0 * 0.7 || w.yc > bandsY[bandsY.length - 1] + gap0 * 0.7) continue;
        let best = 0, bd = Infinity;
        pr.forEach((r, i) => { const d = Math.abs(r.yc - w.yc); if (d < bd) { bd = d; best = i; } });
        pr[best].cells[colIndexForWord(w, edges0)].push(w);
      }
      pr.forEach((r) => rows.push({ num: rows.length + 1, cells: r.cells.map(cellText), cols }));
      continue;
    }

    // Route-number anchors: plain integers right of the first column gutter.
    const routeCol = cols[routeIdx];
    const nearRoute = data.filter((w) => /^\d{1,4}$/.test(w.text) && w.x0 > cols[routeIdx + 1].x1 - 2 + 0);
    // On pages without their own header, the whole table may sit a few points
    // to the side — estimate the shift from where the row numbers are.
    if (!h && nearRoute.length) {
      const medianX = nearRoute.map((w) => w.xc).sort((a, b) => a - b)[Math.floor(nearRoute.length / 2)];
      shift = medianX - (routeCol.x0 + routeCol.x1) / 2;
      if (Math.abs(shift) > 40) shift = 0;
    }
    const edges = columnEdges(cols, data, shift);
    const anchors = data
      .filter((w) => /^\d{1,4}$/.test(w.text) && colIndexForWord(w, edges) === routeIdx)
      .sort((a, b) => a.yc - b.yc);
    if (!anchors.length) continue;

    // Assign each text line (one line inside one cell) to the nearest row
    // anchor by its vertical centre. Cells that wrap onto 2–3 lines are
    // vertically centred in their row, so each of their lines is still
    // closer to its own row number than to the neighbours'.
    const pageRows = anchors.map((a) => ({ num: +a.text, yc: a.yc, cells: cols.map(() => []) }));
    const gaps = anchors.slice(1).map((a, i) => a.yc - anchors[i].yc).sort((a, b) => a - b);
    const typicalGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 30;
    const bottomLimit = anchors[anchors.length - 1].yc + Math.max(20, typicalGap * 1.2);
    for (const ln of groupLines(data)) {
      for (const w of ln) {
        if (anchors.includes(w)) continue;
        if (w.yc > bottomLimit) continue; // footer below the table
        let best = 0, bd = Infinity;
        pageRows.forEach((r, i) => { const d = Math.abs(r.yc - w.yc); if (d < bd) { bd = d; best = i; } });
        pageRows[best].cells[colIndexForWord(w, edges)].push(w);
      }
    }
    pageRows.forEach((r) => rows.push({ num: r.num, cells: r.cells.map(cellText), cols }));
  }
  if (!rows.length) return parseHeaderless(words);

  const res = entriesFromRows(rows.map((r) => ({
    num: r.num,
    qtyLabel: (r.cols.find((c) => c.field === 'qty') || {}).label,
    get: (field) => r.cols.map((c, i) => (c.field === field ? r.cells[i] : '')).filter(Boolean).join(' '),
    extras: () => r.cols.map((c, i) => (c.field === 'extra' && r.cells[i] ? { label: c.label, value: r.cells[i] } : null)).filter(Boolean),
  })));
  if (!res.commonCity && groupCity) {
    res.commonCity = groupCity;
    // drop the city from addresses that repeat it ("... 10 ביתר עילית")
    res.entries.forEach((e) => { e.text = e.text.replace(new RegExp('[,\\s]*' + groupCity + '\\s*$'), '').trim(); });
  }
  return res;
}


// A table WITHOUT a header row (e.g. a Google Sheets export where only
// "כמות" is written on top): each cell is one text block, every row has a
// phone number. The columns are found from where the cells sit, and what
// each column is comes from what is written in it.
function parseHeaderless(words) {
  const byBlock = new Map();
  words.forEach((w) => { const k = w.page + ':' + w.block + ':' + w.par; if (!byBlock.has(k)) byBlock.set(k, []); byBlock.get(k).push(w); });
  const cells = [...byBlock.values()].map((ws) => {
    const x0 = Math.min(...ws.map((w) => w.x0)), x1 = Math.max(...ws.map((w) => w.x1));
    return { page: ws[0].page, text: cellText(ws), x0, x1, xc: (x0 + x1) / 2, yc: ws.reduce((t, w) => t + w.yc, 0) / ws.length };
  }).filter((c) => c.text);
  const PHONE = /^0?[2-9]\d{7,8}$/;
  const isPhone = (t) => PHONE.test(String(t).replace(/[-\s]/g, ''));
  // rows = lines that hold a phone number — or, for a row whose phone is
  // missing, a line with many cells (name, city, street, number…)
  const rows = [];
  cells.filter((c) => isPhone(c.text)).sort((a, b) => a.page - b.page || a.yc - b.yc).forEach((c) => {
    if (!rows.some((r) => r.page === c.page && Math.abs(r.yc - c.yc) < 4)) rows.push({ page: c.page, yc: c.yc, cells: [] });
  });
  if (rows.length < 2) return null;
  {
    const lines = [];
    cells.forEach((c) => { let l = lines.find((l) => l.page === c.page && Math.abs(l.yc - c.yc) < 4); if (!l) { l = { page: c.page, yc: c.yc, cs: [] }; lines.push(l); } l.cs.push(c); });
    const minY = Math.min(...rows.map((r) => r.yc)), maxY = Math.max(...rows.map((r) => r.yc));
    const gap = Math.max(...rows.slice(1).map((r, i) => r.yc - rows[i].yc).filter((g) => g > 0).concat([14]));
    lines.forEach((l) => {
      if (rows.some((r) => r.page === l.page && Math.abs(r.yc - l.yc) < 4)) return;
      if (l.yc < minY - gap * 1.6 || l.yc > maxY + gap * 1.6) return;
      if (l.cs.length >= 4 && l.cs.some((c) => HEBREW.test(c.text)) && l.cs.some((c) => /^\d{1,4}\s*[א-ת]?$/.test(c.text))) rows.push({ page: l.page, yc: l.yc, cells: [] });
    });
    rows.sort((a, b) => a.page - b.page || a.yc - b.yc);
  }
  const labelCells = [];
  cells.forEach((c) => {
    const r = rows.find((r) => r.page === c.page && Math.abs(r.yc - c.yc) < 4);
    if (r) r.cells.push(c); else labelCells.push(c);
  });
  // columns: cells of the same column share (almost) the same centre
  const cols = [];
  rows.flatMap((r) => r.cells).sort((a, b) => b.xc - a.xc).forEach((c) => {
    let col = cols.find((k) => Math.abs(k.xc - c.xc) < 14 || (c.x0 >= k.x0 - 2 && c.x1 <= k.x1 + 2));
    if (!col) { col = { xc: c.xc, x0: c.x0, x1: c.x1, n: 0 }; cols.push(col); }
    col.xc = (col.xc * col.n + c.xc) / (col.n + 1); col.n++;
    col.x0 = Math.min(col.x0, c.x0); col.x1 = Math.max(col.x1, c.x1);
  });
  cols.sort((a, b) => b.xc - a.xc); // right → left
  const colOf = (c) => { let best = 0, bd = Infinity; cols.forEach((k, i) => { const d = Math.abs(k.xc - c.xc); if (d < bd) { bd = d; best = i; } }); return best; };
  const grid = rows.map((r) => { const g = cols.map(() => ''); r.cells.forEach((c) => { const i = colOf(c); g[i] = (g[i] ? g[i] + ' ' : '') + c.text; }); return g; });
  const share = (i, re) => { const v = grid.map((g) => g[i]).filter(Boolean); return v.length ? v.filter((t) => re.test(t)).length / v.length : 0; };
  const filled = (i) => grid.filter((g) => g[i]).length;
  const kind = cols.map((_, i) => {
    if (!filled(i)) return 'empty';
    if (share(i, { test: isPhone }) >= 0.6) return 'phone';
    if (share(i, /^\d{5}\.\d+$/) >= 0.6) return 'stamp';
    if (share(i, /^(כן|לא)$/) >= 0.6) return 'yn';
    if (share(i, /^-?\d/) >= 0.6) return 'num';
    if (share(i, HEBREW) >= 0.6) return 'heb';
    return 'other';
  });
  // labels written above a column ("כמות")
  const fieldOf = cols.map(() => null), labelOf = cols.map(() => '');
  labelCells.forEach((c) => {
    const i = colOf(c); if (Math.abs(cols[i].xc - c.xc) > 25) return;
    const f = assignFields([c.text])[0];
    if (f.field && f.field !== 'extra') { fieldOf[i] = f.field; labelOf[i] = f.label; }
  });
  const phoneIdx = kind.indexOf('phone');
  if (phoneIdx < 0) return null;
  fieldOf[phoneIdx] = 'phone';
  // the city is next to the phone: the side whose column repeats one value
  const repeat = (i) => { if (i < 0 || i >= cols.length || kind[i] !== 'heb') return 0; const m = {}; grid.forEach((g) => { if (g[i]) m[normCity(g[i])] = (m[normCity(g[i])] || 0) + 1; }); return Math.max(0, ...Object.values(m)) / Math.max(1, filled(i)); };
  const d = repeat(phoneIdx - 1) > repeat(phoneIdx + 1) ? -1 : 1;
  const cityIdx = phoneIdx + d;
  if (kind[cityIdx] === 'heb') fieldOf[cityIdx] = 'city';
  const nameIdx = phoneIdx - d;
  if (nameIdx >= 0 && nameIdx < cols.length && kind[nameIdx] === 'heb' && !fieldOf[nameIdx]) fieldOf[nameIdx] = 'last';
  // walk away from the phone: area / street (text), house (number), then the rest
  const seq = []; for (let i = cityIdx + d; i >= 0 && i < cols.length; i += d) seq.push(i);
  let k = 0; const heb = [];
  while (k < seq.length && (kind[seq[k]] === 'heb' || kind[seq[k]] === 'other') && !fieldOf[seq[k]]) heb.push(seq[k++]);
  if (!heb.length) return null;
  fieldOf[heb[heb.length - 1]] = 'street';
  if (heb.length >= 2) fieldOf[heb[0]] = 'area';
  heb.slice(1, -1).forEach((i) => { fieldOf[i] = 'extra'; });
  if (k < seq.length && kind[seq[k]] === 'num' && !fieldOf[seq[k]]) fieldOf[seq[k++]] = 'house';
  const rest = seq.slice(k).filter((i) => !fieldOf[i] && kind[i] !== 'empty');
  if (!fieldOf.includes('qty')) { const q = rest.slice().reverse().find((i) => kind[i] === 'num'); if (q != null) fieldOf[q] = 'qty'; }
  const slots = ['floor', 'apt'];
  let placeSet = false;
  rest.forEach((i) => {
    if (fieldOf[i]) return;
    if (kind[i] === 'stamp') fieldOf[i] = 'ignore';
    else if (kind[i] === 'yn') fieldOf[i] = 'elevator';
    // a text column after the amount = the synagogue / place name
    else if (kind[i] === 'heb' && !placeSet && fieldOf.indexOf('qty') >= 0 && Math.sign(i - fieldOf.indexOf('qty')) === d) { fieldOf[i] = 'place'; placeSet = true; }
    else fieldOf[i] = slots.shift() || 'extra';
  });
  const res = entriesFromRows(grid.map((g, n) => ({
    num: n + 1,
    qtyLabel: labelOf[fieldOf.indexOf('qty')] || 'כמות',
    get: (field) => g.filter((v, i) => fieldOf[i] === field && v).join(' '),
    extras: () => g.map((v, i) => (fieldOf[i] === 'extra' && v ? { label: '', value: v } : null)).filter(Boolean),
  })));
  return res.entries.length ? res : null;
}

// Common short city names → the full name the maps know
const CITY_SHORT = [[/^בי["'׳״]{1,2}ש$/, 'בית שמש'], [/^ב["'׳״]{1,2}ב$/, 'בני ברק'], [/^י-?ם$|^ירושלים$/, 'ירושלים'],
  [/^מוד(יעין)? עי(לית)?$|^מ["'׳״]{1,2}ע$/, 'מודיעין עילית'], [/^ביתר$/, 'ביתר עילית']];
function normCity(c) {
  const t = String(c || '').replace(/\s+/g, ' ').trim();
  for (const [re, full] of CITY_SHORT) if (re.test(t)) return full;
  return t;
}

// Shared by PDF and Excel/CSV: rows → delivery entries {text, notes, city…}
function entriesFromRows(rows) {
  const entries = [];
  let lowConfidenceCount = 0;
  const str = (v) => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();
  for (const r of rows) {
    let street = str(r.get('street'));
    let house = str(r.get('house'));
    if (!street && !house) continue;
    if (/^(רחוב|כתובת)$/.test(street) && !/\d/.test(house)) continue; // a second header row
    // "6 דירה 8" in the number column → number 6, and "דירה 8" goes to the notes
    let houseRest = '';
    { const hm = house.match(/^(\d{1,4}\s*[א-ת]?)\s+(\S.*)$/); if (hm && /[א-ת]{2,}/.test(hm[2])) { house = hm[1].trim(); houseRest = hm[2].trim(); } }
    street = street.replace(/([א-ת])(\d)/g, '$1 $2').replace(/(\d)([א-ת]{2,})/g, '$1 $2').trim();
    // "בן איש חי 56" + number 56 → don't repeat the number
    if (house && new RegExp('(^|\\s)' + house.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$').test(street)) house = '';
    const text = (street + (house ? ' ' + house : '')).replace(/\s+/g, ' ').trim();

    const notes = [];
    if (houseRest) notes.push(houseRest);
    const place = str(r.get('place'));
    if (place) notes.push('🏛 ' + place);
    const unit = str(r.get('unit'));
    if (unit) notes.push(/^-?\d+(\.\d+)?$/.test(unit) ? 'קומה/דירה: ' + unit : unit);
    const floor = str(r.get('floor')), apt = str(r.get('apt'));
    if (floor) notes.push(/^-?\d+$/.test(floor) ? 'קומה ' + floor : floor);
    if (apt && apt !== '0') notes.push(/^\d+[א-ת]?$/.test(apt) ? 'דירה ' + apt : apt);
    const elev = str(r.get('elevator'));
    if (elev) notes.push(/^כן/.test(elev) ? 'יש מעלית' : /^לא/.test(elev) ? 'אין מעלית' : 'מעלית: ' + elev);
    const area = str(r.get('area')).replace(/["'׳״]/g, '').replace(/קרייה/g, 'קריה').replace(/\s+/g, ' ').trim() || null;

    // Content repair: in some PDFs neighbouring columns touch, so a phone can
    // land in the quantity column or an order number in the name column.
    // Sort the pieces out by what they look like.
    const fixLeading0 = (t) => t.replace(/(^|\s)([57]\d{8})(?=\s|$)/g, '$10$2').replace(/(^|\s)([2-489]\d{7})(?=\s|$)/g, '$10$2');
    const PHONE_RE = /0\d[\d-]{6,10}\d/g;
    let phoneTxt = fixLeading0(str(r.get('phone')));
    let cityTxt = str(r.get('city'));
    let qtyTxt = str(r.get('qty'));
    let extraTxt = str(r.get('extra'));
    let orderTxt = str(r.get('order'));
    let first = str(r.get('first')), last = str(r.get('last'));
    const phones = [];
    const takePhones = (t) => fixLeading0(t).replace(PHONE_RE, (m) => { if (!phones.includes(m)) phones.push(m); return ' '; }).replace(/\s+/g, ' ').trim();
    phoneTxt = takePhones(phoneTxt); cityTxt = takePhones(cityTxt); qtyTxt = takePhones(qtyTxt);
    if (!phones.length) extraTxt = takePhones(extraTxt);
    // order numbers (5–7 digits) stuck to the name
    const takeOrder = (t) => t.replace(/(^|\s)(\d{5,7})(?=\s|$)/g, (m, sp, n) => { if (!orderTxt) orderTxt = n; return ' '; }).replace(/\s*—\s*/g, ' ').trim();
    first = takeOrder(first); last = takeOrder(last);
    // quantity = a small whole number
    const qm = qtyTxt.match(/\d{1,4}/g);
    const qty = qm ? parseInt(qm[qm.length - 1], 10) : null;
    const qtyRest = qm ? qtyTxt.replace(qm[qm.length - 1], '').trim() : qtyTxt;

    const name = first && last && first === last ? first : [first, last].filter(Boolean).join(' ');
    if (name) notes.push(name);
    let cityText = [phoneTxt, cityTxt].filter(Boolean).join(' ').replace(/[;,.:]+/g, ' ').replace(/\s+/g, ' ').trim();
    // a phone with a missing digit left next to the city → keep it as a phone
    cityText = cityText.replace(/(^|\s)(\d{6,})(?=\s|$)/g, (m, sp, n) => { if (!phones.includes(n)) phones.push(n); return ' '; }).replace(/\s+/g, ' ').trim();
    if (phones.length) notes.push('טל: ' + phones.join(', '));
    const qtyLabel = (r.qtyLabel || 'כמות').replace(/[:]/g, '').trim();
    // quantity is shown separately (badge + totals), not inside the notes
    if (qtyRest) notes.push(qtyRest);
    if (orderTxt) notes.push('הזמנה ' + orderTxt);
    const extra = str(r.get('notes'));
    if (extra) notes.push(extra);
    if (r.extras) {
      // other columns: short values keep their column name ("מספר מתפללים: 150")
      r.extras().forEach(({ label, value }) => {
        const v = str(value); if (!v) return;
        notes.push(label && v.length <= 12 && !/עמודה\s*\d/.test(label) ? `${label.replace(/^מספר\s+/, '')}: ${v}` : v);
      });
    } else if (extraTxt) notes.push(extraTxt);

    const lowConfidence = !HEBREW.test(street) || !/\d/.test(house || street);
    if (lowConfidence) lowConfidenceCount++;
    entries.push({ text, notes: notes.join(' · ') || null, lowConfidence, city: normCity(cityText) || null, rowNum: r.num,
      qty, qtyLabel, orders: orderTxt ? [orderTxt] : [], ...(area ? { area } : {}) });
  }

  // The same city written with typos ("מודעין עילית", "מודידין עילית") or
  // shortened ("מודיעין") → the way most rows write it
  {
    const cnt = {};
    entries.forEach((e) => { if (e.city) cnt[e.city] = (cnt[e.city] || 0) + 1; });
    const canon = [];
    Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a]).forEach((c) => {
      const first = (x) => x.split(' ')[0];
      const to = canon.find((k) => (c.length >= 4 && levenshtein(c, k) <= 2) || k.startsWith(c + ' ') || c.startsWith(k + ' ')
        || (!c.includes(' ') && c.length >= 4 && levenshtein(c, first(k)) <= 1));
      if (!to) canon.push(c); else cnt['→' + c] = to;
    });
    entries.forEach((e) => { if (e.city && cnt['→' + e.city]) e.city = cnt['→' + e.city]; });
  }

  // Same address more than once (e.g. two orders for one family) → one stop
  // with the quantities added up, so the courier sees the exact total.
  const merged = [];
  const byKey = new Map();
  const keyOf = (e) => (e.text + '|' + (e.city || '')).replace(/["'׳״\s,.-]/g, '');
  for (const e of entries) {
    const k = keyOf(e);
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, e); merged.push(e); continue; }
    // keep every delivery's own details (name, floor, phone, amount) as well
    if (!prev.parts) prev.parts = [{ notes: prev.notes, qty: prev.qty }];
    prev.parts.push({ notes: e.notes, qty: e.qty });
    if (e.qty != null) prev.qty = (prev.qty || 0) + e.qty;
    prev.orders = prev.orders.concat(e.orders);
    prev.notes = [prev.notes, e.notes].filter(Boolean).join(' | ');
    prev.mergedCount = (prev.mergedCount || 1) + 1;
    if (e.lowConfidence) prev.lowConfidence = true;
  }
  merged.forEach((e) => {
    if (e.mergedCount > 1 && e.qty != null) e.notes = `סה"כ ${e.qtyLabel || 'כמות'}: ${e.qty} (${e.mergedCount} משלוחים לאותה כתובת) | ` + e.notes;
  });
  entries.length = 0; entries.push(...merged);
  lowConfidenceCount = entries.filter((e) => e.lowConfidence).length;

  // City: if most rows share one city, report it once (the app puts it in the
  // "common city" field) and keep only genuinely different cities per row.
  const counts = {};
  entries.forEach((e) => { if (e.city) counts[e.city] = (counts[e.city] || 0) + 1; });
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  let commonCity = null;
  if (top && top[1] >= entries.length * 0.6) commonCity = top[0];
  entries.forEach((e) => {
    // same city written slightly differently ("ביתר" vs "ביתר עילית") → treat as the common one
    if (e.city && commonCity && (levenshtein(e.city, commonCity) <= 1 || commonCity.startsWith(e.city + ' ') || e.city.startsWith(commonCity + ' '))) e.city = null;
  });
  return { entries, lowConfidenceCount, commonCity };
}

// Excel / CSV: rows = array of arrays of cell values. Finds the header row
// (within the first 15 rows) and reads every row below it.
function parseSpreadsheetRows(rows) {
  let hdr = -1, fields = null;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const f = assignFields(rows[i] || []);
    const known = new Set(f.filter((x) => x.field && x.field !== 'extra').map((x) => x.field));
    if (known.has('street') && known.size >= 2) { hdr = i; fields = f; break; }
  }
  if (hdr === -1) return null;
  const data = rows.slice(hdr + 1).filter((r) => (r || []).some((c) => String(c == null ? '' : c).trim()));
  const res = entriesFromRows(data.map((r, k) => ({
    num: k + 1,
    qtyLabel: (fields.find((f) => f.field === 'qty') || {}).label,
    get: (field) => fields.map((f, i) => (f.field === field ? r[i] : null))
      .filter((v) => v != null && String(v).trim() !== '').join(' '),
    extras: () => fields.map((f, i) => (f.field === 'extra' && r[i] != null && String(r[i]).trim() !== '' ? { label: f.label, value: String(r[i]).trim() } : null)).filter(Boolean),
  })));
  return res.entries.length ? res : null;
}

module.exports = { parseDeliveryTable, parseSpreadsheetRows, parseTsv, logicalWord };
