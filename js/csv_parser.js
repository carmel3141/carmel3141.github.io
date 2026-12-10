/**
 * Browser-local CSV parser supporting generic format + common Australian broker exports
 * (CommSec, Stake AUS, Pearler, CMC Markets, Betashares Direct).
 */

export function parseCsvText(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const s = String(text || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }
  return rows;
}

export function normalizeAuDate(raw) {
  const s = String(raw || "").trim();
  // YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // DD/MM/YYYY or DD-MM-YYYY (Australian standard!)
  const dm = /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/.exec(s);
  if (dm) {
    const dd = dm[1].padStart(2, "0");
    const mm = dm[2].padStart(2, "0");
    return `${dm[3]}-${mm}-${dd}`;
  }
  throw new Error(`Unrecognised date format (use YYYY-MM-DD or DD/MM/YYYY): ${s}`);
}

function parseMoney(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  let s = String(raw).trim();
  let neg = false;
  if (/^\(.+\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/^(?:AU|US|A)?[$£€]\s*/i, "").replace(/,/g, "").trim();
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return neg ? -n : n;
}

/**
 * Maps CSV columns by flexible header aliases into standard ledger events.
 */
export function importBrokerCsv(csvText) {
  const matrix = parseCsvText(csvText);
  if (matrix.length < 2) throw new Error("CSV must include a header row and at least one data row.");

  const headers = matrix[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const findCol = (aliases) => headers.findIndex((h) => aliases.includes(h));

  const iDate = findCol(["date", "tradedate", "executiondate", "settlementdate", "asatdate"]);
  const iType = findCol(["type", "side", "action", "transactiontype", "event"]);
  const iTicker = findCol(["ticker", "code", "asxcode", "symbol", "security", "etf"]);
  const iUnits = findCol(["units", "quantity", "qty", "shares", "volume"]);
  const iPrice = findCol(["unitprice", "price", "executionprice", "avgprice", "rate"]);
  const iBrok = findCol(["brokerage", "fee", "fees", "commission"]);
  const iAmit = findCol(["netadjustment", "amitadjustment", "amit", "costbaseadjustment"]);
  const iNote = findCol(["note", "notes", "reference", "description"]);

  if (iDate < 0 || iTicker < 0) {
    throw new Error("CSV requires at least Date and Ticker/Code columns.");
  }

  const events = [];
  const errors = [];

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    try {
      const date = normalizeAuDate(row[iDate]);
      const ticker = String(row[iTicker] || "")
        .toUpperCase()
        .replace(/\.AX$/i, "")
        .trim();
      const rawType = iType >= 0 ? String(row[iType] || "").toUpperCase().trim() : "BUY";

      let type = "BUY";
      if (rawType.includes("SELL") || rawType === "S") type = "SELL";
      else if (rawType.includes("DRP") || rawType.includes("REINVEST")) type = "DRP";
      else if (rawType.includes("AMIT")) type = "AMIT";
      else if (rawType.includes("BUY") || rawType === "B") type = "BUY";
      else throw new Error(`Unsupported transaction type "${rawType}"`);

      const note = iNote >= 0 ? row[iNote] || "" : "";

      if (type === "AMIT") {
        const netAdjustment = parseMoney(iAmit >= 0 ? row[iAmit] : row[iPrice]);
        if (!Number.isFinite(netAdjustment)) throw new Error("Missing AMIT net adjustment amount.");
        events.push({ type: "AMIT", date, ticker, netAdjustment, note });
      } else {
        const units = Math.abs(parseMoney(iUnits >= 0 ? row[iUnits] : ""));
        const unitPrice = Math.abs(parseMoney(iPrice >= 0 ? row[iPrice] : ""));
        const brokerage = iBrok >= 0 ? Math.abs(parseMoney(row[iBrok])) : 0;
        if (!(units > 0) || !Number.isFinite(unitPrice)) {
          throw new Error("Missing valid Units or Unit Price.");
        }
        events.push({ type, date, ticker, units, unitPrice, brokerage, note });
      }
    } catch (e) {
      errors.push(`Row ${r + 1}: ${e.message}`);
    }
  }

  return { events, errors };
}
