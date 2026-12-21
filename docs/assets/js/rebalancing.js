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
  radarBudgetPct: 25, // 10~35% allocated to Plan C radar picks when allowed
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
      lots[lotKey] = { account, ticker, qty: 0, costBasisKrw: 0, lastTxPrice: price };
    }
    const lot = lots[lotKey];
    if (price > 0) lot.lastTxPrice = price;

    if (type === "INIT" || type === "BUY") {
      lot.qty += qty;
      lot.costBasisKrw += qty * price;
      if (type === "BUY" && dateStr.startsWith(currentYear)) {
        holdingsByAccount[account].annualContribKrw += qty * price;
      }
    } else if (type === "SELL") {
      if (lot.qty > 0) {
        const sellQty = Math.min(qty, lot.qty);
        const avgCost = lot.costBasisKrw / lot.qty;
        lot.qty -= sellQty;
        lot.costBasisKrw = Math.max(0, lot.costBasisKrw - avgCost * sellQty);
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
    const dayDiff = lot.qty * (latestPrice - prevPrice);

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

  const totalPnlKrw = totalValueKrw - totalInvestedKrw;
  const totalReturnPct = totalInvestedKrw > 0 ? (totalPnlKrw / totalInvestedKrw) * 100 : 0;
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

  // Optional 25% HRP + 75% user target gentle blend (avoids overriding user risk budget with ~69% bond HRP)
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
      const hrpBlendRatio = 0.25;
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

  // Recompute sell-free deficit shares against blended target weights
  const postTotalValue = portfolioState.totalValueKrw + budget;
  const deficits = {};
  let sumDeficits = 0;
  for (const e of activeEtfs) {
    const curVal = portfolioState.holdingsByTicker[e.ticker]?.valueKrw || 0;
    const deficit = Math.max(0, postTotalValue * baseTargetWeights[e.ticker] - curVal);
    deficits[e.ticker] = deficit;
    sumDeficits += deficit;
  }
  const baseBudgets = {};
  for (const e of activeEtfs) {
    const share = sumDeficits > 0 ? deficits[e.ticker] / sumDeficits : baseTargetWeights[e.ticker];
    baseBudgets[e.ticker] = budget * share;
  }

  const signalBoostMap = { 0: 1.0, 1: 1.12, 2: 1.28, 3: 1.45 };
  let appliedGoldCut = false;
  let appliedFxBonus = false;
  let appliedDefensiveBoost = false;
  const zTiltedNotes = [];

  for (const e of activeEtfs) {
    const baseRatio = baseBudgets[e.ticker] / budget;
    let mult = 1.0;

    const sigLevel = Number(e.signal_level || 0);
    const regime = e.proxy?.signal?.trend_regime || "ABOVE_200D";
    if (regime === "BELOW_200D_FALLING_KNIFE") {
      mult *= Math.min(signalBoostMap[sigLevel] || 1.0, 1.15);
    } else {
      mult *= signalBoostMap[sigLevel] || 1.0;
    }

    if (e.fx_double_discount) {
      mult *= 1.12;
      appliedFxBonus = true;
    }

    const momScore = e.proxy?.momentum_13612w?.score;
    if (typeof momScore === "number" && momScore > 0) {
      mult *= 1.04;
    }

    // Long-term log-trend Z-score tilt (Phase 3)
    const zScore = longtermTs?.assets?.[e.proxy_ticker]?.log_trend?.latest_z_score;
    if (typeof zScore === "number") {
      if (zScore <= -1.0) {
        mult *= 1.15;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 저평가 가점)`);
      } else if (zScore <= -0.5) {
        mult *= 1.07;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 소폭 저평가)`);
      } else if (zScore >= 1.5) {
        mult *= 0.88;
        zTiltedNotes.push(`${e.short_name}(Z=${zScore.toFixed(2)} 과열 감점)`);
      }
    }

    if (
      flags.defensive_core_boost &&
      ["458730", "0085N0", "411060"].includes(e.ticker)
    ) {
      mult *= 1.25;
      appliedDefensiveBoost = true;
    }

    if (
      e.ticker === "411060" &&
      (flags.krx_gold_overheated || e.krx_gold_premium_overheated)
    ) {
      mult *= 0.35;
      appliedGoldCut = true;
    }

    scores[e.ticker] = Math.max(0.01, baseRatio * mult);
  }

  const sumScores = Object.values(scores).reduce((s, v) => s + v, 0);
  const planBBudgets = {};
  for (const e of activeEtfs) {
    planBBudgets[e.ticker] = budget * (scores[e.ticker] / sumScores);
  }

  if (usedHrpBlend) {
    reasonsB.push(
      `내 목표 비중 75% + ${isEquityOnly ? "주식 3종 HRP" : "코어 5종 HRP"} 위험균형 25%를 완만하게 블렌딩했습니다.`
    );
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
 * Calculates Plan A (Target Deficit), Plan B (Quantitative Tilting), or Plan C (Opportunity Radar).
 */
export function calculateRebalancing(
  amountKrw,
  planType,
  portfolioState,
  profile,
  coreMarket,
  taxRules,
  radarSignals = null,
  longtermTs = null
) {
  const mergedProfile = mergeProfile(profile);
  const budget = Math.max(0, Math.round(Number(amountKrw || 0)));
  const coreEtfs = coreMarket?.core_etfs || [];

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
      cWarning: null,
      radarPicks: []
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

  // Step 1: Plan A base allocation
  const postTotalValue = portfolioState.totalValueKrw + budget;
  const deficits = {};
  let sumDeficits = 0;

  for (const e of activeEtfs) {
    const curVal = portfolioState.holdingsByTicker[e.ticker]?.valueKrw || 0;
    const idealVal = postTotalValue * normWeights[e.ticker];
    const deficit = Math.max(0, idealVal - curVal);
    deficits[e.ticker] = deficit;
    sumDeficits += deficit;
  }

  const planABudgets = {};
  for (const e of activeEtfs) {
    const share = sumDeficits > 0 ? deficits[e.ticker] / sumDeficits : normWeights[e.ticker];
    planABudgets[e.ticker] = budget * share;
  }

  if (planType === "A") {
    const routing = routeAllocationsToAccounts(
      planABudgets,
      budget,
      portfolioState,
      mergedProfile,
      coreMarket,
      taxRules
    );
    return {
      planType: "A",
      title: "A안 · 목표 비중 정석 (안전빵)",
      targetBudgetsByTicker: planABudgets,
      reasons: [
        "매도 없이 현재 평가액 대비 목표 비중에 가장 부족한 코어 종목을 기계적으로 채웁니다."
      ],
      routing,
      cWarning: null,
      radarPicks: []
    };
  }

  // Step 2: Plan B quantitative tilting (Phase 3 HRP + log-trend Z-score enabled)
  const { planBBudgets, reasonsB } = computePlanBWeightsAndBudgets(
    budget,
    activeEtfs,
    normWeights,
    portfolioState,
    coreMarket,
    longtermTs
  );

  if (planType === "B") {
    const routingB = routeAllocationsToAccounts(
      planBBudgets,
      budget,
      portfolioState,
      mergedProfile,
      coreMarket,
      taxRules
    );
    return {
      planType: "B",
      title: "B안 · 정량 틸팅 (HRP·Z-score·선행지표)",
      targetBudgetsByTicker: planBBudgets,
      reasons: reasonsB,
      routing: routingB,
      cWarning: null,
      radarPicks: []
    };
  }

  // Step 3: Plan C (Opportunity Radar + Core Plan B hybrid with HMM >= 60% crisis gate)
  const creditAlert = Boolean(
    coreMarket?.regime_flags?.credit_crunch_alert ||
      radarSignals?.macro_context?.credit_crunch_alert
  );
  const hmmCrisisProb = Number(longtermTs?.hmm_regime?.crisis_prob_pct ?? 0);
  const hmmCrisisThreshold = Number(longtermTs?.hmm_regime?.crisis_threshold_pct ?? 60);
  const hmmCrisisAlert = Boolean(
    longtermTs?.hmm_regime?.crisis_alert || hmmCrisisProb >= hmmCrisisThreshold
  );
  const strongOps = (radarSignals?.strong_opportunities || []).filter(
    (item) => item?.passed_fundamental !== false && Number(item?.total_score || 0) >= 75
  );

  if (!radarSignals || creditAlert || hmmCrisisAlert || strongOps.length === 0) {
    let cWarning;
    const riskTriggers = [];
    if (creditAlert) riskTriggers.push("HYG/IEF 신용경색 경보");
    if (hmmCrisisAlert) riskTriggers.push(`HMM 고변동 위기 확률 ${hmmCrisisProb.toFixed(1)}%(≥${hmmCrisisThreshold}%)`);

    if (!radarSignals) {
      cWarning = "기회포착 레이더(radar_signals.json) 데이터를 불러오지 못해 B안으로 표시합니다.";
    } else if (riskTriggers.length > 0) {
      cWarning =
        `${riskTriggers.join(" + ")} 발동 중 — 거시 리스크 확대로 개별주·섹터 공격 진입(C안)을 차단하고 B안을 권장합니다.`;
    } else {
      cWarning =
        "현재 F-Score 통과 및 75점 이상 강력 기회 종목이 없어 억지 추천을 차단했습니다 → B안 권장";
    }

    const routingFallback = routeAllocationsToAccounts(
      planBBudgets,
      budget,
      portfolioState,
      mergedProfile,
      coreMarket,
      taxRules
    );
    return {
      planType: "C",
      title: "C안 · 기회포착 레이더 (B안 안전 전환)",
      targetBudgetsByTicker: planBBudgets,
      reasons: [cWarning, ...reasonsB],
      routing: routingFallback,
      cWarning,
      radarPicks: []
    };
  }

  // Allocate 10~35% (default 25%) to top 1-2 strong radar picks, remainder to Plan B core
  const radarPct = Math.min(35, Math.max(10, Number(mergedProfile.radarBudgetPct ?? 25)));
  const targetRadarBudget = Math.round((budget * radarPct) / 100);
  const topPicks = strongOps.slice(0, 2);
  const pickWeights = topPicks.length === 2 ? [0.6, 0.4] : [1.0];
  const krwRate = Number(coreMarket?.macro?.["KRW=X"]?.value || 1350);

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
    coreScaledBudgets[e.ticker] = (planBBudgets[e.ticker] / budget) * coreBudget;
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
      : "투입 금액 내 매수 가능 단주 미달로 코어 B안으로 전액 이관";

  return {
    planType: "C",
    title: `C안 · 기회포착 레이더 ${radarPct}% + 코어 B안 ${100 - radarPct}%`,
    targetBudgetsByTicker: coreScaledBudgets,
    reasons: [
      `기회포착 레이더 75점 이상 최상위 종목(${pickDesc})에 우선 배정하고 잔여 자금은 B안으로 배분합니다.`,
      ...reasonsB
    ],
    routing: combinedRouting,
    cWarning: null,
    radarPicks: radarPicksSummary
  };
}
