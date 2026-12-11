import {
  handleRedirectStartup,
  signInWithGoogle,
  signOutUser,
  subscribeAuth,
  createDataStore,
  hasGuestLocalData
} from "./firebase-config.js";
import {
  ACCOUNT_LABELS,
  ACCOUNT_ORDER,
  DEFAULT_PROFILE,
  mergeProfile,
  getKstDateString,
  getRegularDcaInfo,
  computePortfolioState,
  calculateRebalancing
} from "./rebalancing.js";
import { ChartManager } from "./charts.js";

// ---------------------------------------------------------------------------
// App State
// ---------------------------------------------------------------------------
const state = {
  activeTab: "home", // home | radar | timeseries | settings
  selectorSubTab: "core", // core | macro
  chartSelection: { kind: "PORTFOLIO" }, // PORTFOLIO | ETF | PROXY | MACRO | GOLD_PREMIUM | LEADING
  planType: "B", // A | B | C
  calcAmountKrw: 500000,
  coreMarket: null,
  taxRules: null,
  user: null,
  dataStore: null,
  profile: mergeProfile(null),
  transactions: [],
  cash: {},
  portfolio: null,
  lastPlanResult: null,
  editingTxId: null
};

let chartManager = null;

// ---------------------------------------------------------------------------
// Formatting & UI Utilities
// ---------------------------------------------------------------------------
function fmtKrw(n) {
  return `₩${Math.round(Number(n || 0)).toLocaleString("ko-KR")}`;
}

function fmtSignedKrw(n) {
  const v = Math.round(Number(n || 0));
  return `${v >= 0 ? "+" : "-"}₩${Math.abs(v).toLocaleString("ko-KR")}`;
}

function fmtPct(n, digits = 2) {
  const v = Number(n || 0);
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(message, isError = false) {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${isError ? "error" : ""}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function badgeClassForStatus(status) {
  switch (String(status || "").toUpperCase()) {
    case "ALERT":
    case "OVERHEAT":
    case "3":
      return "badge-alert";
    case "WATCH":
    case "CAUTION":
    case "DEFENSIVE":
    case "1":
    case "2":
      return "badge-watch";
    case "NORMAL":
    case "DISCOUNT":
    case "0":
      return "badge-normal";
    default:
      return "badge-muted";
  }
}

function signalBadgeClass(level) {
  if (level >= 3) return "badge-alert";
  if (level === 2) return "badge-watch";
  if (level === 1) return "badge-accent";
  return "badge-normal";
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("./sw.js", { scope: "./" });
  } catch (err) {
    console.warn("[SW] Registration skipped:", err);
  }
}

async function fetchStaticJson() {
  const [coreRes, taxRes] = await Promise.all([
    fetch("./data/core_market.json"),
    fetch("./data/tax_rules.json")
  ]);
  if (!coreRes.ok) throw new Error("core_market.json 로드 실패");
  if (!taxRes.ok) throw new Error("tax_rules.json 로드 실패");
  state.coreMarket = await coreRes.json();
  state.taxRules = await taxRes.json();
}

function recomputeAndRender() {
  if (!state.coreMarket || !state.taxRules) return;
  state.portfolio = computePortfolioState(
    state.transactions,
    state.profile,
    state.coreMarket,
    state.taxRules
  );
  renderHeaderAndAuth();
  renderHomeView();
  renderRadarView();
  renderTimeseriesView();
  renderSettingsView();
}

async function loadUserWorkspace(user) {
  state.user = user;
  state.dataStore = createDataStore(user);
  const loaded = await state.dataStore.loadAll();

  if (user && !loaded.profile && loaded.transactions.length === 0 && hasGuestLocalData()) {
    const imported = await state.dataStore.importGuestToCloud();
    if (imported) {
      const reloaded = await state.dataStore.loadAll();
      state.profile = mergeProfile(reloaded.profile);
      state.transactions = reloaded.transactions;
      state.cash = reloaded.cash;
      showToast("로컬 미리보기 데이터를 구글 계정에 동기화했습니다.");
      recomputeAndRender();
      return;
    }
  }

  state.profile = mergeProfile(loaded.profile);
  state.transactions = loaded.transactions;
  state.cash = loaded.cash;

  const dcaInfo = getRegularDcaInfo(state.profile);
  state.calcAmountKrw = dcaInfo.defaultAmount;
  const amountInput = document.getElementById("calc-amount-input");
  if (amountInput) amountInput.value = String(state.calcAmountKrw);

  recomputeAndRender();
}

// ---------------------------------------------------------------------------
// Navigation & Auth Header Rendering
// ---------------------------------------------------------------------------
function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".view-section").forEach((el) => {
    el.classList.toggle("active", el.id === `view-${tab}`);
  });
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
}

function renderHeaderAndAuth() {
  const user = state.user;
  const isCloud = Boolean(user);
  const nameText = user ? user.displayName || user.email || "Google 사용자" : "게스트 미리보기";
  const statusText = isCloud ? "Firestore 실시간 동기화" : "로컬 저장 모드";
  const initials = (nameText[0] || "G").toUpperCase();

  const avatarEl = document.getElementById("sidebar-avatar");
  if (avatarEl) {
    avatarEl.innerHTML = user?.photoURL
      ? `<img src="${escapeHtml(user.photoURL)}" alt="avatar" />`
      : escapeHtml(initials);
  }
  const nameEl = document.getElementById("sidebar-account-name");
  if (nameEl) nameEl.textContent = nameText;

  const syncEl = document.getElementById("sidebar-sync-status");
  if (syncEl) {
    syncEl.textContent = statusText;
    syncEl.className = `sync-status ${isCloud ? "synced" : "guest"}`;
  }

  const authBtn = document.getElementById("auth-action-btn");
  if (authBtn) {
    authBtn.textContent = isCloud ? "로그아웃" : "Google 로그인";
    authBtn.className = isCloud ? "btn btn-outline btn-sm" : "btn btn-primary btn-sm";
  }

  const mobileAuthBtn = document.getElementById("mobile-auth-btn");
  if (mobileAuthBtn) {
    mobileAuthBtn.textContent = isCloud ? "동기화됨" : "Google 로그인";
    mobileAuthBtn.className = isCloud ? "btn btn-outline btn-sm" : "btn btn-primary btn-sm";
  }

  const syncTimeEl = document.getElementById("market-updated-at");
  if (syncTimeEl && state.coreMarket) {
    const dt = state.coreMarket.generated_at_kst?.replace("T", " ").slice(0, 16) || "-";
    syncTimeEl.textContent = `시세 기준: ${dt} KST`;
  }
}

// ---------------------------------------------------------------------------
// Home View
// ---------------------------------------------------------------------------
function renderHomeView() {
  const p = state.portfolio;
  const core = state.coreMarket;
  if (!p || !core) return;

  // Regular 9th-of-month banner & Credit crunch alert banner
  const bannersEl = document.getElementById("home-banners");
  const dcaInfo = getRegularDcaInfo(state.profile);
  const banners = [];
  if (dcaInfo.isRegularDay) {
    banners.push(`
      <div class="alert-banner">
        <span>📅 <strong>매월 ${dcaInfo.configuredDay}일 정기 매수일(${dcaInfo.effectiveDay}일 실행)</strong> — 기본 적립금 ${fmtKrw(dcaInfo.defaultAmount)} 자동 세팅됨</span>
        <span class="status-dot-badge badge-accent">100% 투입 원칙</span>
      </div>
    `);
  }
  if (core.regime_flags?.credit_crunch_alert) {
    banners.push(`
      <div class="alert-banner danger">
        <span>🚨 <strong>신용경색 경보 (HYG/IEF)</strong> — 하이일드 채권 스프레드 악화로 B안 방어 코어 자동 보강 중</span>
        <button class="btn btn-outline btn-sm" data-leading-jump="credit_risk">지표 보기</button>
      </div>
    `);
  }
  bannersEl.innerHTML = banners.join("");
  bannersEl.querySelectorAll("[data-leading-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.chartSelection = { kind: "LEADING", key: btn.dataset.leadingJump };
      renderMainChart();
      renderSelectorList();
      renderLeadingStrip();
    });
  });

  // KPI Bar (4 cards)
  const kpiEl = document.getElementById("home-kpi-grid");
  const totalCls = p.totalPnlKrw >= 0 ? "positive" : "negative";
  const dayCls = p.todayPnlKrw >= 0 ? "positive" : "negative";
  const pensionRemLabel = state.profile.irpEnabled
    ? `연금+IRP ${Math.round(p.limits.irpCombinedCreditRemainingKrw / 10000).toLocaleString()}만`
    : `연금저축 ${Math.round(p.limits.pensionTaxCreditRemainingKrw / 10000).toLocaleString()}만`;
  const isaRemLabel = `ISA ${Math.round(p.limits.isaAnnualRemainingKrw / 10000).toLocaleString()}만`;

  kpiEl.innerHTML = `
    <div class="summary-card">
      <div class="summary-label">총 평가자산</div>
      <div class="summary-value tabular-nums">${fmtKrw(p.totalValueKrw)}</div>
      <div class="summary-sub tabular-nums">원금 ${fmtKrw(p.totalInvestedKrw)}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">누적 수익률 / 손익</div>
      <div class="summary-value tabular-nums ${totalCls}">${fmtPct(p.totalReturnPct)}</div>
      <div class="summary-sub tabular-nums ${totalCls}">${fmtSignedKrw(p.totalPnlKrw)}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">오늘 손익</div>
      <div class="summary-value tabular-nums ${dayCls}">${fmtSignedKrw(p.todayPnlKrw)}</div>
      <div class="summary-sub tabular-nums ${dayCls}">${fmtPct(p.todayReturnPct)}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">올해 세액공제·납입 잔여 한도</div>
      <div class="summary-value tabular-nums" style="font-size:1.05rem;">${pensionRemLabel}</div>
      <div class="summary-sub tabular-nums">${isaRemLabel}</div>
    </div>
  `;

  renderLeadingStrip();
  renderMainChart();
  renderSelectorList();
  renderRebalancingResult();
}

function renderLeadingStrip() {
  const leading = state.coreMarket?.leading_indicators || {};
  const stripEl = document.getElementById("leading-strip");
  const items = [
    { key: "credit_risk", shortName: "신용 (HYG/IEF)" },
    { key: "yield_spread", shortName: "금리차 (10Y-3M)" },
    { key: "market_breadth", shortName: "시장폭 (RSP/SPY)" },
    { key: "copper_gold_ratio", shortName: "경기 (구리/금)" }
  ];

  stripEl.innerHTML = items
    .map(({ key, shortName }) => {
      const ind = leading[key];
      if (!ind) return "";
      const isSelected =
        state.chartSelection.kind === "LEADING" && state.chartSelection.key === key;
      const valText =
        key === "copper_gold_ratio"
          ? `${ind.value_x1000} (×1000)`
          : key === "yield_spread"
            ? `${ind.value >= 0 ? "+" : ""}${ind.value}%p`
            : `${ind.value}`;
      return `
        <button class="leading-pill ${isSelected ? "active" : ""}" data-leading-key="${key}">
          <div>
            <div class="leading-pill-name">${shortName}</div>
            <div class="leading-pill-val tabular-nums">${valText} · ${ind.as_of_date}</div>
          </div>
          <span class="status-dot-badge ${badgeClassForStatus(ind.status)}">${escapeHtml(ind.badge)}</span>
        </button>
      `;
    })
    .join("");

  stripEl.querySelectorAll("[data-leading-key]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.chartSelection = { kind: "LEADING", key: btn.dataset.leadingKey };
      renderLeadingStrip();
      renderMainChart();
      renderSelectorList();
    });
  });
}

function renderMainChart() {
  const canvas = document.getElementById("main-chart-canvas");
  if (!canvas || !state.coreMarket) return;
  if (!chartManager) {
    chartManager = new ChartManager(canvas);
  }

  const titleEl = document.getElementById("chart-title");
  const metricsEl = document.getElementById("chart-metrics-row");
  const backBtn = document.getElementById("chart-back-portfolio-btn");
  const sel = state.chartSelection;

  if (sel.kind === "PORTFOLIO") {
    backBtn.style.visibility = "hidden";
    titleEl.textContent = "내 재산 변동 그래프 (1년)";
    const res = chartManager.renderPortfolio(state.transactions, state.coreMarket);
    metricsEl.innerHTML = res.emptyPortfolio
      ? `<span class="metric-chip">거래 이력이 비어 있어 대표 지수(KODEX 미국S&P500)를 임시 표시합니다. 우측 또는 <strong>+ 빠른 매수 기록</strong>으로 초기 잔고를 입력해 보세요.</span>`
      : `<span class="metric-chip">총 평가자산 <strong class="tabular-nums">${fmtKrw(state.portfolio.totalValueKrw)}</strong></span>
         <span class="metric-chip">누적 원금 <strong class="tabular-nums">${fmtKrw(state.portfolio.totalInvestedKrw)}</strong></span>
         <span class="metric-chip">수령 분배금 <strong class="tabular-nums">${fmtKrw(state.portfolio.totalDividendsKrw)}</strong></span>`;
    return;
  }

  backBtn.style.visibility = "visible";

  if (sel.kind === "ETF") {
    const etf = state.coreMarket.core_etfs.find((e) => e.ticker === sel.ticker);
    if (!etf) return;
    titleEl.textContent = `${etf.name} (${etf.ticker}) · 원조 프록시 ${etf.proxy_ticker}`;
    chartManager.renderSeries({
      label: `${etf.short_name} (원화 종가)`,
      history: etf.domestic.history_1y,
      unit: "KRW",
      decimals: 0
    });
    const prx = etf.proxy;
    metricsEl.innerHTML = `
      <span class="metric-chip">국내 종가 <strong>${fmtKrw(etf.domestic.close)}</strong> (${etf.domestic.as_of_date})</span>
      <span class="metric-chip">프록시 52주 MDD <strong class="negative">${prx.mdd_52w_pct}%</strong></span>
      <span class="metric-chip">RSI(14) <strong>${prx.rsi_14 ?? "-"}</strong></span>
      <span class="metric-chip">200일 이격 <strong>${fmtPct(prx.disparity_200_pct)}</strong></span>
      <span class="metric-chip">13612W <strong>${prx.momentum_13612w?.score_pct ?? "-"}%</strong></span>
    `;
    return;
  }

  if (sel.kind === "PROXY") {
    const etf = state.coreMarket.core_etfs.find((e) => e.proxy_ticker === sel.symbol);
    if (!etf) return;
    const prx = etf.proxy;
    titleEl.textContent = `${etf.proxy_name} (${etf.proxy_ticker})`;
    chartManager.renderSeries({
      label: `${etf.proxy_ticker} (수정주가)`,
      history: prx.history_1y,
      unit: "",
      decimals: 2
    });
    metricsEl.innerHTML = `
      <span class="metric-chip">종가 <strong>${prx.close}</strong> (${prx.as_of_date})</span>
      <span class="metric-chip">52주 MDD <strong class="negative">${prx.mdd_52w_pct}%</strong></span>
      <span class="metric-chip">RSI(14) <strong>${prx.rsi_14 ?? "-"}</strong></span>
      <span class="metric-chip">200일선 이격 <strong>${fmtPct(prx.disparity_200_pct)}</strong></span>
      <span class="metric-chip">신호 <strong>${etf.signal_level}단계 (${etf.signal_label})</strong></span>
    `;
    return;
  }

  if (sel.kind === "MACRO") {
    const m = state.coreMarket.macro[sel.symbol];
    if (!m) return;
    titleEl.textContent = `${m.name} (${m.ticker})`;
    chartManager.renderSeries({
      label: m.name,
      history: m.history_1y,
      unit: m.unit === "KRW" ? "KRW" : m.unit === "%" ? "%" : "",
      decimals: m.unit === "KRW" ? 0 : 2
    });
    metricsEl.innerHTML = `
      <span class="metric-chip">현재값 <strong>${m.value}${m.unit}</strong> (${m.as_of_date})</span>
      <span class="metric-chip">전일 대비 <strong>${fmtPct(m.change_1d_pct)}</strong></span>
      <span class="metric-chip">200일선 <strong>${m.sma_200 ?? "-"}</strong></span>
    `;
    return;
  }

  if (sel.kind === "GOLD_PREMIUM") {
    const g = state.coreMarket.krx_gold_premium;
    titleEl.textContent = "KRX 금현물 상대 괴리율 (김치프리미엄 %)";
    chartManager.renderSeries({
      label: "KRX 금 상대 괴리율 (%)",
      history: g.history_1y,
      unit: "%",
      showHigh52w: false,
      decimals: 2
    });
    metricsEl.innerHTML = `
      <span class="metric-chip">상대 괴리율 <strong>${fmtPct(g.estimated_premium_pct)}</strong></span>
      <span class="metric-chip">20일 괴리 <strong>${fmtPct(g.spread_20d_pct)}</strong></span>
      <span class="metric-chip">국제 g당 기준가 <strong>${fmtKrw(g.intl_gold_krw_per_gram)}</strong></span>
      <span class="metric-chip">판정 <strong>${escapeHtml(g.badge)}</strong></span>
    `;
    return;
  }

  if (sel.kind === "LEADING") {
    const ind = state.coreMarket.leading_indicators[sel.key];
    if (!ind) return;
    titleEl.textContent = `${ind.name}`;
    chartManager.renderSeries({
      label: sel.key === "copper_gold_ratio" ? `${ind.pair} (×1000)` : ind.pair,
      history: ind.history_1y,
      unit: sel.key === "yield_spread" ? "%p" : "",
      showHigh52w: false,
      decimals: sel.key === "yield_spread" ? 3 : 4
    });
    metricsEl.innerHTML = `
      <span class="metric-chip">현재값 <strong>${sel.key === "copper_gold_ratio" ? ind.value_x1000 : ind.value}</strong> (${ind.as_of_date})</span>
      <span class="metric-chip">상태 <strong>${escapeHtml(ind.badge)}</strong></span>
    `;
  }
}

function renderSelectorList() {
  const listEl = document.getElementById("selector-list");
  const core = state.coreMarket;
  const p = state.portfolio;
  if (!listEl || !core || !p) return;

  document.querySelectorAll("[data-selector-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.selectorTab === state.selectorSubTab);
  });

  if (state.selectorSubTab === "core") {
    listEl.innerHTML = core.core_etfs
      .map((etf) => {
        const held = p.holdingsByTicker[etf.ticker];
        const heldWeight = held ? `${held.weightPct.toFixed(1)}%` : "0.0%";
        const targetW = Number(state.profile.targetWeights[etf.ticker] ?? 0);
        const dayCls = etf.domestic.change_1d_pct >= 0 ? "positive" : "negative";
        const isActive =
          state.chartSelection.kind === "ETF" && state.chartSelection.ticker === etf.ticker;

        const extraBadges = [];
        if (etf.fx_double_discount) {
          extraBadges.push(`<span class="status-dot-badge badge-accent">환율 이중할인</span>`);
        }
        if (etf.ticker === "411060") {
          const prem = core.krx_gold_premium;
          extraBadges.push(
            `<span class="status-dot-badge ${badgeClassForStatus(prem.status)}">${escapeHtml(prem.badge)} (${fmtPct(prem.estimated_premium_pct)})</span>`
          );
        }

        return `
          <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="ETF" data-select-id="${etf.ticker}">
            <div class="selector-left">
              <div class="selector-name-line">
                <span class="selector-title">${escapeHtml(etf.name)}</span>
                <span class="selector-ticker">${etf.ticker} · 목표 ${targetW}% / 보유 ${heldWeight}</span>
              </div>
              <div class="selector-badges">
                <span class="status-dot-badge ${signalBadgeClass(etf.signal_level)}">${etf.signal_level}단계 · ${escapeHtml(etf.signal_label)}</span>
                <span class="status-dot-badge badge-muted">본토 MDD ${etf.proxy.mdd_52w_pct}%</span>
                ${extraBadges.join("")}
              </div>
            </div>
            <div class="selector-right tabular-nums">
              <div class="selector-price">${fmtKrw(etf.domestic.close)}</div>
              <div class="selector-sub ${dayCls}">${fmtPct(etf.domestic.change_1d_pct)}</div>
            </div>
          </button>
        `;
      })
      .join("");
  } else {
    const proxyRows = core.core_etfs.map((etf) => {
      const isActive =
        state.chartSelection.kind === "PROXY" && state.chartSelection.symbol === etf.proxy_ticker;
      const dayCls = etf.proxy.change_1d_pct >= 0 ? "positive" : "negative";
      return `
        <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="PROXY" data-select-id="${etf.proxy_ticker}">
          <div class="selector-left">
            <div class="selector-name-line">
              <span class="selector-title">${escapeHtml(etf.proxy_ticker)}</span>
              <span class="selector-ticker">${escapeHtml(etf.proxy_name)}</span>
            </div>
            <div class="selector-badges">
              <span class="status-dot-badge badge-muted">MDD ${etf.proxy.mdd_52w_pct}%</span>
              <span class="status-dot-badge badge-muted">RSI ${etf.proxy.rsi_14 ?? "-"}</span>
            </div>
          </div>
          <div class="selector-right tabular-nums">
            <div class="selector-price">${etf.proxy.close}</div>
            <div class="selector-sub ${dayCls}">${fmtPct(etf.proxy.change_1d_pct)}</div>
          </div>
        </button>
      `;
    });

    const macroRows = Object.values(core.macro).map((m) => {
      const isActive =
        state.chartSelection.kind === "MACRO" && state.chartSelection.symbol === m.ticker;
      const dayCls = m.change_1d_pct >= 0 ? "positive" : "negative";
      return `
        <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="MACRO" data-select-id="${m.ticker}">
          <div class="selector-left">
            <div class="selector-name-line">
              <span class="selector-title">${escapeHtml(m.name)}</span>
              <span class="selector-ticker">${escapeHtml(m.ticker)}</span>
            </div>
            <div class="selector-badges">
              <span class="status-dot-badge badge-muted">200일선 ${m.sma_200 ?? "-"}</span>
            </div>
          </div>
          <div class="selector-right tabular-nums">
            <div class="selector-price">${m.value}${m.unit}</div>
            <div class="selector-sub ${dayCls}">${fmtPct(m.change_1d_pct)}</div>
          </div>
        </button>
      `;
    });

    const goldPrem = core.krx_gold_premium;
    const goldActive = state.chartSelection.kind === "GOLD_PREMIUM";
    const goldRow = `
      <button class="selector-row ${goldActive ? "active" : ""}" data-select-kind="GOLD_PREMIUM" data-select-id="GOLD">
        <div class="selector-left">
          <div class="selector-name-line">
            <span class="selector-title">KRX 금현물 괴리율</span>
            <span class="selector-ticker">국제 ${fmtKrw(goldPrem.intl_gold_krw_per_gram)}/g</span>
          </div>
          <div class="selector-badges">
            <span class="status-dot-badge ${badgeClassForStatus(goldPrem.status)}">${escapeHtml(goldPrem.badge)}</span>
          </div>
        </div>
        <div class="selector-right tabular-nums">
          <div class="selector-price">${fmtPct(goldPrem.estimated_premium_pct)}</div>
          <div class="selector-sub">20D ${fmtPct(goldPrem.spread_20d_pct)}</div>
        </div>
      </button>
    `;

    const leadingRows = Object.entries(core.leading_indicators).map(([key, ind]) => {
      const isActive =
        state.chartSelection.kind === "LEADING" && state.chartSelection.key === key;
      return `
        <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="LEADING" data-select-id="${key}">
          <div class="selector-left">
            <div class="selector-name-line">
              <span class="selector-title">${escapeHtml(ind.name)}</span>
            </div>
            <div class="selector-badges">
              <span class="status-dot-badge ${badgeClassForStatus(ind.status)}">${escapeHtml(ind.badge)}</span>
            </div>
          </div>
          <div class="selector-right tabular-nums">
            <div class="selector-price">${key === "copper_gold_ratio" ? ind.value_x1000 : ind.value}</div>
            <div class="selector-sub">${ind.as_of_date}</div>
          </div>
        </button>
      `;
    });

    listEl.innerHTML = [...proxyRows, ...macroRows, goldRow, ...leadingRows].join("");
  }

  listEl.querySelectorAll("[data-select-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.selectKind;
      const id = btn.dataset.selectId;
      if (kind === "ETF") state.chartSelection = { kind: "ETF", ticker: id };
      else if (kind === "PROXY") state.chartSelection = { kind: "PROXY", symbol: id };
      else if (kind === "MACRO") state.chartSelection = { kind: "MACRO", symbol: id };
      else if (kind === "GOLD_PREMIUM") state.chartSelection = { kind: "GOLD_PREMIUM" };
      else if (kind === "LEADING") state.chartSelection = { kind: "LEADING", key: id };

      renderMainChart();
      renderSelectorList();
      renderLeadingStrip();
    });
  });
}

function renderRebalancingResult() {
  if (!state.portfolio || !state.coreMarket || !state.taxRules) return;

  document.querySelectorAll("[data-plan-type]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.planType === state.planType);
  });

  const result = calculateRebalancing(
    state.calcAmountKrw,
    state.planType,
    state.portfolio,
    state.profile,
    state.coreMarket,
    state.taxRules
  );
  state.lastPlanResult = result;

  const container = document.getElementById("rebalancing-output");
  const reasonsHtml = result.reasons
    .map((r) => `<div>• ${escapeHtml(r)}</div>`)
    .join("");

  const groups = Object.values(result.routing.groupedByAccount || {});
  const ordersHtml =
    groups.length > 0
      ? groups
          .map(
            (g) => `
        <div class="order-account-card">
          <div class="order-account-head">
            <span>${escapeHtml(g.accountLabel)} (${g.account})</span>
            <span class="tabular-nums text-sub">${fmtKrw(g.spentKrw)} <span style="color:var(--muted);font-weight:500;">(예정 ${fmtKrw(g.plannedBudgetKrw)})</span></span>
          </div>
          ${g.items
            .map(
              (item) => `
            <div class="order-item">
              <span><strong>${escapeHtml(item.shortName)}</strong> <span style="color:var(--muted);">(${item.ticker})</span></span>
              <span class="tabular-nums"><strong>${item.shares}주</strong> × ${fmtKrw(item.price)} = ${fmtKrw(item.amountKrw)}</span>
            </div>
          `
            )
            .join("")}
        </div>
      `
          )
          .join("")
      : `<div class="reason-list">현재 금액으로는 1주 이상 매수 가능한 주문이 없습니다. 금액을 늘리거나 목표 비중 설정을 확인해 주세요.</div>`;

  const canSave = result.routing.orders.length > 0;

  container.innerHTML = `
    <div class="reason-list">${reasonsHtml}</div>
    ${ordersHtml}
    <div class="order-summary-footer">
      <div class="tabular-nums" style="font-size:0.84rem;">
        실 매수 합계 <strong style="color:var(--accent);">${fmtKrw(result.routing.totalSpentKrw)}</strong>
        · 잔여 예수금 <strong>${fmtKrw(result.routing.leftoverKrw)}</strong>
      </div>
      <button class="btn btn-emerald" id="save-plan-orders-btn" ${canSave ? "" : "disabled"}>
        이 안으로 매수 기록
      </button>
    </div>
  `;

  const saveBtn = document.getElementById("save-plan-orders-btn");
  if (saveBtn) {
    saveBtn.addEventListener("click", async () => {
      if (!state.dataStore || result.routing.orders.length === 0) return;
      saveBtn.disabled = true;
      try {
        const today = getKstDateString();
        const batch = result.routing.orders.map((o) => ({
          date: today,
          account: o.account,
          type: "BUY",
          ticker: o.ticker,
          qty: o.shares,
          price: o.price,
          note: `${state.planType}안 리밸런싱 자동 기록`
        }));
        await state.dataStore.addTransactionsBatch(batch);
        await loadUserWorkspace(state.user);
        showToast(`${batch.length}건의 매수 이력이 저장되었습니다.`);
      } catch (err) {
        console.error(err);
        showToast("매수 기록 저장 중 오류가 발생했습니다.", true);
      } finally {
        saveBtn.disabled = false;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Radar & Timeseries Placeholder Views (Phase 2 / 3)
// ---------------------------------------------------------------------------
function renderRadarView() {
  const el = document.getElementById("radar-content");
  if (!el || !state.coreMarket) return;
  const credit = state.coreMarket.leading_indicators?.credit_risk;
  el.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">기회포착 레이더 (Phase 2 연동 예정)</div>
          <div class="panel-sub">미국 초우량주 20종 + 글로벌·섹터 국내 ETF 15종 · 경량 Piotroski F-Score(4/6 이상) + 100점 정량 스코어링</div>
        </div>
        <span class="status-dot-badge ${badgeClassForStatus(credit?.status)}">선행 안전장치: ${escapeHtml(credit?.badge || "정상")}</span>
      </div>
      <div class="phase-card-grid">
        <div class="summary-card">
          <div class="summary-label">1단계 과락 필터</div>
          <div class="summary-value" style="font-size:1rem;">경량 F-Score (6점 만점)</div>
          <div class="summary-sub">4점 미만 개별주는 낙폭과 무관하게 '실적 주의'로 자동 격리</div>
        </div>
        <div class="summary-card">
          <div class="summary-label">2단계 100점 스코어링</div>
          <div class="summary-value" style="font-size:1rem;">낙폭(40) + 밸류(35) + 변동성 진정(25)</div>
          <div class="summary-sub">75점 이상 종목만 상단 '강력 기회' 카드 노출 및 C안 연결</div>
        </div>
      </div>
    </div>
  `;
}

function renderTimeseriesView() {
  const el = document.getElementById("timeseries-content");
  if (!el || !state.coreMarket) return;
  const rows = state.coreMarket.core_etfs
    .map(
      (e) => `
    <tr>
      <td><strong>${escapeHtml(e.proxy_ticker)}</strong> (${escapeHtml(e.short_name)})</td>
      <td class="tabular-nums">${e.proxy.close}</td>
      <td class="tabular-nums negative">${e.proxy.mdd_52w_pct}%</td>
      <td class="tabular-nums">${fmtPct(e.proxy.disparity_200_pct)}</td>
      <td class="tabular-nums">${e.proxy.momentum_13612w?.score_pct ?? "-"}%</td>
      <td><span class="status-dot-badge ${signalBadgeClass(e.signal_level)}">${e.signal_level}단계 · ${escapeHtml(e.signal_label)}</span></td>
    </tr>
  `
    )
    .join("");

  el.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">장기 시계열 분석 (Phase 3 연동 예정)</div>
          <div class="panel-sub">15–20년 로그 추세 채널(±1σ/±2σ) · STL 20년 계절성 히트맵 · Gaussian HMM 3국면 · 5자산 HRP · 블록 부트스트랩 팬 차트</div>
        </div>
        <span class="status-dot-badge badge-accent">주간 엔진(engine_timeseries.py) 대기</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>원조 프록시</th>
              <th>현재가</th>
              <th>52주 MDD</th>
              <th>200일 이격도</th>
              <th>13612W 모멘텀</th>
              <th>현재 매수 신호</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Settings & Ledger View
// ---------------------------------------------------------------------------
function renderSettingsView() {
  const profile = state.profile;
  const coreEtfs = state.coreMarket?.core_etfs || [];
  const parking = state.coreMarket?.parking_etf;

  // Profile form values
  document.getElementById("set-income-bracket").value = profile.incomeBracket;
  document.getElementById("set-isa-type").value = profile.isaType;
  document.getElementById("set-isa-opened").value = profile.isaOpenedAt || "";
  document.getElementById("set-irp-enabled").checked = Boolean(profile.irpEnabled);
  document.getElementById("set-guardrail").value = String(profile.liquidityGuardrailPct);
  document.getElementById("set-guardrail-val").textContent = `${profile.liquidityGuardrailPct}%`;
  document.getElementById("set-monthly-budget").value = String(profile.monthlyBudgetKrw);
  document.getElementById("set-buy-day").value = String(profile.regularBuyDay);

  document.getElementById("set-manual-pension").value = String(profile.manualAnnualContrib.PENSION || 0);
  document.getElementById("set-manual-irp").value = String(profile.manualAnnualContrib.IRP || 0);
  document.getElementById("set-manual-isa").value = String(profile.manualAnnualContrib.ISA || 0);

  // ISA 3-year maturity D-day badge
  const isaDdayEl = document.getElementById("isa-dday-info");
  if (profile.isaOpenedAt) {
    const openDate = new Date(profile.isaOpenedAt);
    if (!Number.isNaN(openDate.getTime())) {
      const matDate = new Date(openDate);
      matDate.setFullYear(matDate.getFullYear() + Number(state.taxRules?.isa?.mandatory_holding_years || 3));
      const diffDays = Math.ceil((matDate - new Date()) / 86400000);
      isaDdayEl.textContent =
        diffDays > 0
          ? `의무가입 3년 만기까지 D-${diffDays} (${matDate.toISOString().slice(0, 10)})`
          : `의무가입 3년 충족 완료 (${matDate.toISOString().slice(0, 10)})`;
    } else {
      isaDdayEl.textContent = "";
    }
  } else {
    isaDdayEl.textContent = "ISA 개설일을 입력하면 3년 의무가입 D-day를 계산합니다.";
  }

  // Target weights sliders
  const weightsEl = document.getElementById("target-weights-container");
  weightsEl.innerHTML = coreEtfs
    .map((etf) => {
      const w = Number(profile.targetWeights[etf.ticker] ?? 0);
      return `
        <div class="weight-row">
          <div>
            <div style="font-size:0.84rem;font-weight:600;">${escapeHtml(etf.name)}</div>
            <div style="font-size:0.72rem;color:var(--muted);">${etf.ticker} · ${escapeHtml(etf.role)}</div>
          </div>
          <input type="range" min="0" max="100" step="5" value="${w}" data-weight-slider="${etf.ticker}" />
          <div class="tabular-nums" style="text-align:right;font-weight:700;color:var(--accent);" id="weight-val-${etf.ticker}">${w}%</div>
        </div>
      `;
    })
    .join("");

  const updateWeightSumBadge = () => {
    let total = 0;
    weightsEl.querySelectorAll("[data-weight-slider]").forEach((inp) => {
      total += Number(inp.value || 0);
    });
    const sumEl = document.getElementById("target-weights-sum");
    sumEl.textContent = `합계 ${total}%`;
    sumEl.className = `status-dot-badge ${total === 100 ? "badge-normal" : "badge-watch"}`;
  };

  weightsEl.querySelectorAll("[data-weight-slider]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const t = inp.dataset.weightSlider;
      document.getElementById(`weight-val-${t}`).textContent = `${inp.value}%`;
      updateWeightSumBadge();
    });
  });
  updateWeightSumBadge();

  // Populate modal ticker options
  const tickerSelect = document.getElementById("tx-ticker");
  const allOptions = [...coreEtfs, ...(parking ? [parking] : [])];
  tickerSelect.innerHTML = allOptions
    .map((e) => `<option value="${e.ticker}">${escapeHtml(e.name)} (${e.ticker})</option>`)
    .join("");

  // Transaction Ledger Table
  const tbody = document.getElementById("tx-table-body");
  const nameLookup = Object.fromEntries(allOptions.map((e) => [e.ticker, e.short_name || e.name]));
  const sorted = [...state.transactions].sort((a, b) =>
    String(b.date || "").localeCompare(String(a.date || ""))
  );

  if (sorted.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:20px;">등록된 거래 이력이 없습니다. 우측 상단 '+ 빠른 매수 기록'으로 초기 잔고나 매수 내역을 추가하세요.</td></tr>`;
    return;
  }

  tbody.innerHTML = sorted
    .map(
      (tx) => `
    <tr>
      <td class="tabular-nums">${escapeHtml(tx.date)}</td>
      <td>${escapeHtml(ACCOUNT_LABELS[tx.account] || tx.account)}</td>
      <td><span class="status-dot-badge badge-muted">${escapeHtml(tx.type)}</span></td>
      <td><strong>${escapeHtml(nameLookup[tx.ticker] || tx.ticker)}</strong> <span style="color:var(--muted);">${escapeHtml(tx.ticker)}</span></td>
      <td class="tabular-nums">${Number(tx.qty).toLocaleString()}</td>
      <td class="tabular-nums">${fmtKrw(tx.price)}</td>
      <td>
        <button class="btn btn-outline btn-sm" data-edit-tx="${tx.id}">수정</button>
        <button class="btn-danger-ghost" data-del-tx="${tx.id}">삭제</button>
      </td>
    </tr>
  `
    )
    .join("");

  tbody.querySelectorAll("[data-edit-tx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tx = state.transactions.find((t) => t.id === btn.dataset.editTx);
      if (tx) openTxModal(tx);
    });
  });

  tbody.querySelectorAll("[data-del-tx]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("이 거래 내역을 삭제할까요?")) return;
      try {
        await state.dataStore.deleteTransaction(btn.dataset.delTx);
        await loadUserWorkspace(state.user);
        showToast("거래 내역을 삭제했습니다.");
      } catch (err) {
        console.error(err);
        showToast("삭제 중 오류가 발생했습니다.", true);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Transaction Modal
// ---------------------------------------------------------------------------
function openTxModal(tx = null) {
  const modal = document.getElementById("tx-modal");
  state.editingTxId = tx?.id || null;
  document.getElementById("tx-modal-title").textContent = tx ? "거래 내역 수정" : "빠른 매수 / 거래 기록";
  document.getElementById("tx-date").value = tx?.date || getKstDateString();
  document.getElementById("tx-account").value = tx?.account || "ISA";
  document.getElementById("tx-type").value = tx?.type || "BUY";

  const tickerEl = document.getElementById("tx-ticker");
  tickerEl.value = tx?.ticker || state.coreMarket?.core_etfs?.[0]?.ticker || "379800";

  const selectedEtf = state.coreMarket?.core_etfs?.find((e) => e.ticker === tickerEl.value);
  document.getElementById("tx-qty").value = tx ? String(tx.qty) : "1";
  document.getElementById("tx-price").value = tx
    ? String(tx.price)
    : String(selectedEtf?.domestic?.close || "");
  document.getElementById("tx-note").value = tx?.note || "";

  modal.classList.add("open");
}

function closeTxModal() {
  document.getElementById("tx-modal").classList.remove("open");
  state.editingTxId = null;
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------
function bindEvents() {
  // Navigation
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  });

  // Auth buttons
  const handleAuthClick = async () => {
    try {
      if (state.user) {
        await signOutUser();
        showToast("로그아웃했습니다. 로컬 미리보기 모드로 전환됩니다.");
      } else {
        await signInWithGoogle();
      }
    } catch (err) {
      console.error(err);
      showToast(`Google 로그인 오류: ${err?.message || err}`, true);
    }
  };
  document.getElementById("auth-action-btn")?.addEventListener("click", handleAuthClick);
  document.getElementById("mobile-auth-btn")?.addEventListener("click", handleAuthClick);

  // Chart back to portfolio
  document.getElementById("chart-back-portfolio-btn")?.addEventListener("click", () => {
    state.chartSelection = { kind: "PORTFOLIO" };
    renderMainChart();
    renderSelectorList();
    renderLeadingStrip();
  });

  // Selector sub-tabs
  document.querySelectorAll("[data-selector-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectorSubTab = btn.dataset.selectorTab;
      renderSelectorList();
    });
  });

  // Rebalancing calculator controls
  const amountInput = document.getElementById("calc-amount-input");
  document.getElementById("calc-run-btn")?.addEventListener("click", () => {
    state.calcAmountKrw = Math.max(0, Number(amountInput.value || 0));
    renderRebalancingResult();
  });

  amountInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      state.calcAmountKrw = Math.max(0, Number(amountInput.value || 0));
      renderRebalancingResult();
    }
  });

  document.querySelectorAll("[data-preset-amount]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = Number(btn.dataset.presetAmount);
      state.calcAmountKrw = val;
      amountInput.value = String(val);
      renderRebalancingResult();
    });
  });

  document.querySelectorAll("[data-plan-type]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.planType = btn.dataset.planType;
      renderRebalancingResult();
    });
  });

  // Modal triggers
  document.getElementById("open-tx-modal-btn")?.addEventListener("click", () => openTxModal());
  document.getElementById("mobile-add-tx-btn")?.addEventListener("click", () => openTxModal());
  document.getElementById("settings-add-tx-btn")?.addEventListener("click", () => openTxModal());
  document.getElementById("close-tx-modal-btn")?.addEventListener("click", closeTxModal);

  document.getElementById("tx-ticker")?.addEventListener("change", (e) => {
    if (state.editingTxId) return;
    const etf = state.coreMarket?.core_etfs?.find((item) => item.ticker === e.target.value);
    const park = state.coreMarket?.parking_etf;
    const price = etf?.domestic?.close || (park?.ticker === e.target.value ? park.close : "");
    if (price) document.getElementById("tx-price").value = String(price);
  });

  document.getElementById("tx-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const tx = {
      date: document.getElementById("tx-date").value,
      account: document.getElementById("tx-account").value,
      type: document.getElementById("tx-type").value,
      ticker: document.getElementById("tx-ticker").value,
      qty: Number(document.getElementById("tx-qty").value),
      price: Number(document.getElementById("tx-price").value),
      note: document.getElementById("tx-note").value.trim()
    };

    if (!tx.date || !tx.ticker || tx.qty <= 0 || tx.price < 0) {
      showToast("날짜, 종목, 수량, 단가를 올바르게 입력해 주세요.", true);
      return;
    }

    try {
      if (state.editingTxId) {
        await state.dataStore.updateTransaction(state.editingTxId, tx);
        showToast("거래 내역을 수정했습니다.");
      } else {
        await state.dataStore.addTransaction(tx);
        showToast("거래 내역을 저장했습니다.");
      }
      closeTxModal();
      await loadUserWorkspace(state.user);
    } catch (err) {
      console.error(err);
      showToast("거래 저장 중 오류가 발생했습니다.", true);
    }
  });

  // Guardrail live label
  document.getElementById("set-guardrail")?.addEventListener("input", (e) => {
    document.getElementById("set-guardrail-val").textContent = `${e.target.value}%`;
  });

  // Save Settings
  document.getElementById("save-settings-btn")?.addEventListener("click", async () => {
    const newWeights = {};
    let weightSum = 0;
    document.querySelectorAll("[data-weight-slider]").forEach((inp) => {
      const val = Number(inp.value || 0);
      newWeights[inp.dataset.weightSlider] = val;
      weightSum += val;
    });

    if (weightSum <= 0) {
      showToast("최소 1개 이상의 코어 ETF 비중을 0% 초과로 설정해 주세요.", true);
      return;
    }

    const updatedProfile = mergeProfile({
      ...state.profile,
      incomeBracket: document.getElementById("set-income-bracket").value,
      isaType: document.getElementById("set-isa-type").value,
      isaOpenedAt: document.getElementById("set-isa-opened").value,
      irpEnabled: document.getElementById("set-irp-enabled").checked,
      liquidityGuardrailPct: Number(document.getElementById("set-guardrail").value),
      monthlyBudgetKrw: Number(document.getElementById("set-monthly-budget").value || 500000),
      regularBuyDay: Number(document.getElementById("set-buy-day").value || 9),
      targetWeights: newWeights,
      manualAnnualContrib: {
        PENSION: Number(document.getElementById("set-manual-pension").value || 0),
        IRP: Number(document.getElementById("set-manual-irp").value || 0),
        ISA: Number(document.getElementById("set-manual-isa").value || 0),
        GENERAL: 0
      }
    });

    try {
      await state.dataStore.saveProfile(updatedProfile);
      state.profile = updatedProfile;
      state.calcAmountKrw = updatedProfile.monthlyBudgetKrw;
      document.getElementById("calc-amount-input").value = String(state.calcAmountKrw);
      recomputeAndRender();
      showToast(
        weightSum === 100
          ? "절세·포트폴리오 설정을 저장했습니다."
          : `설정을 저장했습니다. (목표 비중 합계 ${weightSum}% → 계산 시 자동 정규화됩니다)`
      );
    } catch (err) {
      console.error(err);
      showToast("설정 저장 중 오류가 발생했습니다.", true);
    }
  });

  // Backup Export / Import
  document.getElementById("export-backup-btn")?.addEventListener("click", () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      profile: state.profile,
      transactions: state.transactions
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `etf-dca-backup-${getKstDateString()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById("import-backup-input")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed.profile) {
        await state.dataStore.saveProfile(mergeProfile(parsed.profile));
      }
      if (Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
        await state.dataStore.addTransactionsBatch(parsed.transactions);
      }
      await loadUserWorkspace(state.user);
      showToast("백업 JSON을 복원했습니다.");
    } catch (err) {
      console.error(err);
      showToast("백업 파일 형식이 올바르지 않습니다.", true);
    } finally {
      e.target.value = "";
    }
  });
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function bootstrap() {
  bindEvents();
  registerServiceWorker();

  try {
    await fetchStaticJson();
  } catch (err) {
    console.error(err);
    showToast("시장 데이터(core_market.json)를 불러오지 못했습니다.", true);
    return;
  }

  await handleRedirectStartup();

  subscribeAuth(async (user) => {
    try {
      await loadUserWorkspace(user);
    } catch (err) {
      console.error(err);
      showToast("사용자 데이터를 불러오는 중 오류가 발생했습니다.", true);
    }
  });
}

bootstrap();
