/**
 * Australian ETF AMIT & CGT Parcel Cost-Base Engine (ATO individual rules).
 * Pure zero-dependency ES module, 100% unit-testable.
 *
 * General calculation utility only, not personal tax advice.
 */

function parseISODate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${dateStr}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Calendar-invalid date: ${dateStr}`);
  }
  return dt;
}

/**
 * ATO 12-month CGT discount rule:
 * Asset must be held for MORE than 12 months, excluding both acquisition and disposal dates.
 * E.g. acquired 2025-12-10 -> eligible from 2026-12-11 onwards (not 2026-12-10).
 */
export function isDiscountEligible(acquiredDateStr, disposedDateStr) {
  const acq = parseISODate(acquiredDateStr);
  const disp = parseISODate(disposedDateStr);
  // Anniversary date = same month/day + 1 year (handle Feb 29 -> Feb 28/Mar 1 cleanly)
  const annivYear = acq.getUTCFullYear() + 1;
  const anniv = new Date(Date.UTC(annivYear, acq.getUTCMonth(), acq.getUTCDate()));
  return disp.getTime() > anniv.getTime();
}

/**
 * Returns Australian financial year label, e.g. 2026-07-01 -> "FY2026-27", 2026-06-30 -> "FY2025-26".
 */
export function getAustralianFY(dateStr) {
  const dt = parseISODate(dateStr);
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth() + 1; // 1..12
  const startYear = m >= 7 ? y : y - 1;
  const endShort = String(startYear + 1).slice(-2);
  return `FY${startYear}-${endShort}`;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Processes chronological events:
 * - { type: "BUY" | "DRP", date, ticker, units, unitPrice, brokerage = 0, note? }
 * - { type: "AMIT", date, ticker, netAdjustment, note? }
 *     netAdjustment > 0 => AMIT cost base NET INCREASE (adds to cost base)
 *     netAdjustment < 0 => AMIT cost base NET DECREASE (reduces cost base; excess below $0 triggers E10 gain)
 * - { type: "SELL", date, ticker, units, unitPrice, brokerage = 0, method?: "FIFO"|"LIFO"|"MIN_CGT" }
 *
 * Returns { parcels, disposals, e10Events, fySummaries, warnings }.
 */
export function runCgtLedger(events, { defaultMethod = "FIFO", discountRate = 0.5 } = {}) {
  if (!Array.isArray(events)) throw new Error("Events must be an array");

  // Stable chronological order: on same date, BUY/DRP -> AMIT -> SELL
  const typeOrder = { BUY: 0, DRP: 1, AMIT: 2, SELL: 3 };
  const sorted = events
    .map((ev, idx) => ({
      ...ev,
      _idx: idx,
      ticker: String(ev.ticker || "").trim().toUpperCase(),
      type: String(ev.type || "").trim().toUpperCase(),
      _ts: parseISODate(ev.date).getTime(),
    }))
    .sort((a, b) => a._ts - b._ts || (typeOrder[a.type] ?? 9) - (typeOrder[b.type] ?? 9) || a._idx - b._idx);

  const parcels = []; // active + depleted parcels
  const disposals = [];
  const e10Events = [];
  const warnings = [];
  let parcelSeq = 1;

  for (const ev of sorted) {
    if (!ev.ticker) throw new Error(`Missing ticker on event #${ev._idx + 1}`);

    if (ev.type === "BUY" || ev.type === "DRP") {
      const units = Number(ev.units);
      const unitPrice = Number(ev.unitPrice);
      const brokerage = Number(ev.brokerage || 0);
      if (!(units > 0) || !(unitPrice >= 0) || !(brokerage >= 0)) {
        throw new Error(`Invalid BUY/DRP numbers for ${ev.ticker} on ${ev.date}`);
      }
      const totalCost = units * unitPrice + brokerage;
      parcels.push({
        id: `P${parcelSeq++}`,
        sourceType: ev.type,
        ticker: ev.ticker,
        acquiredDate: ev.date,
        originalUnits: units,
        remainingUnits: units,
        originalCostBase: totalCost,
        adjustedCostBase: totalCost,
        amitAdjustmentsTotal: 0,
        note: ev.note || "",
      });
      continue;
    }

    if (ev.type === "AMIT") {
      const netAdj = Number(ev.netAdjustment);
      if (!Number.isFinite(netAdj)) {
        throw new Error(`Invalid AMIT netAdjustment for ${ev.ticker} on ${ev.date}`);
      }
      const held = parcels.filter((p) => p.ticker === ev.ticker && p.remainingUnits > 1e-9);
      const totalHeldUnits = held.reduce((s, p) => s + p.remainingUnits, 0);
      if (totalHeldUnits <= 1e-9) {
        warnings.push(`AMIT adjustment on ${ev.date} for ${ev.ticker} skipped: 0 units held on that date.`);
        continue;
      }

      // Allocate AMIT net adjustment proportionally across currently held parcels
      for (const p of held) {
        const share = (p.remainingUnits / totalHeldUnits) * netAdj;
        const proposed = p.adjustedCostBase + share;
        if (proposed < 0) {
          // CGT Event E10: excess cost-base decrease below $0 is an immediate capital gain
          const excessGain = Math.abs(proposed);
          p.amitAdjustmentsTotal += -p.adjustedCostBase;
          p.adjustedCostBase = 0;
          const discountable = isDiscountEligible(p.acquiredDate, ev.date);
          e10Events.push({
            date: ev.date,
            fy: getAustralianFY(ev.date),
            ticker: ev.ticker,
            parcelId: p.id,
            acquiredDate: p.acquiredDate,
            grossGain: round2(excessGain),
            discountEligible: discountable,
          });
          warnings.push(
            `CGT Event E10 on ${ev.date} for ${ev.ticker} (${p.id}): AMIT decrease exceeded cost base by A$${round2(excessGain)}.`
          );
        } else {
          p.adjustedCostBase = proposed;
          p.amitAdjustmentsTotal += share;
        }
      }
      continue;
    }

    if (ev.type === "SELL") {
      const sellUnits = Number(ev.units);
      const unitPrice = Number(ev.unitPrice);
      const brokerage = Number(ev.brokerage || 0);
      if (!(sellUnits > 0) || !(unitPrice >= 0) || !(brokerage >= 0)) {
        throw new Error(`Invalid SELL numbers for ${ev.ticker} on ${ev.date}`);
      }
      const method = (ev.method || defaultMethod || "FIFO").toUpperCase();
      const held = parcels.filter((p) => p.ticker === ev.ticker && p.remainingUnits > 1e-9);
      const totalHeld = held.reduce((s, p) => s + p.remainingUnits, 0);
      if (sellUnits > totalHeld + 1e-7) {
        throw new Error(
          `Cannot sell ${sellUnits} units of ${ev.ticker} on ${ev.date}: only ${round2(totalHeld)} units held.`
        );
      }

      const netProceedsPerUnit = (sellUnits * unitPrice - brokerage) / sellUnits;
      const ordered = orderParcelsForDisposal(held, ev.date, netProceedsPerUnit, method, discountRate);

      let remainingToSell = sellUnits;
      const matchedParcels = [];

      for (const p of ordered) {
        if (remainingToSell <= 1e-9) break;
        const take = Math.min(p.remainingUnits, remainingToSell);
        const fraction = take / p.remainingUnits;
        const costBaseAllocated = p.adjustedCostBase * fraction;
        const proceedsAllocated = netProceedsPerUnit * take;
        const grossGain = proceedsAllocated - costBaseAllocated;
        const discountable = grossGain > 0 && isDiscountEligible(p.acquiredDate, ev.date);

        p.remainingUnits = Math.max(0, p.remainingUnits - take);
        p.adjustedCostBase = Math.max(0, p.adjustedCostBase - costBaseAllocated);
        remainingToSell -= take;

        matchedParcels.push({
          parcelId: p.id,
          acquiredDate: p.acquiredDate,
          unitsSold: round2(take),
          costBase: round2(costBaseAllocated),
          proceeds: round2(proceedsAllocated),
          grossGain: round2(grossGain),
          discountEligible: discountable,
        });
      }

      disposals.push({
        date: ev.date,
        fy: getAustralianFY(ev.date),
        ticker: ev.ticker,
        unitsSold: sellUnits,
        unitPrice,
        brokerage,
        netProceeds: round2(sellUnits * unitPrice - brokerage),
        method,
        matchedParcels,
      });
      continue;
    }

    throw new Error(`Unknown event type: ${ev.type}`);
  }

  const fySummaries = buildFySummaries(disposals, e10Events, discountRate);
  return { parcels, disposals, e10Events, fySummaries, warnings };
}

function orderParcelsForDisposal(held, sellDate, netProceedsPerUnit, method, discountRate) {
  const copy = held.slice();
  if (method === "FIFO") {
    return copy.sort((a, b) => parseISODate(a.acquiredDate) - parseISODate(b.acquiredDate));
  }
  if (method === "LIFO") {
    return copy.sort((a, b) => parseISODate(b.acquiredDate) - parseISODate(a.acquiredDate));
  }
  if (method === "MIN_CGT") {
    // Rank by lowest effective taxable gain per unit (losses first, then smallest discounted gain)
    return copy.sort((a, b) => {
      const score = (p) => {
        const cbPerUnit = p.adjustedCostBase / p.remainingUnits;
        const rawGain = netProceedsPerUnit - cbPerUnit;
        if (rawGain <= 0) return rawGain; // losses (negative) sort earliest
        const disc = isDiscountEligible(p.acquiredDate, sellDate) ? 1 - discountRate : 1;
        return rawGain * disc;
      };
      return score(a) - score(b);
    });
  }
  throw new Error(`Unknown parcel selection method: ${method}`);
}

/**
 * Computes ATO-compliant FY CGT summary:
 * 1. Sum undiscounted gains, discountable gains (>12m), and capital losses.
 * 2. Offset capital losses against UNDISCOUNTED gains first (tax-optimal and ATO-permitted),
 *    then offset any leftover losses against DISCOUNTABLE gains BEFORE applying the 50% discount.
 * 3. Carry forward remaining net capital loss to subsequent financial years.
 */
function buildFySummaries(disposals, e10Events, discountRate) {
  const byFy = new Map();
  const ensure = (fy) => {
    if (!byFy.has(fy)) {
      byFy.set(fy, {
        fy,
        grossDiscountableGain: 0,
        grossUndiscountedGain: 0,
        currentYearLoss: 0,
      });
    }
    return byFy.get(fy);
  };

  for (const d of disposals) {
    const row = ensure(d.fy);
    for (const mp of d.matchedParcels) {
      if (mp.grossGain < 0) row.currentYearLoss += Math.abs(mp.grossGain);
      else if (mp.discountEligible) row.grossDiscountableGain += mp.grossGain;
      else row.grossUndiscountedGain += mp.grossGain;
    }
  }

  for (const e10 of e10Events) {
    const row = ensure(e10.fy);
    if (e10.discountEligible) row.grossDiscountableGain += e10.grossGain;
    else row.grossUndiscountedGain += e10.grossGain;
  }

  const fys = Array.from(byFy.keys()).sort();
  let carriedLoss = 0;
  const summaries = [];

  for (const fy of fys) {
    const row = byFy.get(fy);
    const totalLossPool = row.currentYearLoss + carriedLoss;

    // Step 1: offset against undiscounted gains first
    const lossUsedOnUndisc = Math.min(row.grossUndiscountedGain, totalLossPool);
    const remUndisc = row.grossUndiscountedGain - lossUsedOnUndisc;
    const remLossAfterUndisc = totalLossPool - lossUsedOnUndisc;

    // Step 2: offset leftover losses against discountable gains BEFORE applying 50% discount
    const lossUsedOnDisc = Math.min(row.grossDiscountableGain, remLossAfterUndisc);
    const remDiscBeforeDiscount = row.grossDiscountableGain - lossUsedOnDisc;
    const netCarriedForwardLoss = remLossAfterUndisc - lossUsedOnDisc;

    const discountedGain = remDiscBeforeDiscount * (1 - discountRate);
    const netTaxableCapitalGain = remUndisc + discountedGain;
    carriedLoss = netCarriedForwardLoss;

    summaries.push({
      fy,
      grossDiscountableGain: round2(row.grossDiscountableGain),
      grossUndiscountedGain: round2(row.grossUndiscountedGain),
      currentYearLoss: round2(row.currentYearLoss),
      lossesApplied: round2(lossUsedOnUndisc + lossUsedOnDisc),
      cgtDiscountAmount: round2(remDiscBeforeDiscount * discountRate),
      netTaxableCapitalGain: round2(netTaxableCapitalGain),
      carriedForwardLoss: round2(netCarriedForwardLoss),
    });
  }

  return summaries;
}

/**
 * Pre-trade "What-If Sell Simulator": compares FIFO, LIFO, and MIN_CGT
 * for a hypothetical sale without mutating the user's event list.
 */
export function simulateSale(existingEvents, { date, ticker, units, unitPrice, brokerage = 0 }) {
  const results = {};
  for (const method of ["FIFO", "LIFO", "MIN_CGT"]) {
    const simEvents = [
      ...existingEvents,
      { type: "SELL", date, ticker, units, unitPrice, brokerage, method },
    ];
    const ledger = runCgtLedger(simEvents);
    const simDisposal = ledger.disposals[ledger.disposals.length - 1];
    const fy = getAustralianFY(date);
    const fyRow = ledger.fySummaries.find((f) => f.fy === fy);
    const grossGain = round2(simDisposal.matchedParcels.reduce((s, p) => s + p.grossGain, 0));
    const estimatedTaxableForThisSale = round2(
      simDisposal.matchedParcels.reduce((s, p) => {
        if (p.grossGain <= 0) return s + p.grossGain;
        return s + (p.discountEligible ? p.grossGain * 0.5 : p.grossGain);
      }, 0)
    );
    results[method] = {
      method,
      grossGain,
      estimatedTaxableForThisSale: Math.max(0, estimatedTaxableForThisSale),
      fyNetTaxableCapitalGain: fyRow ? fyRow.netTaxableCapitalGain : 0,
      matchedParcels: simDisposal.matchedParcels,
    };
  }
  return results;
}
