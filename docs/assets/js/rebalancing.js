export const ACCOUNT_ORDER = ["PENSION", "IRP", "ISA", "GENERAL"];

export const ACCOUNT_LABELS = {
  PENSION: "연금저축",
  IRP: "IRP",
  ISA: "중개형 ISA",
  GENERAL: "일반계좌"
};

export const DEFAULT_PROFILE = {
  incomeBracket: "HIGH", // "LOW" (<=5,500만) | "HIGH" (>5,500만)
  isaType: "GENERAL", // "GENERAL" (200만 비과세) | "SEOMIN" (400만 비과세)
  isaOpenedAt: "",
  irpEnabled: false,
  liquidityGuardrailPct: 40, // Max % of new DCA routed into Pension+IRP
  monthlyBudgetKrw: 500000,
  regularBuyDay: 9,
  radarBudgetPct: 25, // 10~35% allocated to Plan B radar picks when available
  targetWeights: {
    "379800": 35,
    "379810": 25,
    "458730": 15,
    "411060": 15,
    "0085N0": 10
  },
  manualAnnualContrib: {
    PENSION: 0,
    IRP: 0,
    ISA: 0,
    GENERAL: 0
  },
  customWatchlist: []
};

export function mergeProfile(savedProfile) {
  if (!savedProfile || typeof savedProfile !== "object") {
    return structuredClone(DEFAULT_PROFILE);
  }
  return {
    ...DEFAULT_PROFILE,
    ...savedProfile,
    targetWeights: {
      ...DEFAULT_PROFILE.targetWeights,
      ...(savedProfile.targetWeights || {})
    },
    manualAnnualContrib: {
      ...DEFAULT_PROFILE.manualAnnualContrib,
      ...(savedProfile.manualAnnualContrib || {})
    }
  };
}

export function getKstNow(now = new Date()) {
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  return new Date(utcMs + 9 * 3600000);
}

export function getKstDateString(now = new Date()) {
  const kst = getKstNow(now);
  const y = kst.getFullYear();
  const m = String(kst.getMonth() + 1).padStart(2, "0");
  const d = String(kst.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function getRegularDcaInfo(profile, now = new Date()) {
  const kst = getKstNow(now);
  const year = kst.getFullYear();
  const month = kst.getMonth();
  const configuredDay = Math.min(28, Math.max(1, Number(profile?.regularBuyDay || 9)));

  const target = new Date(year, month, configuredDay);
  const dow = target.getDay();
  let effectiveDay = configuredDay;
  if (dow === 6) effectiveDay = Math.max(1, configuredDay - 1);
  if (dow === 0) effectiveDay = Math.min(28, configuredDay + 1);

  return {
    isRegularDay: kst.getDate() === effectiveDay,
    configuredDay,
    effectiveDay,
    todayDay: kst.getDate(),
    defaultAmount: Number(profile?.monthlyBudgetKrw || 500000)
  };
}

/**
 * Computes live portfolio holdings, valuation, today's P&L, and remaining tax limits.
 */
export function computePortfolioState(
  transactions,
  profile,
  coreMarket,
  taxRules,
  now = new Date(),
  radarSignals = null
) {
  const mergedProfile = mergeProfile(profile);
  const currentYear = String(getKstNow(now).getFullYear());
  const krwRate = Number(coreMarket?.macro?.["KRW=X"]?.value || 1350);

  const coreEtfs = coreMarket?.core_etfs || [];
  const priceMap = {};
  const prevPriceMap = {};
  const metaMap = {};

  for (const etf of coreEtfs) {
    priceMap[etf.ticker] = Number(etf.domestic?.close || 0);
    prevPriceMap[etf.ticker] = Number(etf.domestic?.prev_close || etf.domestic?.close || 0);
    metaMap[etf.ticker] = etf;
  }

  if (coreMarket?.parking_etf?.ticker) {
    const p = coreMarket.parking_etf;
    priceMap[p.ticker] = Number(p.close || 0);
    prevPriceMap[p.ticker] = Number(p.close || 0);
    metaMap[p.ticker] = p;
  }

  // Register radar tickers so Plan C purchases are valued in KRW
  const radarBuckets = [
    ...(radarSignals?.strong_opportunities || []),
    ...(radarSignals?.watchlist_candidates || []),
    ...(radarSignals?.earnings_watch || [])
  ];
  for (const item of radarBuckets) {
    if (!item?.ticker || priceMap[item.ticker]) continue;
    const rawClose = Number(item.close || 0);
    const krwClose = item.currency === "USD" ? Math.round(rawClose * krwRate) : rawClose;
    const chg = Number(item.change_1d_pct || 0);
    const prevClose = chg !== -100 ? krwClose / (1 + chg / 100) : krwClose;
    priceMap[item.ticker] = krwClose;
    prevPriceMap[item.ticker] = prevClose;
    metaMap[item.ticker] = {
      ticker: item.ticker,
      name: item.name,
      short_name: item.name,
      irp_asset_class: "RISKY"
    };
  }

  const holdingsByTicker = {};
  const holdingsByAccount = {
    PENSION: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.PENSION || 0) },
    IRP: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.IRP || 0), riskyValueKrw: 0, safeValueKrw: 0 },
    ISA: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.ISA || 0) },
    GENERAL: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.GENERAL || 0) }
  };

  const lots = {};
  let totalDividendsKrw = 0;
  let realizedPnlKrw = 0;
  let totalSoldCostKrw = 0;
  const todayKstDate = getKstDateString(now);

  const sortedTx = [...(transactions || [])].sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || ""))
  );

  for (const tx of sortedTx) {
    const ticker = String(tx.ticker || "");
    const account = ACCOUNT_ORDER.includes(tx.account) ? tx.account : "GENERAL";
    const type = String(tx.type || "BUY").toUpperCase();
    const qty = Number(tx.qty || 0);
    const price = Number(tx.price || 0);
    const dateStr = String(tx.date || "");

    if (type === "DIVIDEND") {
      totalDividendsKrw += qty > 0 && price > 0 ? qty * price : Math.max(qty, price);
      continue;
    }

    const lotKey = `${account}::${ticker}`;
    if (!lots[lotKey]) {
      lots[lotKey] = {
        account,
        ticker,
        qty: 0,
        costBasisKrw: 0,
        lastTxPrice: price,
        todayBuyQty: 0,
        todayBuyCostKrw: 0
      };
    }
    const lot = lots[lotKey];
    if (price > 0) lot.lastTxPrice = price;

    if (type === "INIT" || type === "BUY") {
      lot.qty += qty;
      lot.costBasisKrw += qty * price;
      if (type === "BUY" && dateStr === todayKstDate) {
        lot.todayBuyQty += qty;
        lot.todayBuyCostKrw += qty * price;
      }
      if (type === "BUY" && dateStr.startsWith(currentYear)) {
        holdingsByAccount[account].annualContribKrw += qty * price;
      }
    } else if (type === "SELL") {
      if (lot.qty > 0) {
        const sellQty = Math.min(qty, lot.qty);
        const avgCost = lot.costBasisKrw / lot.qty;
        realizedPnlKrw += (price - avgCost) * sellQty;
        totalSoldCostKrw += avgCost * sellQty;
        lot.qty -= sellQty;
        lot.costBasisKrw = Math.max(0, lot.costBasisKrw - avgCost * sellQty);
        if (dateStr === todayKstDate && lot.todayBuyQty > 0) {
          const reducedToday = Math.min(sellQty, lot.todayBuyQty);
          const todayAvg = lot.todayBuyCostKrw / lot.todayBuyQty;
          lot.todayBuyQty -= reducedToday;
          lot.todayBuyCostKrw = Math.max(0, lot.todayBuyCostKrw - todayAvg * reducedToday);
        }
      }
    }
  }

  let totalValueKrw = 0;
  let totalInvestedKrw = 0;
  let todayPnlKrw = 0;

  for (const lot of Object.values(lots)) {
    if (lot.qty <= 0) continue;
    const latestPrice = priceMap[lot.ticker] || lot.lastTxPrice || 0;
    const prevPrice = prevPriceMap[lot.ticker] || latestPrice;
    const val = lot.qty * latestPrice;
    const todayBoughtQty = Math.min(lot.qty, lot.todayBuyQty || 0);
    const carriedQty = Math.max(0, lot.qty - todayBoughtQty);
    const todayBoughtAvg =
      lot.todayBuyQty > 0 ? lot.todayBuyCostKrw / lot.todayBuyQty : latestPrice;
    const dayDiff =
      carriedQty * (latestPrice - prevPrice) +
      todayBoughtQty * (latestPrice - todayBoughtAvg);

    totalValueKrw += val;
    totalInvestedKrw += lot.costBasisKrw;
    todayPnlKrw += dayDiff;

    holdingsByAccount[lot.account].valueKrw += val;
    holdingsByAccount[lot.account].investedKrw += lot.costBasisKrw;

    if (lot.account === "IRP") {
      const irpClass = metaMap[lot.ticker]?.irp_asset_class || "RISKY";
      if (irpClass === "SAFE") {
        holdingsByAccount.IRP.safeValueKrw += val;
      } else {
        holdingsByAccount.IRP.riskyValueKrw += val;
      }
    }

    if (!holdingsByTicker[lot.ticker]) {
      holdingsByTicker[lot.ticker] = {
        ticker: lot.ticker,
        name: metaMap[lot.ticker]?.name || lot.ticker,
        qty: 0,
        costBasisKrw: 0,
        valueKrw: 0,
        currentPriceKrw: latestPrice,
        pnlKrw: 0,
        todayPnlKrw: 0,
        weightPct: 0,
        accounts: []
      };
    }
    holdingsByTicker[lot.ticker].qty += lot.qty;
    holdingsByTicker[lot.ticker].costBasisKrw += lot.costBasisKrw;
    holdingsByTicker[lot.ticker].valueKrw += val;
    holdingsByTicker[lot.ticker].currentPriceKrw = latestPrice;
    holdingsByTicker[lot.ticker].todayPnlKrw += dayDiff;
    if (!holdingsByTicker[lot.ticker].accounts.includes(lot.account)) {
      holdingsByTicker[lot.ticker].accounts.push(lot.account);
    }
  }

  for (const item of Object.values(holdingsByTicker)) {
    item.weightPct = totalValueKrw > 0 ? (item.valueKrw / totalValueKrw) * 100 : 0;
    item.avgPriceKrw = item.qty > 0 ? item.costBasisKrw / item.qty : 0;
    item.pnlKrw = item.valueKrw - item.costBasisKrw;
    item.returnPct =
      item.costBasisKrw > 0
        ? (item.pnlKrw / item.costBasisKrw) * 100
        : 0;
  }

  const unrealizedPnlKrw = totalValueKrw - totalInvestedKrw;
  const totalNetPnlKrw = unrealizedPnlKrw + realizedPnlKrw + totalDividendsKrw;
  const totalPnlKrw = totalNetPnlKrw;
  const returnDenom = totalInvestedKrw + totalSoldCostKrw;
  const totalReturnPct = returnDenom > 0 ? (totalNetPnlKrw / returnDenom) * 100 : 0;
  const prevTotalValue = totalValueKrw - todayPnlKrw;
  const todayReturnPct = prevTotalValue > 0 ? (todayPnlKrw / prevTotalValue) * 100 : 0;

  const pensionCreditCap = Number(taxRules?.pension_savings?.annual_tax_credit_limit_krw ?? 6000000);
  const irpCombinedCreditCap = Number(taxRules?.irp?.combined_pension_tax_credit_limit_krw ?? 9000000);
  const combinedPensionCap = Number(taxRules?.pension_savings?.combined_contribution_limit_krw ?? 18000000);
  const isaAnnualCap = Number(taxRules?.isa?.annual_contribution_limit_krw ?? 20000000);

  const pensionUsed = holdingsByAccount.PENSION.annualContribKrw;
  const irpUsed = holdingsByAccount.IRP.annualContribKrw;
  const isaUsed = holdingsByAccount.ISA.annualContribKrw;

  const limits = {
    pensionTaxCreditRemainingKrw: Math.max(0, pensionCreditCap - pensionUsed),
    irpCombinedCreditRemainingKrw: Math.max(0, irpCombinedCreditCap - (pensionUsed + irpUsed)),
    combinedPensionRemainingKrw: Math.max(0, combinedPensionCap - (pensionUsed + irpUsed)),
    isaAnnualRemainingKrw: Math.max(0, isaAnnualCap - isaUsed),
    pensionUsedKrw: pensionUsed,
    irpUsedKrw: irpUsed,
    isaUsedKrw: isaUsed
  };

  const irpTotal = holdingsByAccount.IRP.valueKrw;
  const irpRiskyRatio = irpTotal > 0 ? holdingsByAccount.IRP.riskyValueKrw / irpTotal : 0;

  return {
    totalValueKrw,
    totalInvestedKrw,
    unrealizedPnlKrw,
    realizedPnlKrw,
    totalNetPnlKrw,
    totalPnlKrw,
    totalReturnPct,
    todayPnlKrw,
    todayReturnPct,
    totalDividendsKrw,
    holdingsByTicker,
    holdingsByAccount,
    irpRiskyRatio,
    limits
  };
}

/**
 * 2-Stage Tax Routing (Asset Allocation -> Asset Location -> Integer Shares).
 */
function routeAllocationsToAccounts(
  targetBudgetsByTicker,
  amountKrw,
  portfolioState,
  profile,
  coreMarket,
  taxRules
) {
  const irpEnabled = Boolean(profile.irpEnabled);
  const guardrailPct = Math.min(100, Math.max(0, Number(profile.liquidityGuardrailPct ?? 40)));
  const maxPensionTotal = Math.round((amountKrw * guardrailPct) / 100);
  const limits = portfolioState.limits;

  const etfByTicker = Object.fromEntries(
    (coreMarket?.core_etfs || []).map((e) => [e.ticker, e])
  );
  const tickerPrefs = taxRules?.routing_priority?.ticker_preferences || {};
  const irpRiskyMax = Number(taxRules?.irp?.risky_asset_max_ratio ?? 0.7);
  const irpSafeMin = Number(taxRules?.irp?.safe_asset_min_ratio ?? 0.3);

  const accountBudgets = { PENSION: 0, IRP: 0, ISA: 0, GENERAL: 0 };
  let pensionPool = Math.min(maxPensionTotal, limits.combinedPensionRemainingKrw);
  const safeTickerBudget = Number(targetBudgetsByTicker["0085N0"] || 0);

  if (irpEnabled && pensionPool > 0) {
    const irpDesired = Math.min(
      pensionPool,
      Math.max(safeTickerBudget, Math.round(pensionPool * irpSafeMin)),
      limits.irpCombinedCreditRemainingKrw > 0
        ? limits.irpCombinedCreditRemainingKrw
        : pensionPool
    );
    accountBudgets.IRP = irpDesired;
    pensionPool -= irpDesired;
  }

  if (pensionPool > 0) {
    accountBudgets.PENSION = pensionPool;
  }

  const nonPensionPool = Math.max(0, amountKrw - (accountBudgets.PENSION + accountBudgets.IRP));
  const isaCap = Math.min(nonPensionPool, limits.isaAnnualRemainingKrw);
  accountBudgets.ISA = isaCap;
  accountBudgets.GENERAL = Math.max(0, nonPensionPool - isaCap);

  const existingIrpRisky = portfolioState.holdingsByAccount?.IRP?.riskyValueKrw || 0;
  const existingIrpSafe = portfolioState.holdingsByAccount?.IRP?.safeValueKrw || 0;
  let irpRiskyNew = 0;
  let irpSafeNew = 0;

  const accountRemaining = { ...accountBudgets };
  const orders = [];
  const routingOrder = ["0085N0", "458730", "411060", "379800", "379810"];

  for (const ticker of routingOrder) {
    let remainingTickerNeed = Number(targetBudgetsByTicker[ticker] || 0);
    if (remainingTickerNeed <= 0) continue;

    const etf = etfByTicker[ticker];
    const price = Number(etf?.domestic?.close || 0);
    if (!etf || price <= 0) continue;

    const pref = tickerPrefs[ticker] || {};
    const defaultPrefOrder =
      ticker === "0085N0"
        ? ["IRP", "ISA", "PENSION", "GENERAL"]
        : ticker === "458730"
          ? ["ISA", "PENSION", "IRP", "GENERAL"]
          : ticker === "411060"
            ? ["ISA", "PENSION", "GENERAL", "IRP"]
            : ["PENSION", "ISA", "IRP", "GENERAL"];

    const prefAccounts = (pref.preferred_accounts || defaultPrefOrder).filter(
      (acc) => acc !== "IRP" || irpEnabled
    );

    const isIrpSafeAsset = etf.irp_asset_class === "SAFE" && pref.irp_allow_safe_slot !== false;

    for (const acc of prefAccounts) {
      if (remainingTickerNeed < price) break;
      let avail = accountRemaining[acc] || 0;
      if (avail < price) continue;

      if (acc === "IRP" && !isIrpSafeAsset) {
        const projectedTotalIrp =
          existingIrpRisky + existingIrpSafe + accountBudgets.IRP;
        const maxTotalRiskyIrp = projectedTotalIrp * irpRiskyMax;
        const allowedAdditionalRisky = Math.max(
          0,
          maxTotalRiskyIrp - (existingIrpRisky + irpRiskyNew)
        );
        avail = Math.min(avail, allowedAdditionalRisky);
        if (avail < price) continue;
      }

      const allocBudget = Math.min(remainingTickerNeed, avail);
      const shares = Math.floor(allocBudget / price);
      if (shares <= 0) continue;

      const spend = shares * price;
      accountRemaining[acc] -= spend;
      remainingTickerNeed -= spend;

      if (acc === "IRP") {
        if (isIrpSafeAsset) irpSafeNew += spend;
        else irpRiskyNew += spend;
      }

      orders.push({
        account: acc,
        accountLabel: ACCOUNT_LABELS[acc],
        ticker,
        name: etf.name,
        shortName: etf.short_name || etf.name,
        shares,
        price,
        amountKrw: spend,
        isRadarPick: false
      });
    }

    if (remainingTickerNeed >= price) {
      for (const acc of ["ISA", "PENSION", "GENERAL", ...(irpEnabled ? ["IRP"] : [])]) {
        if (remainingTickerNeed < price) break;
        let avail = accountRemaining[acc] || 0;
        if (acc === "IRP" && !isIrpSafeAsset) {
          const projectedTotalIrp = existingIrpRisky + existingIrpSafe + accountBudgets.IRP;
          const maxTotalRiskyIrp = projectedTotalIrp * irpRiskyMax;
          avail = Math.min(avail, Math.max(0, maxTotalRiskyIrp - (existingIrpRisky + irpRiskyNew)));
        }
        const shares = Math.floor(Math.min(remainingTickerNeed, avail) / price);
        if (shares <= 0) continue;
        const spend = shares * price;
        accountRemaining[acc] -= spend;
        remainingTickerNeed -= spend;
        if (acc === "IRP") {
          if (isIrpSafeAsset) irpSafeNew += spend;
          else irpRiskyNew += spend;
        }
        const existingOrder = orders.find((o) => o.account === acc && o.ticker === ticker);
        if (existingOrder) {
          existingOrder.shares += shares;
          existingOrder.amountKrw += spend;
        } else {
          orders.push({
            account: acc,
            accountLabel: ACCOUNT_LABELS[acc],
            ticker,
            name: etf.name,
            shortName: etf.short_name || etf.name,
            shares,
            price,
            amountKrw: spend,
            isRadarPick: false
          });
        }
      }
    }
  }

  return finalizeRouting(orders, accountBudgets, amountKrw);
}

function finalizeRouting(orders, accountBudgets, totalBudgetKrw) {
  const groupedByAccount = {};
  for (const acc of ACCOUNT_ORDER) {
    const accOrders = orders.filter((o) => o.account === acc);
    if (accOrders.length > 0) {
      const spent = accOrders.reduce((s, o) => s + o.amountKrw, 0);
      const planned = Math.max(spent, accountBudgets[acc] || 0);
      groupedByAccount[acc] = {
        account: acc,
        accountLabel: ACCOUNT_LABELS[acc],
        plannedBudgetKrw: planned,
        spentKrw: spent,
        leftoverKrw: Math.max(0, planned - spent),
        items: accOrders
      };
    }
  }

  const totalSpentKrw = orders.reduce((s, o) => s + o.amountKrw, 0);
  const leftoverKrw = Math.max(0, totalBudgetKrw - totalSpentKrw);

  return {
    accountBudgets,
    orders,
    groupedByAccount,
    totalSpentKrw,
    leftoverKrw
  };
}

function computePlanBWeightsAndBudgets(
  budget,
  activeEtfs,
  normWeights,
  portfolioState,
  coreMarket,
  longtermTs = null
) {
  const flags = coreMarket?.regime_flags || {};
  const scores = {};
  const reasonsB = [];

  // Option A: Gentle 10% HRP + 90% user target blend, capped strictly within ±8%p of user target
  const equityOnlySet = new Set(["379800", "379810", "458730"]);
  const isEquityOnly = activeEtfs.every((e) => equityOnlySet.has(e.ticker));
  const hrpSource = longtermTs?.hrp
    ? isEquityOnly
      ? longtermTs.hrp.hrp_3asset_equity?.by_kr_ticker
      : longtermTs.hrp.hrp_5asset?.by_kr_ticker
    : null;

  const baseTargetWeights = {};
  let usedHrpBlend = false;
  if (hrpSource) {
    let hrpActiveSum = 0;
    for (const e of activeEtfs) {
      hrpActiveSum += Number(hrpSource[e.ticker] || 0);
    }
    if (hrpActiveSum > 0) {
      const hrpBlendRatio = 0.10;
      for (const e of activeEtfs) {
        const normHrp = Number(hrpSource[e.ticker] || 0) / hrpActiveSum;
        baseTargetWeights[e.ticker] =
          normWeights[e.ticker] * (1 - hrpBlendRatio) + normHrp * hrpBlendRatio;
      }
      usedHrpBlend = true;
    }
  }
  if (!usedHrpBlend) {
    for (const e of activeEtfs) baseTargetWeights[e.ticker] = normWeights[e.ticker];
  }

  // Apply gentle tactical multipliers to target weights BEFORE clamping to ±8%p band
  const signalBoostMap = { 0: 1.0, 1: 1.05, 2: 1.12, 3: 1.18 };
  let appliedGoldCut = false;
  let appliedFxBonus = false;
  let appliedDefensiveBoost = false;
  const zTiltedNotes = [];
  const rawTilted = {};

  for (const e of activeEtfs) {
    let mult = 1.0;

    const sigLevel = Number(e.signal_level || 0);
    const regime = e.proxy?.signal?.trend_regime || "ABOVE_200D";
    if (regime === "BELOW_200D_FALLING_KNIFE") {
      mult *= Math.min(signalBoostMap[sigLevel] || 1.0, 1.08);
    } else {
      mult *= signalBoostMap[sigLevel] || 1.0;
    }

    if (e.fx_double_discount) {
      mult *= 1.06;
      appliedFxBonus = true;
    }

    const momScore = e.proxy?.momentum_13612w?.score;
    if (typeof momScore === "number" && momScore > 0) {
      mult *= 1.02;
    }

    // Long-term log-trend Z-score tilt (Phase 3)
    const zScore = longtermTs?.assets?.[e.proxy_ticker]?.log_trend?.latest_z_score;
    if (typeof zScore === "number") {
      if (zScore <= -1.0) {
        mult *= 1.08;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 저평가 가점)`);
      } else if (zScore <= -0.5) {
        mult *= 1.04;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 소폭 저평가)`);
      } else if (zScore >= 1.5) {
        mult *= 0.93;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 과열 감점)`);
      }
    }

    if (
      flags.defensive_core_boost &&
      ["458730", "0085N0", "411060"].includes(e.ticker)
    ) {
      mult *= 1.10;
      appliedDefensiveBoost = true;
    }

    if (
      e.ticker === "411060" &&
      (flags.krx_gold_overheated || e.krx_gold_premium_overheated)
    ) {
      mult *= 0.45;
      appliedGoldCut = true;
    }

    rawTilted[e.ticker] = Math.max(0.001, baseTargetWeights[e.ticker] * mult);
  }

  // Normalize raw tilted targets, then clamp every ticker within ±8%p of user target
  const maxDrift = 0.08;
  const rawSum = Object.values(rawTilted).reduce((s, v) => s + v, 0) || 1;
  const tiltedTargetWeights = {};
  const minBounds = {};
  const maxBounds = {};
  for (const e of activeEtfs) {
    const t = e.ticker;
    const base = normWeights[t];
    const isGoldOverheated =
      t === "411060" && (flags.krx_gold_overheated || e.krx_gold_premium_overheated);
    minBounds[t] = Math.max(0, isGoldOverheated ? base * 0.4 : base - maxDrift);
    maxBounds[t] = Math.min(1, base + maxDrift);
    tiltedTargetWeights[t] = Math.min(
      maxBounds[t],
      Math.max(minBounds[t], rawTilted[t] / rawSum)
    );
  }

  // Water-filling normalization so tiltedTargetWeights sum strictly to 1.0 within bounds
  for (let iter = 0; iter < 12; iter++) {
    const sumNow = Object.values(tiltedTargetWeights).reduce((s, v) => s + v, 0);
    const diff = 1.0 - sumNow;
    if (Math.abs(diff) < 1e-5) break;
    if (diff > 0) {
      let totalRoom = 0;
      for (const e of activeEtfs) {
        totalRoom += Math.max(0, maxBounds[e.ticker] - tiltedTargetWeights[e.ticker]);
      }
      if (totalRoom <= 1e-7) break;
      for (const e of activeEtfs) {
        const t = e.ticker;
        const room = Math.max(0, maxBounds[t] - tiltedTargetWeights[t]);
        tiltedTargetWeights[t] += diff * (room / totalRoom);
      }
    } else {
      const excess = -diff;
      let totalSlack = 0;
      for (const e of activeEtfs) {
        totalSlack += Math.max(0, tiltedTargetWeights[e.ticker] - minBounds[e.ticker]);
      }
      if (totalSlack <= 1e-7) break;
      for (const e of activeEtfs) {
        const t = e.ticker;
        const slack = Math.max(0, tiltedTargetWeights[t] - minBounds[t]);
        tiltedTargetWeights[t] -= excess * (slack / totalSlack);
      }
    }
  }

  // Recompute sell-free deficit shares against bounded tiltedTargetWeights
  const postTotalValue = portfolioState.totalValueKrw + budget;
  const deficits = {};
  let sumDeficits = 0;
  for (const e of activeEtfs) {
    const curVal = portfolioState.holdingsByTicker[e.ticker]?.valueKrw || 0;
    const deficit = Math.max(0, postTotalValue * tiltedTargetWeights[e.ticker] - curVal);
    deficits[e.ticker] = deficit;
    sumDeficits += deficit;
  }
  const planBBudgets = {};
  for (const e of activeEtfs) {
    const share =
      sumDeficits > 0 ? deficits[e.ticker] / sumDeficits : tiltedTargetWeights[e.ticker];
    planBBudgets[e.ticker] = budget * share;
  }

  if (usedHrpBlend) {
    reasonsB.push(
      `내 목표 비중 90% + ${isEquityOnly ? "주식 3종 HRP" : "코어 5종 HRP"} 10% 완만 블렌딩(종목별 목표 대비 ±8%p 이탈 제한 캡 적용).`
    );
  } else {
    reasonsB.push("내 목표 비중 중심 ±8%p 이탈 제한 캡 안에서 정량 신호를 완만하게 반영합니다.");
  }
  if (zTiltedNotes.length > 0) {
    reasonsB.push(`장기 로그 추세 Z-score 반영: ${zTiltedNotes.join(" · ")}`);
  }
  if (appliedDefensiveBoost) {
    const triggers = [];
    if (flags.credit_crunch_alert) triggers.push("신용위험(HYG/IEF) 경보");
    if (flags.copper_gold_defensive) triggers.push("구리/금 경기 방어 국면");
    reasonsB.push(
      `${triggers.join(" + ")} 감지 → 방어 코어(미국배당다우·금현물·미국10년국채) 가중치를 상향했습니다.`
    );
  }
  if (appliedFxBonus) {
    reasonsB.push("원/달러 환율 200일선 하회 → 환노출 미국 주식 ETF에 환율 이중할인 가중치를 반영했습니다.");
  }
  if (appliedGoldCut) {
    reasonsB.push("ACE KRX금현물 김치프리미엄 과열 → 금 매수 비중을 일시 축소해 타 코어로 재배정했습니다.");
  }
  if (reasonsB.length === 0) {
    reasonsB.push("본토 MDD 4단계 신호·Meb Faber 200일 추세 필터·13612W 모멘텀을 반영해 100% 분할 틸팅합니다.");
  }

  return { planBBudgets, reasonsB, usedHrpBlend };
}

/**
 * Enforces anti-all-in caps (<= maxCorePct per core ETF, <= maxRadarPct for optional radar pick)
 * and water-fills weights so total equals 100.0%.
 */
function normalizeCappedWeights(rawCoreMap, coreTickers, radarWeightPct = 0, maxCorePct = 45, maxRadarPct = 25) {
  const weights = {};
  const caps = {};
  let hasRadar = Number(radarWeightPct || 0) > 0;

  for (const t of coreTickers) {
    const v = Number(rawCoreMap?.[t] ?? 0);
    weights[t] = Number.isFinite(v) && v > 0 ? Math.min(maxCorePct, v) : 0;
    caps[t] = maxCorePct;
  }

  if (coreTickers.length > 0 && Object.values(weights).reduce((s, v) => s + v, 0) <= 0) {
    const eq = Math.min(maxCorePct, (hasRadar ? 100 - Math.min(maxRadarPct, radarWeightPct) : 100) / coreTickers.length);
    for (const t of coreTickers) weights[t] = eq;
  }

  const radarKey = "__RADAR__";
  if (hasRadar) {
    weights[radarKey] = Math.min(maxRadarPct, Math.max(0, Number(radarWeightPct)));
    caps[radarKey] = maxRadarPct;
  }

  const total0 = Object.values(weights).reduce((s, v) => s + v, 0);
  if (total0 > 0) {
    const scale = 100 / total0;
    for (const k of Object.keys(weights)) {
      weights[k] = Math.min(caps[k], weights[k] * scale);
    }
  }

  for (let iter = 0; iter < 12; iter++) {
    const total = Object.values(weights).reduce((s, v) => s + v, 0);
    const diff = 100 - total;
    if (Math.abs(diff) < 1e-4) break;
    if (diff > 0) {
      const room = {};
      let totalRoom = 0;
      let sumBase = 0;
      const base = {};
      for (const k of Object.keys(weights)) {
        room[k] = Math.max(0, caps[k] - weights[k]);
        totalRoom += room[k];
        if (room[k] > 1e-6) {
          base[k] = weights[k] > 0 ? weights[k] : 1;
          sumBase += base[k];
        }
      }
      if (totalRoom <= 1e-6 || sumBase <= 1e-6) break;
      for (const k of Object.keys(base)) {
        weights[k] += Math.min(room[k], diff * (base[k] / sumBase));
      }
    } else {
      const excess = -diff;
      let sumPos = 0;
      for (const k of Object.keys(weights)) {
        if (weights[k] > 1e-6) sumPos += weights[k];
      }
      if (sumPos <= 1e-6) break;
      for (const k of Object.keys(weights)) {
        if (weights[k] > 1e-6) {
          weights[k] -= Math.min(weights[k], excess * (weights[k] / sumPos));
        }
      }
    }
  }

  const coreOut = {};
  for (const t of coreTickers) coreOut[t] = weights[t];
  return {
    coreWeightsPct: coreOut,
    radarWeightPct: hasRadar ? weights[radarKey] : 0
  };
}

/**
 * Calculates:
 * - Plan A: Quantitative Tilting (HRP + Log-Trend Z-score + Leading Indicators)
 * - Plan B: Opportunity Radar (Top 1-2 strong picks + Core Plan A, NO crisis hard-block)
 * - Plan C: Gemini AI Allocation (Anti-all-in <=45% cap, NO crisis hard-block)
 */
export function calculateRebalancing(
  amountKrw,
  planType,
  portfolioState,
  profile,
  coreMarket,
  taxRules,
  radarSignals = null,
  longtermTs = null,
  aiAllocation = null
) {
  const mergedProfile = mergeProfile(profile);
  const budget = Math.max(0, Math.round(Number(amountKrw || 0)));
  const coreEtfs = coreMarket?.core_etfs || [];
  const krwRate = Number(coreMarket?.macro?.["KRW=X"]?.value || 1350);

  const activeEtfs = coreEtfs.filter(
    (e) => Number(mergedProfile.targetWeights[e.ticker] ?? 0) > 0
  );

  if (activeEtfs.length === 0 || budget <= 0) {
    return {
      planType,
      title: "매수 계산 불가",
      targetBudgetsByTicker: {},
      reasons: ["활성화된 코어 ETF 비중(0% 초과)과 투입 금액을 확인해 주세요."],
      routing: { accountBudgets: {}, orders: [], groupedByAccount: {}, totalSpentKrw: 0, leftoverKrw: budget },
      riskWarning: null,
      cWarning: null,
      radarPicks: [],
      aiMeta: null
    };
  }

  const totalTargetWeight = activeEtfs.reduce(
    (sum, e) => sum + Number(mergedProfile.targetWeights[e.ticker]),
    0
  );
  const normWeights = {};
  for (const e of activeEtfs) {
    normWeights[e.ticker] = Number(mergedProfile.targetWeights[e.ticker]) / totalTargetWeight;
  }

  // Shared Plan A (Quantitative Tilting) base budgets
  const { planBBudgets: planABudgets, reasonsB: reasonsA } = computePlanBWeightsAndBudgets(
    budget,
    activeEtfs,
    normWeights,
    portfolioState,
    coreMarket,
    longtermTs
  );

  const routePlanA = () =>
    routeAllocationsToAccounts(
      planABudgets,
      budget,
      portfolioState,
      mergedProfile,
      coreMarket,
      taxRules
    );

  // Macro risk triggers (WARNING ONLY — never hard-blocks Plan B or Plan C)
  const creditAlert = Boolean(
    coreMarket?.regime_flags?.credit_crunch_alert ||
      radarSignals?.macro_context?.credit_crunch_alert
  );
  const hmmCrisisProb = Number(longtermTs?.hmm_regime?.crisis_prob_pct ?? 0);
  const hmmCrisisThreshold = Number(longtermTs?.hmm_regime?.crisis_threshold_pct ?? 60);
  const hmmCrisisAlert = Boolean(
    longtermTs?.hmm_regime?.crisis_alert || hmmCrisisProb >= hmmCrisisThreshold
  );
  const riskTriggers = [];
  if (creditAlert) riskTriggers.push("HYG/IEF 신용경색 경보");
  if (hmmCrisisAlert) {
    riskTriggers.push(`HMM 고변동 위기 확률 ${hmmCrisisProb.toFixed(1)}%(≥${hmmCrisisThreshold}%)`);
  }

  // -------------------------------------------------------------------------
  // Plan A: Quantitative Tilting (default safe core plan)
  // -------------------------------------------------------------------------
  if (planType === "A") {
    return {
      planType: "A",
      title: "A안 · 정량 틸팅 (HRP·Z-score·선행지표)",
      targetBudgetsByTicker: planABudgets,
      reasons: reasonsA,
      routing: routePlanA(),
      riskWarning: null,
      cWarning: null,
      radarPicks: [],
      aiMeta: null
    };
  }

  // -------------------------------------------------------------------------
  // Plan B: Opportunity Radar (NO crisis hard-block; crimson warning banner)
  // -------------------------------------------------------------------------
  const strongOps = (radarSignals?.strong_opportunities || []).filter(
    (item) => item?.passed_fundamental !== false && Number(item?.total_score || 0) >= 75
  );

  if (planType === "B") {
    const riskWarning =
      riskTriggers.length > 0
        ? `${riskTriggers.join(" + ")} 발동 중 — 거시 리스크 확대로 개별주·섹터 공격 진입(B안)을 강력 비추천하며 A안(정량 틸팅)을 권장합니다.`
        : null;

    if (!radarSignals || strongOps.length === 0) {
      const infoWarning = !radarSignals
        ? "기회포착 레이더(radar_signals.json) 데이터를 불러오지 못해 A안(정량 틸팅)으로 표시합니다."
        : "현재 F-Score 통과 및 75점 이상 강력 기회 종목이 없어 A안(정량 틸팅)으로 표시합니다.";

      return {
        planType: "B",
        title: "B안 · 기회포착 레이더 (A안 전환)",
        targetBudgetsByTicker: planABudgets,
        reasons: [infoWarning, ...reasonsA],
        routing: routePlanA(),
        riskWarning,
        cWarning: infoWarning,
        radarPicks: [],
        aiMeta: null
      };
    }

    const radarPct = Math.min(35, Math.max(10, Number(mergedProfile.radarBudgetPct ?? 25)));
    const targetRadarBudget = Math.round((budget * radarPct) / 100);
    const topPicks = strongOps.slice(0, 2);
    const pickWeights = topPicks.length === 2 ? [0.6, 0.4] : [1.0];

    const radarOrders = [];
    const radarPicksSummary = [];
    let radarSpentKrw = 0;

    topPicks.forEach((pick, idx) => {
      const allocKrw = Math.round(targetRadarBudget * pickWeights[idx]);
      const isUsd = pick.currency === "USD" || pick.asset_type === "US_STOCK";
      const priceKrw = isUsd
        ? Math.round(Number(pick.close || 0) * krwRate)
        : Math.round(Number(pick.close || 0));

      if (priceKrw <= 0) return;
      const shares = Math.floor(allocKrw / priceKrw);
      if (shares <= 0) return;

      const spend = shares * priceKrw;
      radarSpentKrw += spend;

      const targetAccount = isUsd
        ? "GENERAL"
        : portfolioState.limits.isaAnnualRemainingKrw >= spend
          ? "ISA"
          : "GENERAL";

      radarOrders.push({
        account: targetAccount,
        accountLabel: ACCOUNT_LABELS[targetAccount],
        ticker: pick.ticker,
        name: pick.name,
        shortName: pick.name,
        shares,
        price: priceKrw,
        priceUsd: isUsd ? Number(pick.close) : null,
        amountKrw: spend,
        isRadarPick: true,
        radarScore: pick.total_score
      });
      radarPicksSummary.push({
        ticker: pick.ticker,
        name: pick.name,
        score: pick.total_score,
        shares,
        amountKrw: spend,
        account: targetAccount
      });
    });

    const coreBudget = Math.max(0, budget - radarSpentKrw);
    const coreScaledBudgets = {};
    for (const e of activeEtfs) {
      coreScaledBudgets[e.ticker] = (planABudgets[e.ticker] / budget) * coreBudget;
    }

    const coreRouting = routeAllocationsToAccounts(
      coreScaledBudgets,
      coreBudget,
      portfolioState,
      mergedProfile,
      coreMarket,
      taxRules
    );

    const mergedBudgets = { ...coreRouting.accountBudgets };
    for (const ro of radarOrders) {
      mergedBudgets[ro.account] = (mergedBudgets[ro.account] || 0) + ro.amountKrw;
    }

    const mergedOrders = [...radarOrders, ...coreRouting.orders];
    const combinedRouting = finalizeRouting(mergedOrders, mergedBudgets, budget);

    const pickDesc =
      radarPicksSummary.length > 0
        ? radarPicksSummary
            .map((p) => `${p.name}(${p.ticker}, ${p.score}점) ${p.shares}주`)
            .join(" · ")
        : "투입 금액 내 매수 가능 단주 미달로 코어 A안으로 전액 이관";

    return {
      planType: "B",
      title: `B안 · 기회포착 레이더 ${radarPct}% + 코어 A안 ${100 - radarPct}%`,
      targetBudgetsByTicker: coreScaledBudgets,
      reasons: [
        `기회포착 레이더 75점 이상 최상위 종목(${pickDesc})에 우선 배정하고 잔여 자금은 A안(정량 틸팅)으로 배분합니다.`,
        ...reasonsA
      ],
      routing: combinedRouting,
      riskWarning,
      cWarning: null,
      radarPicks: radarPicksSummary,
      aiMeta: null
    };
  }

  // -------------------------------------------------------------------------
  // Plan C: Gemini AI Allocation (anti-all-in <=45% cap, NO crisis hard-block)
  // -------------------------------------------------------------------------
  const riskWarningC =
    riskTriggers.length > 0
      ? `${riskTriggers.join(" + ")} 발동 중 — 거시 리스크 확대로 AI 추천(C안) 공격 진입을 강력 비추천하며 A안(정량 틸팅)을 권장합니다.`
      : null;

  if (!aiAllocation || !aiAllocation.core_weights_pct) {
    const infoWarning =
      "AI 배분안(ai_allocation.json) 데이터를 불러오지 못해 A안(정량 틸팅)으로 표시합니다.";
    return {
      planType: "C",
      title: "C안 · Gemini AI 추천 (A안 전환)",
      targetBudgetsByTicker: planABudgets,
      reasons: [infoWarning, ...reasonsA],
      routing: routePlanA(),
      riskWarning: riskWarningC,
      cWarning: infoWarning,
      radarPicks: [],
      aiMeta: null
    };
  }

  const allRadarItems = [
    ...(radarSignals?.strong_opportunities || []),
    ...(radarSignals?.watchlist_candidates || [])
  ];
  const aiRadarPickRaw = aiAllocation.radar_pick || null;
  const matchedRadarItem = aiRadarPickRaw?.ticker
    ? strongOps.find((r) => r.ticker === aiRadarPickRaw.ticker) ||
      allRadarItems.find((r) => r.ticker === aiRadarPickRaw.ticker) ||
      null
    : null;

  const coreTickersAll = coreEtfs.map((e) => e.ticker);
  const capped = normalizeCappedWeights(
    aiAllocation.core_weights_pct,
    coreTickersAll,
    matchedRadarItem ? Number(aiRadarPickRaw.weight_pct || 0) : 0,
    45,
    25
  );

  // Route optional AI radar pick (if matched and affordable)
  const aiRadarOrders = [];
  const aiRadarSummary = [];
  let aiRadarSpentKrw = 0;

  if (matchedRadarItem && capped.radarWeightPct > 0) {
    const allocKrw = Math.round((budget * capped.radarWeightPct) / 100);
    const isUsd = matchedRadarItem.currency === "USD" || matchedRadarItem.asset_type === "US_STOCK";
    const priceKrw = isUsd
      ? Math.round(Number(matchedRadarItem.close || 0) * krwRate)
      : Math.round(Number(matchedRadarItem.close || 0));

    if (priceKrw > 0) {
      const shares = Math.floor(allocKrw / priceKrw);
      if (shares > 0) {
        const spend = shares * priceKrw;
        aiRadarSpentKrw += spend;
        const targetAccount = isUsd
          ? "GENERAL"
          : portfolioState.limits.isaAnnualRemainingKrw >= spend
            ? "ISA"
            : "GENERAL";
        aiRadarOrders.push({
          account: targetAccount,
          accountLabel: ACCOUNT_LABELS[targetAccount],
          ticker: matchedRadarItem.ticker,
          name: matchedRadarItem.name,
          shortName: matchedRadarItem.name,
          shares,
          price: priceKrw,
          priceUsd: isUsd ? Number(matchedRadarItem.close) : null,
          amountKrw: spend,
          isRadarPick: true,
          radarScore: matchedRadarItem.total_score
        });
        aiRadarSummary.push({
          ticker: matchedRadarItem.ticker,
          name: matchedRadarItem.name,
          score: matchedRadarItem.total_score,
          shares,
          amountKrw: spend,
          account: targetAccount,
          reason: aiRadarPickRaw.reason || ""
        });
      }
    }
  }

  // Personalize AI market weights against existing Core 5 holdings (sell-free deficit filling)
  const coreBudgetC = Math.max(0, budget - aiRadarSpentKrw);
  const activeTickers = activeEtfs.map((e) => e.ticker);
  const baseAiTargets = (() => {
    const out = {};
    let s = 0;
    for (const t of activeTickers) {
      out[t] = Math.max(0, Number(capped.coreWeightsPct[t] || 0));
      s += out[t];
    }
    if (s <= 0) {
      for (const t of activeTickers) out[t] = 100 / activeTickers.length;
    } else {
      for (const t of activeTickers) out[t] = (out[t] / s) * 100;
    }
    return out;
  })();

  const existingCoreVal = activeTickers.reduce(
    (s, t) => s + Number(portfolioState.holdingsByTicker[t]?.valueKrw || 0),
    0
  );
  const postCoreVal = existingCoreVal + coreBudgetC;
  const aiDeficits = {};
  let sumAiDeficits = 0;
  for (const t of activeTickers) {
    const curVal = Number(portfolioState.holdingsByTicker[t]?.valueKrw || 0);
    const deficit = Math.max(0, postCoreVal * (baseAiTargets[t] / 100) - curVal);
    aiDeficits[t] = deficit;
    sumAiDeficits += deficit;
  }

  const rawDeficitPct = {};
  for (const t of activeTickers) {
    rawDeficitPct[t] =
      sumAiDeficits > 0 ? (aiDeficits[t] / sumAiDeficits) * 100 : baseAiTargets[t];
  }

  // Re-enforce <=45% single core cap of BOTH total budget and core budget when >= 3 active ETFs
  const maxCorePctOfCoreBudget =
    coreBudgetC > 0 ? Math.min(45, (45 * budget) / coreBudgetC) : 45;
  const activeCapped =
    activeTickers.length >= 3
      ? normalizeCappedWeights(
          rawDeficitPct,
          activeTickers,
          0,
          maxCorePctOfCoreBudget,
          25
        ).coreWeightsPct
      : rawDeficitPct;

  const coreBudgetsC = {};
  for (const t of activeTickers) {
    coreBudgetsC[t] = coreBudgetC * (activeCapped[t] / 100);
  }

  const coreRoutingC = routeAllocationsToAccounts(
    coreBudgetsC,
    coreBudgetC,
    portfolioState,
    mergedProfile,
    coreMarket,
    taxRules
  );

  const mergedBudgetsC = { ...coreRoutingC.accountBudgets };
  for (const ro of aiRadarOrders) {
    mergedBudgetsC[ro.account] = (mergedBudgetsC[ro.account] || 0) + ro.amountKrw;
  }
  const combinedRoutingC = finalizeRouting(
    [...aiRadarOrders, ...coreRoutingC.orders],
    mergedBudgetsC,
    budget
  );

  const aiMeta = {
    model: aiAllocation.model || "gemini-helium",
    headline: aiAllocation.headline || "Gemini AI 맞춤 배분안",
    market_stance: aiAllocation.market_stance || "BALANCED",
    ai_generated: Boolean(aiAllocation.ai_generated),
    generated_at_kst: aiAllocation.generated_at_kst || "",
    disclaimer: aiAllocation.disclaimer || "참고용 AI 분석 배분안이며 투자 권유가 아닙니다.",
    radar_pick_reason: aiRadarPickRaw?.reason || ""
  };

  const reasonsC = Array.isArray(aiAllocation.rationale) && aiAllocation.rationale.length > 0
    ? [...aiAllocation.rationale]
    : ["오늘의 거시 지표와 코어 5종 정량 신호를 종합해 배분했습니다."];
  if (existingCoreVal > 0 && sumAiDeficits > 0) {
    reasonsC.push("내 현재 코어 보유 평가액을 반영해 AI 목표 비중 대비 부족한 종목에 우선 배정했습니다(개인정보 외부 미전송).");
  }
  reasonsC.push("극단적 몰빵 방지 가드레일(단일 코어 최대 45% · 레이더 최대 25%)이 자동 적용되었습니다.");

  return {
    planType: "C",
    title: `C안 · Gemini AI 추천 (${aiMeta.model})`,
    targetBudgetsByTicker: coreBudgetsC,
    reasons: reasonsC,
    routing: combinedRoutingC,
    riskWarning: riskWarningC,
    cWarning: null,
    radarPicks: aiRadarSummary,
    aiMeta
  };
}
