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
  radarBudgetPct: 25,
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

/**
 * Checks whether today (KST) matches the regular monthly buy day (default 9th,
 * shifted to Friday if Sat, or Monday if Sun).
 */
export function getRegularDcaInfo(profile, now = new Date()) {
  const kst = getKstNow(now);
  const year = kst.getFullYear();
  const month = kst.getMonth();
  const configuredDay = Math.min(28, Math.max(1, Number(profile?.regularBuyDay || 9)));

  const target = new Date(year, month, configuredDay);
  const dow = target.getDay(); // 0=Sun, 6=Sat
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
export function computePortfolioState(transactions, profile, coreMarket, taxRules, now = new Date()) {
  const mergedProfile = mergeProfile(profile);
  const currentYear = String(getKstNow(now).getFullYear());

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

  const holdingsByTicker = {};
  const holdingsByAccount = {
    PENSION: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.PENSION || 0) },
    IRP: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.IRP || 0), riskyValueKrw: 0, safeValueKrw: 0 },
    ISA: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.ISA || 0) },
    GENERAL: { valueKrw: 0, investedKrw: 0, annualContribKrw: Number(mergedProfile.manualAnnualContrib.GENERAL || 0) }
  };

  // Track position lots per (account, ticker)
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
      lots[lotKey] = { account, ticker, qty: 0, costBasisKrw: 0 };
    }
    const lot = lots[lotKey];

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
    const latestPrice = priceMap[lot.ticker] || 0;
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
        todayPnlKrw: 0,
        weightPct: 0
      };
    }
    holdingsByTicker[lot.ticker].qty += lot.qty;
    holdingsByTicker[lot.ticker].costBasisKrw += lot.costBasisKrw;
    holdingsByTicker[lot.ticker].valueKrw += val;
    holdingsByTicker[lot.ticker].todayPnlKrw += dayDiff;
  }

  for (const item of Object.values(holdingsByTicker)) {
    item.weightPct = totalValueKrw > 0 ? (item.valueKrw / totalValueKrw) * 100 : 0;
    item.avgPriceKrw = item.qty > 0 ? item.costBasisKrw / item.qty : 0;
    item.returnPct =
      item.costBasisKrw > 0
        ? ((item.valueKrw - item.costBasisKrw) / item.costBasisKrw) * 100
        : 0;
  }

  const totalPnlKrw = totalValueKrw - totalInvestedKrw;
  const totalReturnPct = totalInvestedKrw > 0 ? (totalPnlKrw / totalInvestedKrw) * 100 : 0;
  const prevTotalValue = totalValueKrw - todayPnlKrw;
  const todayReturnPct = prevTotalValue > 0 ? (todayPnlKrw / prevTotalValue) * 100 : 0;

  // Tax limits from tax_rules.json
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

  // Stage 1: Compute per-account cash budgets
  const accountBudgets = { PENSION: 0, IRP: 0, ISA: 0, GENERAL: 0 };
  let pensionPool = Math.min(maxPensionTotal, limits.combinedPensionRemainingKrw);

  const safeTickerBudget = Number(targetBudgetsByTicker["0085N0"] || 0);

  if (irpEnabled && pensionPool > 0) {
    // Route IRP safe-slot demand first, up to combined credit limit or pensionPool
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

  let nonPensionPool = Math.max(0, amountKrw - (accountBudgets.PENSION + accountBudgets.IRP));
  const isaCap = Math.min(nonPensionPool, limits.isaAnnualRemainingKrw);
  accountBudgets.ISA = isaCap;
  accountBudgets.GENERAL = Math.max(0, nonPensionPool - isaCap);

  // Track IRP 70% risky / 30% safe rule including existing IRP holdings
  const existingIrpRisky = portfolioState.holdingsByAccount?.IRP?.riskyValueKrw || 0;
  const existingIrpSafe = portfolioState.holdingsByAccount?.IRP?.safeValueKrw || 0;
  let irpRiskyNew = 0;
  let irpSafeNew = 0;

  const accountRemaining = { ...accountBudgets };
  const orders = [];

  // Stage 2: Route safe-slot asset (0085N0) first so IRP safe cushion is established,
  // then income/dividend (458730), then gold (411060), then growth equities (379800, 379810).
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
        // Enforce IRP 70% risky asset limit (411060 gold counts as RISKY!)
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
        amountKrw: spend
      });
    }

    // Fallback pass if residual need can afford >= 1 share in any account with cash left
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
            amountKrw: spend
          });
        }
      }
    }
  }

  // Group orders by account for clean display
  const groupedByAccount = {};
  for (const acc of ACCOUNT_ORDER) {
    const accOrders = orders.filter((o) => o.account === acc);
    if (accOrders.length > 0) {
      groupedByAccount[acc] = {
        account: acc,
        accountLabel: ACCOUNT_LABELS[acc],
        plannedBudgetKrw: accountBudgets[acc],
        spentKrw: accOrders.reduce((s, o) => s + o.amountKrw, 0),
        leftoverKrw: Math.max(0, accountRemaining[acc]),
        items: accOrders
      };
    }
  }

  const totalSpentKrw = orders.reduce((s, o) => s + o.amountKrw, 0);
  const leftoverKrw = Math.max(0, amountKrw - totalSpentKrw);

  return {
    accountBudgets,
    orders,
    groupedByAccount,
    totalSpentKrw,
    leftoverKrw
  };
}

/**
 * Calculates Plan A (Target Deficit), Plan B (Quantitative Tilting), or Plan C (Phase 2 Radar).
 */
export function calculateRebalancing(
  amountKrw,
  planType,
  portfolioState,
  profile,
  coreMarket,
  taxRules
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
      cWarning: null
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

  // Step 1: Plan A base allocation (sell-free target deficit)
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

  const reasonsA = [
    "매도 없이 현재 평가액 대비 목표 비중에 가장 부족한 코어 종목을 기계적으로 채웁니다."
  ];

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
      reasons: reasonsA,
      routing,
      cWarning: null
    };
  }

  // Step 2: Plan B quantitative tilting
  const flags = coreMarket?.regime_flags || {};
  const scores = {};
  const reasonsB = [];

  const signalBoostMap = { 0: 1.0, 1: 1.12, 2: 1.28, 3: 1.45 };
  let appliedGoldCut = false;
  let appliedFxBonus = false;
  let appliedDefensiveBoost = false;

  for (const e of activeEtfs) {
    const baseRatio = planABudgets[e.ticker] / budget;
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

    // Defensive core reinforcement on credit crunch or copper/gold risk-off
    if (
      flags.defensive_core_boost &&
      ["458730", "0085N0", "411060"].includes(e.ticker)
    ) {
      mult *= 1.25;
      appliedDefensiveBoost = true;
    }

    // KRX gold kimchi premium overheat cut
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

  const routingB = routeAllocationsToAccounts(
    planBBudgets,
    budget,
    portfolioState,
    mergedProfile,
    coreMarket,
    taxRules
  );

  if (planType === "C") {
    const cWarning = flags.credit_crunch_alert
      ? "HYG/IEF 신용경색 경보 발동 + Phase 2 기회포착 레이더 미연동 상태 → 거시 리스크 방어를 위해 B안 권장"
      : "Phase 2 기회포착 레이더(radar_signals.json) 연동 전이므로 현재는 B안(정량 틸팅) 배분안을 표시합니다.";

    return {
      planType: "C",
      title: "C안 · 기회포착 레이더 공격안 (Phase 2 연동 예정)",
      targetBudgetsByTicker: planBBudgets,
      reasons: [cWarning, ...reasonsB],
      routing: routingB,
      cWarning
    };
  }

  return {
    planType: "B",
    title: "B안 · 정량 틸팅 (거시·선행지표 연동)",
    targetBudgetsByTicker: planBBudgets,
    reasons: reasonsB,
    routing: routingB,
    cWarning: null
  };
}
