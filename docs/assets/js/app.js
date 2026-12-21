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
import {
  ChartManager,
  renderRadarDetailChart,
  renderLogTrendChart,
  renderHmmHistoryChart,
  renderHrpComparisonChart,
  renderBootstrapFanChart,
  renderAccountDonutChart,
  renderSimulatorChart
} from "./charts.js";
import { GLOSSARY_CATEGORIES, GLOSSARY_ITEMS } from "./glossary.js";

// ---------------------------------------------------------------------------
// App State
// ---------------------------------------------------------------------------
const state = {
  activeTab: "home", // home | radar | timeseries | settings
  selectorSubTab: "core", // core | macro
  radarFilter: "ALL", // ALL | US_STOCK | KR_ETF
  radarCategory: "ALL",
  radarQuery: "",
  selectedRadarTicker: null,
  showEarningsWatch: false,
  glossaryCategory: "ALL",
  glossaryQuery: "",
  newsCategory: "ALL",
  newsQuery: "",
  expandedNewsIds: new Set(),
  ledgerAccountFilter: "ALL",
  ledgerTypeFilter: "ALL",
  ledgerSearchQuery: "",
  simMode: "USER_TARGET",
  simLumpKrw: 0,
  simMonthlyKrw: null,
  simYears: 10,
  selectedTsAsset: "^GSPC",
  bootstrapTarget: "ASSET", // ASSET | HRP5 | HRP3
  chartSelection: { kind: "PORTFOLIO" }, // PORTFOLIO | ETF | PROXY | MACRO | GOLD_PREMIUM | LEADING | FRED
  planType: "A", // A | B | C
  calcAmountKrw: 500000,
  coreMarket: null,
  radarSignals: null,
  longtermTs: null,
  marketNews: null,
  aiAllocation: null,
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
let accountDonutChart = null;
let simulatorChart = null;
let isSavingPlanOrders = false;
let lastSavedPlanKey = "";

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

function format13612w(mom) {
  const scorePct = mom?.score_pct;
  if (scorePct === null || scorePct === undefined || Number.isNaN(Number(scorePct))) {
    return "-";
  }
  const s = Number(scorePct);
  const weightedAvg = s / 19.0;
  return `${s >= 0 ? "+" : ""}${s.toFixed(1)}점 (가중평균 ${weightedAvg >= 0 ? "+" : ""}${weightedAvg.toFixed(1)}%)`;
}

function renderSparklineSvg(rawValues, width = 76, height = 24) {
  const vals = (rawValues || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
  if (vals.length < 2) return "";
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min;
  const pad = 2;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const isUp = vals[vals.length - 1] >= vals[0];
  const color = isUp ? "#4ade80" : "#f87171";

  const pts = vals.map((v, i) => {
    const x = pad + (i / (vals.length - 1)) * innerW;
    const y = span > 0 ? pad + innerH - ((v - min) / span) * innerH : height / 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const lastPt = pts[pts.length - 1].split(",");
  return `
    <svg class="sparkline-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
      <polyline fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="${pts.join(" ")}" />
      <circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="2.1" fill="${color}" />
    </svg>
  `;
}

function renderRangeBarHtml(posPct) {
  if (posPct === null || posPct === undefined || Number.isNaN(Number(posPct))) return "";
  const clamped = Math.max(0, Math.min(100, Number(posPct)));
  return `
    <div class="range-bar-wrap" title="52주 저점(0%)~고점(100%) 내 현재 위치">
      <span>저</span>
      <div class="range-bar-track">
        <div class="range-bar-fill" style="width:${clamped.toFixed(1)}%"></div>
        <div class="range-bar-dot" style="left:${clamped.toFixed(1)}%"></div>
      </div>
      <span>고 (${clamped.toFixed(0)}%)</span>
    </div>
  `;
}

function evaluatePipelineHealth() {
  const nowMs = Date.now();
  const checkEngine = (name, data, maxDays, countFn, staleFn) => {
    if (!data) {
      return { name, ok: false, statusText: "데이터 없음", updatedAt: "-", ageText: "-", detail: "JSON 로드 실패", staleCount: 0 };
    }
    const iso = data.generated_at_kst || (data.generated_date ? `${data.generated_date}T00:00:00+09:00` : null);
    const ts = iso ? Date.parse(iso) : NaN;
    const ageDays = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 86400000) : 999;
    const staleCount = staleFn ? staleFn(data) : 0;
    const ok = ageDays <= maxDays && staleCount === 0;
    const ageText = ageDays < 1 ? "오늘 갱신" : `${Math.floor(ageDays)}일 전`;
    return {
      name,
      ok,
      statusText: !Number.isFinite(ts) ? "날짜 불명" : ageDays > maxDays ? "갱신 지연" : staleCount > 0 ? `캐시 ${staleCount}건` : "정상",
      updatedAt: iso ? iso.replace("T", " ").slice(0, 16) + " KST" : "-",
      ageText,
      detail: countFn(data),
      staleCount
    };
  };

  const engines = [
    checkEngine(
      "엔진 ① 코어 5종 · 선행지표",
      state.coreMarket,
      4,
      (d) => `코어 ${(d.core_etfs || []).length}종 · 선행 4종`,
      (d) => (d.core_etfs || []).filter((e) => e.stale).length
    ),
    checkEngine(
      "엔진 ② 기회포착 레이더",
      state.radarSignals,
      4,
      (d) => `스캔 ${d.summary?.total_scanned ?? 0}종 · 강력 ${d.summary?.strong_count ?? 0}종`,
      (d) =>
        [...(d.strong_opportunities || []), ...(d.watchlist_candidates || []), ...(d.earnings_watch || [])].filter((i) => i.stale).length
    ),
    checkEngine(
      "엔진 ③ 장기 시계열 · HRP",
      state.longtermTs,
      10,
      (d) => `자산 ${Object.keys(d.assets || {}).length}종 · HMM ${d.hmm_regime?.dominant_label || "-"}`,
      () => 0
    ),
    checkEngine(
      "엔진 ④ 뉴스 · 빅 뉴스 브리핑",
      state.marketNews,
      4,
      (d) => `기사 ${d.category_counts?.ALL ?? 0}건 · 빅 뉴스 ${d.category_counts?.BIG ?? 0}건`,
      () => 0
    ),
    checkEngine(
      "엔진 ⑤ Gemini AI 배분안",
      state.aiAllocation,
      4,
      (d) => `${d.model || "-"} · ${d.market_stance || "-"} (${d.ai_generated ? "AI" : "폴백"})`,
      () => 0
    )
  ];
  const allOk = engines.every((e) => e.ok);
  return { allOk, engines };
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
  const [coreRes, taxRes, radarRes, tsRes, newsRes, aiRes] = await Promise.all([
    fetch("./data/core_market.json"),
    fetch("./data/tax_rules.json"),
    fetch("./data/radar_signals.json").catch(() => null),
    fetch("./data/longterm_ts.json").catch(() => null),
    fetch("./data/market_news.json").catch(() => null),
    fetch("./data/ai_allocation.json").catch(() => null)
  ]);
  if (!coreRes.ok) throw new Error("core_market.json 로드 실패");
  if (!taxRes.ok) throw new Error("tax_rules.json 로드 실패");
  state.coreMarket = await coreRes.json();
  state.taxRules = await taxRes.json();
  state.radarSignals = radarRes && radarRes.ok ? await radarRes.json() : null;
  state.longtermTs = tsRes && tsRes.ok ? await tsRes.json() : null;
  state.marketNews = newsRes && newsRes.ok ? await newsRes.json() : null;
  state.aiAllocation = aiRes && aiRes.ok ? await aiRes.json() : null;
  if (!state.selectedRadarTicker && state.radarSignals?.strong_opportunities?.[0]?.ticker) {
    state.selectedRadarTicker = state.radarSignals.strong_opportunities[0].ticker;
  }
}

function recomputeAndRender() {
  if (!state.coreMarket || !state.taxRules) return;
  state.portfolio = computePortfolioState(
    state.transactions,
    state.profile,
    state.coreMarket,
    state.taxRules,
    new Date(),
    state.radarSignals
  );
  renderHeaderAndAuth();
  renderHomeView();
  renderRadarView();
  renderTimeseriesView();
  renderNewsView();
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
  // Re-render charts after tab becomes visible so Chart.js measures real width/height
  if (tab === "radar") {
    requestAnimationFrame(() => renderRadarView());
  } else if (tab === "timeseries") {
    requestAnimationFrame(() => renderTimeseriesView());
  } else if (tab === "news") {
    requestAnimationFrame(() => renderNewsView());
  } else if (tab === "home") {
    requestAnimationFrame(() => renderMainChart());
  }
}

function renderHeaderAndAuth() {
  const user = state.user;
  const isCloud = Boolean(user);
  const nameText = user ? user.displayName || user.email || "Google 사용자" : "게스트 미리보기";
  const statusText = isCloud ? "Firestore 클라우드 동기화" : "로컬 저장 모드";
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

  const healthPill = document.getElementById("home-health-pill");
  if (healthPill) {
    const health = evaluatePipelineHealth();
    healthPill.className = `health-pill ${health.allOk ? "ok" : "warn"}`;
    healthPill.textContent = health.allOk ? "● 파이프라인 정상" : "▲ 파이프라인 점검";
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
        <span>🚨 <strong>신용경색 경보 (HYG/IEF)</strong> — 하이일드 채권 스프레드 악화로 A안 방어 코어 자동 보강 중</span>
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

  // Home Breaking Big News Ticker
  const tickerEl = document.getElementById("home-big-news-ticker");
  if (tickerEl) {
    const topBig = state.marketNews?.big_news?.[0];
    if (topBig) {
      const lvl = topBig.impact_level === "CRITICAL" ? "critical" : "high";
      const badgeLabel = lvl === "critical" ? "BIG NEWS" : "주요 이슈";
      const dispTitle = topBig.title_ko || topBig.title || "";
      tickerEl.innerHTML = `
        <button class="home-bignews-banner" id="home-bignews-jump-btn">
          <div class="home-bignews-left">
            <span class="pulse-dot ${lvl}"></span>
            <span class="big-badge ${lvl}">${badgeLabel}</span>
            <span class="home-bignews-title">${escapeHtml(dispTitle)}</span>
          </div>
          <span class="home-bignews-cta">뉴스 보기 →</span>
        </button>
      `;
      document.getElementById("home-bignews-jump-btn")?.addEventListener("click", () => {
        setActiveTab("news");
      });
    } else {
      tickerEl.innerHTML = "";
    }
  }

  // KPI Bar (4 cards)
  const kpiEl = document.getElementById("home-kpi-grid");
  const totalCls = p.totalPnlKrw >= 0 ? "positive" : "negative";
  const dayCls = p.todayPnlKrw >= 0 ? "positive" : "negative";
  const pensionRemLabel = state.profile.irpEnabled
    ? `연금+IRP ${Math.round(p.limits.irpCombinedCreditRemainingKrw / 10000).toLocaleString()}만`
    : `연금저축 ${Math.round(p.limits.pensionTaxCreditRemainingKrw / 10000).toLocaleString()}만`;
  const isaRemLabel = `ISA ${Math.round(p.limits.isaAnnualRemainingKrw / 10000).toLocaleString()}만`;

  const hasExtraPnl = Number(p.realizedPnlKrw || 0) !== 0 || Number(p.totalDividendsKrw || 0) !== 0;
  const pnlBreakdownLine = hasExtraPnl
    ? `<div class="summary-sub tabular-nums" style="font-size:0.72rem;margin-top:2px;">평가 ${fmtSignedKrw(p.unrealizedPnlKrw)} · 실현 ${fmtSignedKrw(p.realizedPnlKrw)} · 분배 ${fmtKrw(p.totalDividendsKrw)}</div>`
    : "";

  kpiEl.innerHTML = `
    <div class="summary-card">
      <div class="summary-label">총 평가자산</div>
      <div class="summary-value tabular-nums">${fmtKrw(p.totalValueKrw)}</div>
      <div class="summary-sub tabular-nums">원금 ${fmtKrw(p.totalInvestedKrw)}</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">${hasExtraPnl ? "총 누적 수익률 / 손익 (실현·분배 포함)" : "누적 수익률 / 손익"}</div>
      <div class="summary-value tabular-nums ${totalCls}">${fmtPct(p.totalReturnPct)}</div>
      <div class="summary-sub tabular-nums ${totalCls}">${fmtSignedKrw(p.totalPnlKrw)}</div>
      ${pnlBreakdownLine}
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

  renderFredStrip();
}

function renderFredStrip() {
  const el = document.getElementById("fred-cross-strip");
  if (!el) return;
  const fred = state.coreMarket?.fred_macro;
  if (!fred || (!fred.BAMLH0A0HYM2 && !fred.T10Y2Y)) {
    el.innerHTML = "";
    return;
  }

  const pills = [];
  for (const sid of ["BAMLH0A0HYM2", "T10Y2Y"]) {
    const f = fred[sid];
    if (!f) continue;
    const isSel = state.chartSelection.kind === "FRED" && state.chartSelection.id === sid;
    const shortName = sid === "BAMLH0A0HYM2" ? "FRED 하이일드 (HY OAS)" : "FRED 금리차 (10Y-2Y)";
    const valStr = sid === "T10Y2Y"
      ? `${Number(f.value) >= 0 ? "+" : ""}${f.value}${f.unit || "%p"}`
      : `${f.value}${f.unit || "%"}`;
    pills.push(`
      <button class="fred-pill ${isSel ? "active" : ""}" data-fred-id="${sid}">
        <div>
          <div style="font-weight:700;color:var(--text);font-size:0.78rem;">${shortName}</div>
          <div class="tabular-nums" style="font-size:0.72rem;color:var(--muted);">${valStr} · ${escapeHtml(f.as_of_date || "")}${f.stale ? " (캐시)" : ""}</div>
        </div>
        <span class="status-dot-badge ${badgeClassForStatus(f.status)}">${escapeHtml(f.badge || "")}</span>
      </button>
    `);
  }

  const cc = fred.cross_check;
  const ccHtml = cc
    ? `<div class="fred-cross-summary">
         <span class="status-dot-badge ${badgeClassForStatus(cc.status)}">${escapeHtml(cc.badge)}</span>
         <span><strong>교차검증:</strong> ${escapeHtml(cc.summary_ko || "")}</span>
       </div>`
    : "";

  el.innerHTML = pills.join("") + ccHtml;

  el.querySelectorAll("[data-fred-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.chartSelection = { kind: "FRED", id: btn.dataset.fredId };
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
    const res = chartManager.renderPortfolio(state.transactions, state.coreMarket, state.radarSignals);
    titleEl.textContent = res.emptyPortfolio
      ? "내 재산 변동 그래프 (1년 참고 시세)"
      : `내 재산 변동 그래프 (${res.startDate} ~ ${res.endDate})`;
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
    const bg = etf.domestic.buy_guide || {};
    const macd = prx.macd || {};
    const buyGuideChips =
      bg.limit_1atr && bg.limit_2atr
        ? `<span class="metric-chip" style="border-color:rgba(56,189,248,0.35);">지정가 참고: -1ATR <strong>${fmtKrw(bg.limit_1atr)}</strong> · -2ATR <strong>${fmtKrw(bg.limit_2atr)}</strong>${bg.s1 ? ` · 지지 S1 <strong>${fmtKrw(bg.s1)}</strong>` : ""}${bg.s2 ? ` / S2 <strong>${fmtKrw(bg.s2)}</strong>` : ""}</span>`
        : "";
    const held = state.portfolio?.holdingsByTicker?.[etf.ticker];
    const heldChip =
      held && held.qty > 0
        ? `<span class="metric-chip" style="border-color:${held.pnlKrw >= 0 ? "rgba(74,222,128,0.4)" : "rgba(248,113,113,0.4)"};">내 평단 <strong>${fmtKrw(held.avgPriceKrw)}</strong> (${Number(held.qty).toLocaleString()}주) · 손익 <strong class="${held.pnlKrw >= 0 ? "positive" : "negative"}">${fmtSignedKrw(held.pnlKrw)} (${fmtPct(held.returnPct)})</strong></span>`
        : "";
    metricsEl.innerHTML = `
      ${heldChip}
      <span class="metric-chip">국내 종가 <strong>${fmtKrw(etf.domestic.close)}</strong> (${etf.domestic.as_of_date})</span>
      <span class="metric-chip">프록시 52주 MDD <strong class="negative">${prx.mdd_52w_pct}%</strong></span>
      <span class="metric-chip">RSI(14) <strong>${prx.rsi_14 ?? "-"}</strong></span>
      <span class="metric-chip">200일 이격 <strong>${fmtPct(prx.disparity_200_pct)}</strong></span>
      <span class="metric-chip">13612W <strong>${format13612w(prx.momentum_13612w)}</strong></span>
      ${macd.label ? `<span class="metric-chip">${escapeHtml(macd.label)}</span>` : ""}
      ${buyGuideChips}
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
    return;
  }

  if (sel.kind === "FRED") {
    const f = state.coreMarket.fred_macro?.[sel.id];
    if (!f) return;
    titleEl.textContent = `${f.name} (${f.id})`;
    chartManager.renderSeries({
      label: f.id,
      history: f.history_1y,
      unit: f.unit || "%",
      showHigh52w: false,
      decimals: 2
    });
    const extraChip =
      sel.id === "BAMLH0A0HYM2" && f.sma_60 !== undefined
        ? `<span class="metric-chip">60일 평균 <strong>${f.sma_60}%</strong></span>
           <span class="metric-chip">20일 변화 <strong>${f.change_20d >= 0 ? "+" : ""}${f.change_20d}%p</strong></span>`
        : f.change_60d !== undefined
          ? `<span class="metric-chip">60일 변화 <strong>${f.change_60d >= 0 ? "+" : ""}${f.change_60d}%p</strong></span>`
          : "";
    metricsEl.innerHTML = `
      <span class="metric-chip">현재값 <strong>${f.value}${f.unit || ""}</strong> (${f.as_of_date})</span>
      ${extraChip}
      <span class="metric-chip">판정 <strong>${escapeHtml(f.badge)}</strong></span>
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

        const sparkVals = (etf.domestic.history_1y || []).slice(-63).map((pt) => pt.close);
        const macdInfo = etf.proxy.macd;
        if (macdInfo && (macdInfo.state === "BULLISH_CROSS" || macdInfo.state === "REBOUND_TURN")) {
          extraBadges.push(`<span class="status-dot-badge badge-normal">${escapeHtml(macdInfo.label)}</span>`);
        }

        return `
          <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="ETF" data-select-id="${etf.ticker}">
            <div class="selector-left" style="flex:1;">
              <div class="selector-name-line">
                <span class="selector-title">${escapeHtml(etf.name)}</span>
                <span class="selector-ticker">${etf.ticker} · 목표 ${targetW}% / 보유 ${heldWeight}</span>
              </div>
              ${
                held && held.qty > 0
                  ? `<div class="holding-pnl-line tabular-nums">보유 ${Number(held.qty).toLocaleString()}주 · 평단 <strong>${fmtKrw(held.avgPriceKrw)}</strong> → 현재 ${fmtKrw(etf.domestic.close)} · <strong class="${held.pnlKrw >= 0 ? "positive" : "negative"}">${fmtSignedKrw(held.pnlKrw)} (${fmtPct(held.returnPct)})</strong></div>`
                  : ""
              }
              <div class="selector-badges">
                <span class="status-dot-badge ${signalBadgeClass(etf.signal_level)}">${etf.signal_level}단계 · ${escapeHtml(etf.signal_label)}</span>
                <span class="status-dot-badge badge-muted">본토 MDD ${etf.proxy.mdd_52w_pct}%</span>
                ${extraBadges.join("")}
              </div>
              ${renderRangeBarHtml(etf.domestic.pos_52w_pct)}
            </div>
            <div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">
              <div class="spark-wrap">${renderSparklineSvg(sparkVals, 68, 24)}</div>
              <div class="selector-right tabular-nums">
                <div class="selector-price">${fmtKrw(etf.domestic.close)}</div>
                <div class="selector-sub ${dayCls}">${fmtPct(etf.domestic.change_1d_pct)}</div>
              </div>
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

    const fredRows = Object.entries(core.fred_macro || {})
      .filter(([k, v]) => k !== "cross_check" && v && v.id)
      .map(([sid, f]) => {
        const isActive = state.chartSelection.kind === "FRED" && state.chartSelection.id === sid;
        return `
          <button class="selector-row ${isActive ? "active" : ""}" data-select-kind="FRED" data-select-id="${sid}">
            <div class="selector-left">
              <div class="selector-name-line">
                <span class="selector-title">${escapeHtml(f.name)}</span>
                <span class="selector-ticker">${escapeHtml(sid)}</span>
              </div>
              <div class="selector-badges">
                <span class="status-dot-badge ${badgeClassForStatus(f.status)}">${escapeHtml(f.badge)}</span>
              </div>
            </div>
            <div class="selector-right tabular-nums">
              <div class="selector-price">${f.value}${f.unit || ""}</div>
              <div class="selector-sub">${escapeHtml(f.as_of_date || "")}</div>
            </div>
          </button>
        `;
      });

    listEl.innerHTML = [...proxyRows, ...macroRows, goldRow, ...leadingRows, ...fredRows].join("");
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
      else if (kind === "FRED") state.chartSelection = { kind: "FRED", id };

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
    state.taxRules,
    state.radarSignals,
    state.longtermTs,
    state.aiAllocation
  );
  state.lastPlanResult = result;

  const container = document.getElementById("rebalancing-output");
  const warningBlocks = [];
  if (result.riskWarning) {
    warningBlocks.push(`
      <div class="alert-banner danger" style="margin-bottom:10px;">
        <span>⚠️ ${escapeHtml(result.riskWarning)}</span>
      </div>
    `);
  }
  if (result.cWarning) {
    warningBlocks.push(`
      <div class="alert-banner" style="margin-bottom:10px;">
        <span>ℹ️ ${escapeHtml(result.cWarning)}</span>
      </div>
    `);
  }
  const warningHtml = warningBlocks.join("");

  let aiHeaderHtml = "";
  if (result.planType === "C" && result.aiMeta) {
    const stanceMap = {
      DEFENSIVE: { label: "방어적", cls: "badge-watch" },
      BALANCED: { label: "균형", cls: "badge-accent" },
      OPPORTUNISTIC: { label: "적극적", cls: "badge-normal" }
    };
    const st = stanceMap[result.aiMeta.market_stance] || stanceMap.BALANCED;
    const srcLabel = result.aiMeta.ai_generated ? result.aiMeta.model : "정량 폴백";
    aiHeaderHtml = `
      <div class="ai-briefing-card" style="margin-bottom:10px;padding:10px 12px;">
        <div class="ai-briefing-head" style="margin-bottom:4px;">
          <div class="ai-briefing-title" style="font-size:0.86rem;">✨ Gemini AI 추천 · ${escapeHtml(srcLabel)}</div>
          <span class="status-dot-badge ${st.cls}">${escapeHtml(st.label)}</span>
        </div>
        <div style="font-size:0.84rem;font-weight:700;color:var(--text);">${escapeHtml(result.aiMeta.headline)}</div>
        <div class="ai-briefing-note" style="margin-top:4px;">※ ${escapeHtml(result.aiMeta.disclaimer)}</div>
      </div>
    `;
  }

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
            .map((item) => {
              const coreMatch = !item.isRadarPick
                ? state.coreMarket?.core_etfs?.find((e) => e.ticker === item.ticker)
                : null;
              const bg = coreMatch?.domestic?.buy_guide;
              const guideLine =
                bg && bg.limit_1atr
                  ? `<div class="order-guide-line tabular-nums">지정가 참고: -1ATR ${fmtKrw(bg.limit_1atr)} · -2ATR ${fmtKrw(bg.limit_2atr)}${bg.s1 ? ` · 지지 S1 ${fmtKrw(bg.s1)}` : ""}</div>`
                  : "";
              return `
            <div class="order-item">
              <span>
                <strong>${escapeHtml(item.shortName)}</strong>
                <span style="color:var(--muted);">(${item.ticker})</span>
                ${item.isRadarPick ? `<span class="status-dot-badge badge-accent" style="margin-left:4px;">레이더 ${item.radarScore}점</span>` : ""}
              </span>
              <span class="tabular-nums">
                <strong>${item.shares}주</strong> × ${item.priceUsd ? `$${item.priceUsd.toFixed(2)} (약 ${fmtKrw(item.price)})` : fmtKrw(item.price)} = ${fmtKrw(item.amountKrw)}
              </span>
            </div>
            ${guideLine}
          `;
            })
            .join("")}
        </div>
      `
          )
          .join("")
      : `<div class="reason-list">현재 금액으로는 1주 이상 매수 가능한 주문이 없습니다. 금액을 늘리거나 목표 비중 설정을 확인해 주세요.</div>`;

  const canSave = result.routing.orders.length > 0;

  container.innerHTML = `
    ${warningHtml}
    ${aiHeaderHtml}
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
      if (!state.dataStore || result.routing.orders.length === 0 || isSavingPlanOrders) return;
      const today = getKstDateString();
      const planNameMap = {
        A: "A안(정량 틸팅)",
        B: "B안(레이더)",
        C: "C안(Gemini AI)"
      };
      const planLabel = planNameMap[state.planType] || `${state.planType}안`;
      const planKey = `${today}|${state.planType}|${result.routing.orders
        .map((o) => `${o.account}:${o.ticker}:${o.shares}:${o.price}`)
        .join(",")}`;

      const confirmMsg =
        planKey === lastSavedPlanKey
          ? `방금 저장한 ${planLabel} 주문과 동일한 내역입니다.\n정말 한 번 더 중복 기록할까요?`
          : `${planLabel} 매수 주문 ${result.routing.orders.length}건 (합계 ${fmtKrw(result.routing.totalSpentKrw)})을 거래 이력에 저장할까요?`;
      if (!confirm(confirmMsg)) return;

      isSavingPlanOrders = true;
      saveBtn.disabled = true;
      try {
        const batch = result.routing.orders.map((o) => ({
          date: today,
          account: o.account,
          type: "BUY",
          ticker: o.ticker,
          qty: o.shares,
          price: o.price,
          note: `${planLabel} 리밸런싱 자동 기록`
        }));
        await state.dataStore.addTransactionsBatch(batch);
        lastSavedPlanKey = planKey;
        await loadUserWorkspace(state.user);
        showToast(`${batch.length}건의 매수 이력이 저장되었습니다.`);
      } catch (err) {
        console.error(err);
        showToast("매수 기록 저장 중 오류가 발생했습니다.", true);
      } finally {
        isSavingPlanOrders = false;
        saveBtn.disabled = false;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Radar View (Phase 2) & Timeseries Placeholder (Phase 3)
// ---------------------------------------------------------------------------
function formatRadarPrice(item) {
  if (item.currency === "USD") {
    return `$${Number(item.close || 0).toFixed(2)}`;
  }
  return fmtKrw(item.close);
}

function renderRadarView() {
  const el = document.getElementById("radar-content");
  if (!el) return;

  const radar = state.radarSignals;
  if (!radar) {
    el.innerHTML = `
      <div class="panel">
        <div class="panel-title">기회포착 레이더</div>
        <div class="panel-sub" style="margin-top:6px;">radar_signals.json 데이터를 아직 불러오지 못했습니다.</div>
      </div>
    `;
    return;
  }

  const s = radar.summary || {};
  const mc = radar.macro_context || {};
  const hmm = state.longtermTs?.hmm_regime || null;
  const hmmAlert = Boolean(hmm?.crisis_alert || Number(hmm?.crisis_prob_pct ?? 0) >= 60);
  const creditAlert = Boolean(mc.credit_crunch_alert);

  const allRadarItems = [
    ...(radar.strong_opportunities || []),
    ...(radar.watchlist_candidates || []),
    ...(radar.earnings_watch || [])
  ];
  const usTotalCount = allRadarItems.filter((i) => i.asset_type === "US_STOCK").length;
  const krTotalCount = allRadarItems.filter((i) => i.asset_type === "KR_ETF").length;

  const typeFilteredItems = allRadarItems.filter(
    (i) => state.radarFilter === "ALL" || i.asset_type === state.radarFilter
  );
  const availableCategories = Array.from(
    new Set(typeFilteredItems.map((i) => i.category).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b, "ko"));
  if (state.radarCategory !== "ALL" && !availableCategories.includes(state.radarCategory)) {
    state.radarCategory = "ALL";
  }

  const rQuery = (state.radarQuery || "").trim().toLowerCase();
  const filterFn = (item) => {
    if (state.radarFilter !== "ALL" && item.asset_type !== state.radarFilter) return false;
    if (state.radarCategory !== "ALL" && item.category !== state.radarCategory) return false;
    if (rQuery) {
      const hay = [item.ticker, item.name, item.category].join(" ").toLowerCase();
      if (!hay.includes(rQuery)) return false;
    }
    return true;
  };

  const strongList = (radar.strong_opportunities || []).filter(filterFn);
  const watchList = (radar.watchlist_candidates || []).filter(filterFn);
  const earningsList = (radar.earnings_watch || []).filter(filterFn);
  const acwx = mc.acwx;

  const selectedItem = state.selectedRadarTicker
    ? allRadarItems.find((i) => i.ticker === state.selectedRadarTicker) || null
    : null;

  let safetyBannerHtml = "";
  if (creditAlert || hmmAlert) {
    const triggers = [];
    if (creditAlert) triggers.push(`HYG/IEF 신용경색 경보`);
    if (hmmAlert) triggers.push(`HMM 고변동 위기 확률 ${hmm.crisis_prob_pct}% (≥60%)`);
    safetyBannerHtml = `
      <div class="alert-banner danger">
        <span>🚨 <strong>${escapeHtml(triggers.join(" + "))}</strong> — 공격 진입(B안)을 강력 비추천하며 A안(정량 틸팅)을 권장합니다.</span>
        <span class="status-dot-badge badge-alert">${escapeHtml(mc.credit_badge || "리스크 경계")}</span>
      </div>
    `;
  } else if (mc.c_plan_warning) {
    safetyBannerHtml = `
      <div class="alert-banner">
        <span>ℹ️ ${escapeHtml(mc.c_plan_warning)}</span>
        <span class="status-dot-badge badge-watch">${escapeHtml(mc.credit_badge || "")}</span>
      </div>
    `;
  }

  let detailPanelHtml = "";
  if (selectedItem) {
    const bd = selectedItem.score_breakdown || {};
    const sr = selectedItem.score_reasons || {};
    const fItems = selectedItem.f_score_items || [];
    const fChecklistHtml = selectedItem.f_score_exempt
      ? `<div class="reason-box">ETF 상품은 개별 기업 재무제표 과락 필터(F-Score) 면제 대상입니다.</div>`
      : fItems.length > 0
        ? `<div class="fscore-checklist">
             ${fItems
               .map((fi) => {
                 const icon = fi.passed === true ? "✅" : fi.passed === false ? "❌" : "➖";
                 const color =
                   fi.passed === true
                     ? "var(--positive)"
                     : fi.passed === false
                       ? "var(--danger)"
                       : "var(--muted)";
                 return `<div class="fscore-item" style="color:${color};"><span>${icon}</span><span>${escapeHtml(fi.label)}</span></div>`;
               })
               .join("")}
           </div>`
        : `<div class="reason-box">F-Score 세부 항목 정보가 없습니다.</div>`;

    detailPanelHtml = `
      <div class="panel radar-detail-panel" id="radar-detail-panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">
              📈 ${escapeHtml(selectedItem.name)} <span style="color:var(--muted);font-size:0.86rem;">(${escapeHtml(selectedItem.ticker)})</span>
              <span class="status-dot-badge badge-accent" style="margin-left:6px;">${selectedItem.total_score}점</span>
              ${
                selectedItem.f_score_exempt
                  ? `<span class="status-dot-badge badge-muted">ETF 면제</span>`
                  : `<span class="status-dot-badge ${selectedItem.f_score >= 4 ? "badge-normal" : "badge-alert"}">F-Score ${selectedItem.f_score}/6</span>`
              }
              ${
                selectedItem.macd?.label
                  ? `<span class="status-dot-badge ${selectedItem.macd.state === "BULLISH_CROSS" || selectedItem.macd.state === "REBOUND_TURN" ? "badge-normal" : "badge-muted"}">${escapeHtml(selectedItem.macd.label)}</span>`
                  : ""
              }
            </div>
            <div class="panel-sub" style="margin-top:3px;">
              ${escapeHtml(selectedItem.category)} · 현재가 ${formatRadarPrice(selectedItem)}
              (<span class="${selectedItem.change_1d_pct >= 0 ? "positive" : "negative"}">${fmtPct(selectedItem.change_1d_pct)}</span>)
              · 기준일 ${escapeHtml(selectedItem.as_of_date)}
            </div>
          </div>
          <button class="btn btn-outline btn-sm" id="close-radar-detail-btn">상세 닫기</button>
        </div>

        ${
          selectedItem.summary_reason
            ? `<div class="radar-summary-text" style="margin-bottom:12px;">💡 <strong>한 줄 요약:</strong> ${escapeHtml(selectedItem.summary_reason)}</div>`
            : ""
        }

        ${(() => {
          const ab = selectedItem.ai_briefing;
          if (ab && ab.news_summary) {
            const bulls = (ab.bull_points || [])
              .map((p) => `<div>• ${escapeHtml(p)}</div>`)
              .join("");
            const bears = (ab.bear_points || [])
              .map((p) => `<div>• ${escapeHtml(p)}</div>`)
              .join("");
            return `
              <div class="ai-briefing-card">
                <div class="ai-briefing-head">
                  <div class="ai-briefing-title">✨ Gemini AI 뉴스 &amp; Bull/Bear 브리핑</div>
                  <span class="status-dot-badge badge-ai">${escapeHtml(ab.model || "gemini-helium")} · ${escapeHtml(ab.generated_date || "")}</span>
                </div>
                <div class="ai-briefing-summary">${escapeHtml(ab.news_summary)}</div>
                <div class="ai-bull-bear-grid">
                  <div class="ai-point-box bull">
                    <div class="ai-point-label">매수 찬성 (Bull) 핵심 논거</div>
                    ${bulls || "<div>• —</div>"}
                  </div>
                  <div class="ai-point-box bear">
                    <div class="ai-point-label">주의할 리스크 (Bear)</div>
                    ${bears || "<div>• —</div>"}
                  </div>
                </div>
                <div class="ai-briefing-note">※ 정량 지표와 최신 헤드라인(${Number(ab.headlines_used || 0)}건) 기반 참고용 AI 요약이며 투자 권유가 아닙니다.</div>
              </div>
            `;
          }
          if (
            Number(selectedItem.total_score || 0) >= 75 &&
            selectedItem.passed_fundamental !== false
          ) {
            return `<div class="ai-briefing-placeholder">✨ GitHub Secrets에 <code>GEMINI_API_KEY</code>를 등록하면 75점 이상 최상위 2개 종목의 최신 뉴스 요약 및 Bull/Bear 브리핑이 자동으로 여기에 표시됩니다.</div>`;
          }
          return "";
        })()}

        <div class="radar-detail-grid">
          <div>
            <div class="ts-chart-wrap compact">
              <canvas id="radar-detail-canvas"></canvas>
            </div>
            <div style="font-size:0.74rem;color:var(--muted);margin-top:6px;">
              최근 1년 추세(약 3일 간격 경량 시계열) · 60일선(녹색) · 200일선(황색 점선) · 볼린저 하단(적색 점선) · 52주 고점(회색 점선)
            </div>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div class="reason-box">
              <div class="reason-box-title"><span>1. 낙폭 · 과매도</span><span class="tabular-nums" style="color:var(--accent);">${bd.drawdown_oversold ?? 0} / 40점</span></div>
              <div>${escapeHtml(sr.drawdown_oversold || `52주 고점 대비 ${selectedItem.mdd_52w_pct}%, RSI ${selectedItem.rsi_14}`)}</div>
            </div>
            <div class="reason-box">
              <div class="reason-box-title"><span>2. 추세 · 밸류에이션</span><span class="tabular-nums" style="color:var(--accent);">${bd.trend_valuation ?? 0} / 35점</span></div>
              <div>${escapeHtml(sr.trend_valuation || `200일 이격 ${fmtPct(selectedItem.disparity_200_pct)}`)}</div>
            </div>
            <div class="reason-box">
              <div class="reason-box-title"><span>3. 변동성 진정 필터</span><span class="tabular-nums" style="color:var(--emerald);">${bd.volatility_calming ?? 0} / 25점</span></div>
              <div>${escapeHtml(sr.volatility_calming || `20D 변동성 ${selectedItem.vol_20d_ann_pct}% (60D 고점 ${selectedItem.vol_20d_peak_60d_pct}%)`)}</div>
            </div>
            <div style="margin-top:4px;">
              <div style="font-size:0.78rem;font-weight:700;margin-bottom:6px;">펀더멘털 F-Score 체크리스트 (4점 이상 통과)</div>
              ${fChecklistHtml}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const strongCardsHtml =
    strongList.length > 0
      ? `<div class="radar-grid">
          ${strongList
            .map((item) => {
              const bd = item.score_breakdown || {};
              const isSelected = state.selectedRadarTicker === item.ticker;
              const fBadge = item.f_score_exempt
                ? `<span class="status-dot-badge badge-muted">ETF 면제</span>`
                : `<span class="status-dot-badge badge-accent">F-Score ${item.f_score}/6</span>`;
              return `
                <div class="radar-card interactive ${isSelected ? "selected" : ""}" data-radar-select="${escapeHtml(item.ticker)}">
                  <div class="radar-card-head">
                    <div>
                      <div style="font-size:0.95rem;font-weight:700;">${escapeHtml(item.name)} <span style="color:var(--muted);font-size:0.78rem;">(${escapeHtml(item.ticker)})</span></div>
                      <div style="font-size:0.76rem;color:var(--muted);margin-top:2px;">${escapeHtml(item.category)} · ${formatRadarPrice(item)} (<span class="${item.change_1d_pct >= 0 ? "positive" : "negative"}">${fmtPct(item.change_1d_pct)}</span>)</div>
                    </div>
                    <div class="score-pill tabular-nums">${item.total_score}점</div>
                  </div>
                  ${item.summary_reason ? `<div class="radar-summary-text">${escapeHtml(item.summary_reason)}</div>` : ""}
                  <div class="tag-row">
                    ${fBadge}
                    <span class="status-dot-badge badge-muted">MDD ${item.mdd_52w_pct}%</span>
                    <span class="status-dot-badge badge-muted">RSI ${item.rsi_14 ?? "-"}</span>
                    ${item.ai_briefing?.news_summary ? `<span class="status-dot-badge badge-ai">AI 브리핑</span>` : ""}
                    ${item.macd?.state === "BULLISH_CROSS" || item.macd?.state === "REBOUND_TURN" ? `<span class="status-dot-badge badge-normal">${escapeHtml(item.macd.label)}</span>` : ""}
                  </div>
                  <div style="display:flex;align-items:center;gap:10px;">
                    <div style="flex:1;">${renderRangeBarHtml(item.pos_52w_pct)}</div>
                    <div class="spark-wrap">${renderSparklineSvg((item.chart_1y || []).slice(-22).map((p) => p.close), 74, 24)}</div>
                  </div>
                  <div class="score-bars">
                    <div class="score-bar-row">
                      <span>낙폭·과매도</span>
                      <div class="score-bar-track"><div class="score-bar-fill" style="width:${(Number(bd.drawdown_oversold || 0) / 40) * 100}%"></div></div>
                      <span class="tabular-nums" style="text-align:right;">${bd.drawdown_oversold}/40</span>
                    </div>
                    <div class="score-bar-row">
                      <span>추세·밸류</span>
                      <div class="score-bar-track"><div class="score-bar-fill" style="width:${(Number(bd.trend_valuation || 0) / 35) * 100}%"></div></div>
                      <span class="tabular-nums" style="text-align:right;">${bd.trend_valuation}/35</span>
                    </div>
                    <div class="score-bar-row">
                      <span>변동성 진정</span>
                      <div class="score-bar-track"><div class="score-bar-fill" style="width:${(Number(bd.volatility_calming || 0) / 25) * 100}%;background:var(--emerald);"></div></div>
                      <span class="tabular-nums" style="text-align:right;">${bd.volatility_calming}/25</span>
                    </div>
                  </div>
                  <div class="tag-row">
                    ${(item.reason_tags || []).map((t) => `<span class="radar-tag">${escapeHtml(t)}</span>`).join("")}
                  </div>
                  <div style="display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--card-border);padding-top:8px;font-size:0.75rem;color:var(--accent);font-weight:600;">
                    <span>200일 이격 ${fmtPct(item.disparity_200_pct)}</span>
                    <span>${isSelected ? "상세 차트 표시 중" : "클릭하여 차트·근거 보기 →"}</span>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>`
      : `<div class="reason-list">현재 선택한 필터에서 75점 이상 '강력 기회' 종목이 없습니다. 억지 추천을 방지하기 위해 조건 미달 종목은 하단 관찰 후보에만 표시합니다.</div>`;

  const watchRowsHtml =
    watchList.length > 0
      ? watchList
          .map(
            (item) => `
          <tr class="radar-row-clickable ${state.selectedRadarTicker === item.ticker ? "selected" : ""}" data-radar-select="${escapeHtml(item.ticker)}">
            <td><strong>${escapeHtml(item.name)}</strong> <span style="color:var(--muted);">(${escapeHtml(item.ticker)})</span></td>
            <td>${escapeHtml(item.category)}</td>
            <td class="tabular-nums">${formatRadarPrice(item)}</td>
            <td>${renderSparklineSvg((item.chart_1y || []).slice(-22).map((p) => p.close), 62, 20)}</td>
            <td class="tabular-nums"><strong style="color:${item.total_score >= 60 ? "var(--accent)" : "var(--text)"};">${item.total_score}</strong>/100</td>
            <td>${item.f_score_exempt ? `<span class="status-dot-badge badge-muted">ETF 면제</span>` : `<span class="status-dot-badge badge-accent">${item.f_score}/6</span>`}</td>
            <td class="tabular-nums negative">${item.mdd_52w_pct}%</td>
            <td class="tabular-nums">${item.rsi_14 ?? "-"}</td>
            <td>${(item.reason_tags || []).slice(0, 3).map((t) => `<span class="radar-tag">${escapeHtml(t)}</span>`).join(" ")}</td>
          </tr>
        `
          )
          .join("")
      : `<tr><td colspan="9" style="text-align:center;color:var(--muted);padding:16px;">해당 분류의 관찰 후보가 없습니다.</td></tr>`;

  const earningsHtml =
    earningsList.length > 0
      ? earningsList
          .map(
            (item) => `
          <tr class="radar-row-clickable ${state.selectedRadarTicker === item.ticker ? "selected" : ""}" data-radar-select="${escapeHtml(item.ticker)}">
            <td><strong>${escapeHtml(item.name)}</strong> (${escapeHtml(item.ticker)})</td>
            <td class="tabular-nums">${formatRadarPrice(item)}</td>
            <td class="tabular-nums negative">${item.mdd_52w_pct}%</td>
            <td><span class="status-dot-badge badge-alert">F-Score ${item.f_score}/6</span></td>
            <td>${(item.failed_criteria_ko || []).map((c) => `<span class="radar-tag" style="border-color:rgba(248,113,113,0.4);color:var(--danger);">${escapeHtml(c)} 미달</span>`).join(" ") || "재무 데이터 부족"}</td>
          </tr>
        `
          )
          .join("")
      : `<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:14px;">F-Score 4점 미만으로 격리된 종목이 없습니다.</td></tr>`;

  el.innerHTML = `
    <div class="meta-bar">
      <span style="font-weight:700;color:var(--text);">기회포착 레이더 (F-Score 과락 필터 + 100점 정량 스코어링 + 종목별 차트)</span>
      <span>기준일: ${escapeHtml(radar.generated_at_kst?.replace("T", " ").slice(0, 16) || "-")} KST</span>
    </div>

    ${safetyBannerHtml}

    <div class="summary-grid">
      <div class="summary-card">
        <div class="summary-label">감시 유니버스 스캔</div>
        <div class="summary-value tabular-nums">${s.total_scanned ?? 0}종</div>
        <div class="summary-sub">미국 초우량주 ${usTotalCount} + 글로벌·섹터 ETF ${krTotalCount}</div>
      </div>
      <div class="summary-card">
        <div class="summary-label">강력 기회 (75점 이상)</div>
        <div class="summary-value tabular-nums positive">${s.strong_count ?? 0}종</div>
        <div class="summary-sub">B안 리밸런싱 후보군</div>
      </div>
      <div class="summary-card">
        <div class="summary-label">관찰 후보 (F-Score 통과)</div>
        <div class="summary-value tabular-nums">${s.watchlist_count ?? 0}종</div>
        <div class="summary-sub">75점 미만 대기 목록 (행 클릭 시 차트)</div>
      </div>
      <div class="summary-card">
        <div class="summary-label">실적 주의 (F-Score &lt; 4)</div>
        <div class="summary-value tabular-nums warning-text">${s.earnings_watch_count ?? 0}종</div>
        <div class="summary-sub">추천 자동 제외 · 격리</div>
      </div>
    </div>

    ${detailPanelHtml}

    <div class="panel">
      <div class="filter-row" style="margin-bottom:14px;gap:10px;flex-wrap:wrap;">
        <div class="radar-filter-toolbar">
          <div class="subtab-bar">
            <button class="subtab-btn ${state.radarFilter === "ALL" ? "active" : ""}" data-radar-filter="ALL">전체 (${allRadarItems.length})</button>
            <button class="subtab-btn ${state.radarFilter === "US_STOCK" ? "active" : ""}" data-radar-filter="US_STOCK">미국 초우량주 (${usTotalCount})</button>
            <button class="subtab-btn ${state.radarFilter === "KR_ETF" ? "active" : ""}" data-radar-filter="KR_ETF">글로벌·섹터 ETF (${krTotalCount})</button>
          </div>
          <select class="select-field" id="radar-category-select" aria-label="섹터/카테고리 필터">
            <option value="ALL" ${state.radarCategory === "ALL" ? "selected" : ""}>전체 섹터·카테고리</option>
            ${availableCategories
              .map(
                (cat) =>
                  `<option value="${escapeHtml(cat)}" ${state.radarCategory === cat ? "selected" : ""}>${escapeHtml(cat)}</option>`
              )
              .join("")}
          </select>
          <input type="search" class="input-field" id="radar-search-input" value="${escapeHtml(state.radarQuery)}" placeholder="종목명 · 티커 · 섹터 검색" />
        </div>
        ${
          acwx
            ? `<span class="metric-chip">미국 제외 글로벌 비교(ACWX): $${acwx.close} · MDD ${acwx.mdd_52w_pct}% · 200D ${fmtPct(acwx.disparity_200_pct)}</span>`
            : ""
        }
      </div>

      <div class="panel-header" style="margin-bottom:10px;">
        <div class="panel-title">🔥 강력 기회 TOP 랭킹 (75점 이상)</div>
      </div>
      ${strongCardsHtml}
    </div>

    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">관찰 후보 (F-Score 통과 · 75점 미만)</div>
          <div class="panel-sub">총점 순 정렬 · 각 종목 행을 클릭하면 상단에 1년 차트와 상세 산출 근거가 표시됩니다</div>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>종목</th>
              <th>분류</th>
              <th>현재가</th>
              <th>90일 추세</th>
              <th>총점</th>
              <th>F-Score</th>
              <th>52주 MDD</th>
              <th>RSI(14)</th>
              <th>근거 태그</th>
            </tr>
          </thead>
          <tbody>${watchRowsHtml}</tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <div class="panel-header" style="margin-bottom:${state.showEarningsWatch ? "12px" : "0"};">
        <div>
          <div class="panel-title">⚠️ 실적 주의 격리 목록 (F-Score 4점 미만 · ${earningsList.length}종)</div>
          <div class="panel-sub">가격 낙폭이 커도 펀더멘털 과락 기준 미달로 매수 추천에서 제외된 개별주</div>
        </div>
        <button class="btn btn-outline btn-sm" id="toggle-earnings-watch-btn">
          ${state.showEarningsWatch ? "접기" : "목록 보기"}
        </button>
      </div>
      ${
        state.showEarningsWatch
          ? `<div class="table-wrap">
               <table class="data-table">
                 <thead>
                   <tr>
                     <th>종목</th>
                     <th>현재가</th>
                     <th>52주 MDD</th>
                     <th>F-Score</th>
                     <th>과락 사유</th>
                   </tr>
                 </thead>
                 <tbody>${earningsHtml}</tbody>
               </table>
             </div>`
          : ""
      }
    </div>
  `;

  el.querySelectorAll("[data-radar-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.radarFilter = btn.dataset.radarFilter;
      renderRadarView();
    });
  });

  document.getElementById("radar-category-select")?.addEventListener("change", (e) => {
    state.radarCategory = e.target.value;
    renderRadarView();
  });

  document.getElementById("radar-search-input")?.addEventListener("input", (e) => {
    const caret = e.target.selectionStart;
    state.radarQuery = e.target.value;
    renderRadarView();
    const nextInp = document.getElementById("radar-search-input");
    if (nextInp) {
      nextInp.focus();
      try {
        nextInp.setSelectionRange(caret, caret);
      } catch {}
    }
  });

  el.querySelectorAll("[data-radar-select]").forEach((node) => {
    node.addEventListener("click", () => {
      state.selectedRadarTicker = node.dataset.radarSelect;
      renderRadarView();
      document.getElementById("radar-detail-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  });

  document.getElementById("close-radar-detail-btn")?.addEventListener("click", () => {
    state.selectedRadarTicker = null;
    renderRadarView();
  });

  document.getElementById("toggle-earnings-watch-btn")?.addEventListener("click", () => {
    state.showEarningsWatch = !state.showEarningsWatch;
    renderRadarView();
  });

  if (state.activeTab === "radar" && selectedItem) {
    const canvas = document.getElementById("radar-detail-canvas");
    if (canvas) renderRadarDetailChart(canvas, selectedItem);
  }
}

function seasonCellBg(winRatePct) {
  const w = Number(winRatePct || 50);
  if (w >= 70) return "rgba(74, 222, 128, 0.24)";
  if (w >= 60) return "rgba(52, 211, 153, 0.16)";
  if (w >= 50) return "rgba(56, 189, 248, 0.11)";
  if (w >= 40) return "rgba(251, 191, 36, 0.14)";
  return "rgba(248, 113, 113, 0.22)";
}

function corrCellBg(val) {
  const v = Number(val || 0);
  if (v >= 0.85) return "rgba(56, 189, 248, 0.35)";
  if (v >= 0.5) return "rgba(56, 189, 248, 0.20)";
  if (v >= 0.15) return "rgba(148, 163, 184, 0.12)";
  if (v <= -0.1) return "rgba(74, 222, 128, 0.24)";
  return "rgba(251, 191, 36, 0.14)";
}

function renderTimeseriesView() {
  const el = document.getElementById("timeseries-content");
  if (!el) return;

  const ts = state.longtermTs;
  if (!ts || !ts.assets) {
    el.innerHTML = `
      <div class="panel">
        <div class="panel-title">장기 시계열 분석</div>
        <div class="panel-sub" style="margin-top:6px;">longterm_ts.json 데이터를 아직 불러오지 못했습니다.</div>
      </div>
    `;
    return;
  }

  const assetOrder = ["^GSPC", "^NDX", "SCHD", "GLD", "IEF", "KRW=X"].filter(
    (sym) => ts.assets[sym]
  );
  if (!ts.assets[state.selectedTsAsset]) {
    state.selectedTsAsset = assetOrder[0];
  }
  const activeAsset = ts.assets[state.selectedTsAsset];
  const lt = activeAsset.log_trend || {};
  const seas = activeAsset.seasonality || {};
  const metrics = activeAsset.metrics || {};
  const hmm = ts.hmm_regime || {};
  const probs = hmm.probabilities_pct || {};
  const cross = hmm.leading_cross_summary || {};
  const hrp = ts.hrp || {};
  const corr = hrp.correlation_matrix || {};

  // Bootstrap source toggle
  const bsData =
    state.bootstrapTarget === "HRP5"
      ? ts.portfolios?.hrp_5asset?.bootstrap
      : state.bootstrapTarget === "HRP3"
        ? ts.portfolios?.hrp_3asset_equity?.bootstrap
        : activeAsset.bootstrap;
  const bsLabel =
    state.bootstrapTarget === "HRP5"
      ? "코어 5종 HRP"
      : state.bootstrapTarget === "HRP3"
        ? "주식 3종 HRP"
        : activeAsset.short_name;

  const zBadgeClass =
    lt.latest_z_score <= -0.75
      ? "badge-normal"
      : lt.latest_z_score >= 1.5
        ? "badge-alert"
        : lt.latest_z_score >= 0.75
          ? "badge-watch"
          : "badge-accent";

  const crossSeverityClass =
    cross.severity === "ALERT" ? "danger" : cross.severity === "CAUTION" ? "" : "";

  const corrSymbols = ["^GSPC", "^NDX", "SCHD", "GLD", "IEF"];
  const corrShort = { "^GSPC": "S&P", "^NDX": "NDX", SCHD: "SCHD", GLD: "GLD", IEF: "IEF" };

  el.innerHTML = `
    <div class="meta-bar">
      <span style="font-weight:700;color:var(--text);">장기 시계열 분석 &amp; 5자산 HRP 위험 균형 (${ts.lookback_years || 20}년)</span>
      <span>기준일: ${escapeHtml(ts.generated_at_kst?.replace("T", " ").slice(0, 16) || "-")} KST · 엔진: ${escapeHtml(hrp.backend || "HRP")}</span>
    </div>

    <!-- HMM 3-Regime Panel -->
    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">Gaussian HMM 3국면 시장 탐지 (S&amp;P500 기준)</div>
          <div class="panel-sub">일간 수익률 · 20일 실현 변동성 기반 현재 국면 확률 및 선행지표 4종 교차 판정 (${escapeHtml(hmm.as_of_date || "-")})</div>
        </div>
        <span class="status-dot-badge ${hmm.crisis_alert ? "badge-alert" : hmm.dominant_code === "STABLE_BULL" ? "badge-normal" : "badge-watch"}">
          현재 우세: ${escapeHtml(hmm.dominant_label || "-")} (${probs[hmm.dominant_code] ?? 0}%)
        </span>
      </div>

      ${
        cross.verdict
          ? (() => {
              const normalizedVerdict = String(cross.verdict)
                .replaceAll("방어 코어 비중 보강 및 C안 차단", "방어 코어 비중 보강 · B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장")
                .replaceAll("C안 공격 진입 차단 권장", "B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장")
                .replaceAll("방어적 B안 운용 및 C안 제한 권장", "B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장");
              return `<div class="alert-banner ${crossSeverityClass}" style="margin-bottom:10px;">
                <span>${cross.severity === "ALERT" ? "🚨" : cross.severity === "CAUTION" ? "⚠️" : "✅"} ${escapeHtml(normalizedVerdict)}</span>
                <span class="status-dot-badge ${cross.block_c_plan ? "badge-alert" : "badge-normal"}">${cross.block_c_plan ? "B·C안 비추천" : "위험 신호 없음"}</span>
              </div>`;
            })()
          : ""
      }

      <div class="hmm-prob-bar">
        <div class="hmm-seg bull" style="width:${probs.STABLE_BULL ?? 0}%">${(probs.STABLE_BULL ?? 0) >= 12 ? `안정 상승 ${probs.STABLE_BULL}%` : ""}</div>
        <div class="hmm-seg trans" style="width:${probs.TRANSITION ?? 0}%">${(probs.TRANSITION ?? 0) >= 12 ? `전환 ${probs.TRANSITION}%` : ""}</div>
        <div class="hmm-seg crisis" style="width:${probs.HIGH_VOL_CRISIS ?? 0}%">${(probs.HIGH_VOL_CRISIS ?? 0) >= 12 ? `고변동 위기 ${probs.HIGH_VOL_CRISIS}%` : ""}</div>
      </div>

      <div class="chart-metrics-row">
        ${(hmm.regime_stats || [])
          .map(
            (rs) =>
              `<span class="metric-chip">${escapeHtml(rs.label)}: 연수익 <strong>${fmtPct(rs.ann_return_pct, 1)}</strong> · 변동성 <strong>${rs.ann_vol_pct}%</strong> · 비중 ${rs.day_share_pct}%</span>`
          )
          .join("")}
      </div>

      <div class="ts-chart-wrap compact">
        <canvas id="ts-hmm-canvas"></canvas>
      </div>
    </div>

    <!-- Asset Selector & Log Trend Regression Channel -->
    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">15–20년 로그 추세 회귀 채널 (±1σ · ±2σ)</div>
          <div class="panel-sub">${escapeHtml(activeAsset.name)} (${escapeHtml(activeAsset.symbol)}) · ${lt.start_date} ~ ${lt.end_date} (${activeAsset.years_available}년)</div>
        </div>
        <span class="status-dot-badge ${zBadgeClass}">Z-score ${lt.latest_z_score >= 0 ? "+" : ""}${lt.latest_z_score} · ${escapeHtml(lt.zone_label || "-")}</span>
      </div>

      <div class="ts-asset-bar" style="margin-bottom:12px;">
        ${assetOrder
          .map(
            (sym) =>
              `<button class="ts-asset-btn ${state.selectedTsAsset === sym ? "active" : ""}" data-ts-asset="${sym}">${escapeHtml(ts.assets[sym].short_name)}</button>`
          )
          .join("")}
      </div>

      <div class="chart-metrics-row">
        <span class="metric-chip">추세 CAGR <strong>${fmtPct(lt.annual_trend_cagr_pct)}</strong></span>
        <span class="metric-chip">R² 설명력 <strong>${lt.r_squared}</strong></span>
        <span class="metric-chip">실제 CAGR <strong>${fmtPct(metrics.cagr_pct)}</strong></span>
        <span class="metric-chip">샤프 <strong>${metrics.sharpe}</strong></span>
        <span class="metric-chip">소르티노 <strong>${metrics.sortino}</strong></span>
        <span class="metric-chip">역대 MDD <strong class="negative">${metrics.max_drawdown_pct}%</strong></span>
        <span class="metric-chip">월간 승률 <strong>${metrics.win_month_pct}%</strong></span>
      </div>

      <div class="ts-chart-wrap">
        <canvas id="ts-logtrend-canvas"></canvas>
      </div>
    </div>

    <!-- STL & 20Y Monthly Seasonality Heatmap -->
    <div class="panel">
      <div class="panel-header">
        <div>
          <div class="panel-title">STL 분해 &amp; 월별 계절성 승률 히트맵 (${escapeHtml(activeAsset.short_name)})</div>
          <div class="panel-sub">추세 강도 ${seas.stl?.trend_strength ?? "-"} · 계절성 강도 ${seas.stl?.seasonal_strength ?? "-"} · 파란 테두리 = 현재 월(${seas.stl?.current_month ?? "-"}월)</div>
        </div>
        <div class="tag-row">
          <span class="status-dot-badge badge-normal">강세월: ${(seas.best_months || []).map((m) => `${m}월`).join(", ")}</span>
          <span class="status-dot-badge badge-alert">약세월: ${(seas.worst_months || []).map((m) => `${m}월`).join(", ")}</span>
        </div>
      </div>

      <div class="seasonality-grid">
        ${(seas.months || [])
          .map(
            (m) => `
          <div class="season-cell ${m.month === seas.stl?.current_month ? "current-month" : ""}" style="background:${seasonCellBg(m.win_rate_pct)};">
            <div class="season-month">${m.label} <span style="color:var(--muted);font-weight:500;">(${m.sample_years}년)</span></div>
            <div class="season-win tabular-nums">${m.win_rate_pct}%</div>
            <div class="season-avg tabular-nums">평균 ${fmtPct(m.avg_return_pct)}</div>
            <div class="season-avg tabular-nums" style="color:var(--muted);">STL ${fmtPct(m.stl_effect_pct)}</div>
          </div>
        `
          )
          .join("")}
      </div>
    </div>

    <!-- Bottom 2-Col Grid: HRP Comparison & Block Bootstrap Fan Chart -->
    <div class="two-col-grid">
      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">HRP 위험 균형 비중 비교</div>
            <div class="panel-sub">공통 구간 ${hrp.overlap_start_date} ~ ${hrp.overlap_end_date} (${hrp.overlap_trading_days}거래일) · A안은 목표 비중 90% + HRP 10% 블렌딩(±8%p 이탈 제한)</div>
          </div>
        </div>
        <div class="ts-chart-wrap compact">
          <canvas id="ts-hrp-canvas"></canvas>
        </div>
        <div class="table-wrap">
          <table class="corr-table tabular-nums">
            <thead>
              <tr>
                <th>상관계수</th>
                ${corrSymbols.map((s) => `<th>${corrShort[s]}</th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${corrSymbols
                .map(
                  (r) => `
                <tr>
                  <th>${corrShort[r]}</th>
                  ${corrSymbols
                    .map((c) => {
                      const val = corr[r]?.[c] ?? 0;
                      return `<td style="background:${corrCellBg(val)};">${Number(val).toFixed(2)}</td>`;
                    })
                    .join("")}
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <div class="panel-header">
          <div>
            <div class="panel-title">블록 부트스트랩 미래 수익 팬 차트 (10년)</div>
            <div class="panel-sub">6개월 연속 블록 ${bsData?.iterations?.toLocaleString() || 2000}회 복원 추출 (시작 자산 100 기준)</div>
          </div>
          <div class="subtab-bar">
            <button class="subtab-btn ${state.bootstrapTarget === "ASSET" ? "active" : ""}" data-bs-target="ASSET">선택 자산</button>
            <button class="subtab-btn ${state.bootstrapTarget === "HRP5" ? "active" : ""}" data-bs-target="HRP5">5자산 HRP</button>
            <button class="subtab-btn ${state.bootstrapTarget === "HRP3" ? "active" : ""}" data-bs-target="HRP3">주식 3종 HRP</button>
          </div>
        </div>
        ${
          bsData
            ? `<div class="chart-metrics-row">
                 <span class="metric-chip">5년 P10/P50/P90 CAGR: <strong>${bsData.horizon_5y.p10_cagr_pct}% / ${bsData.horizon_5y.p50_cagr_pct}% / ${bsData.horizon_5y.p90_cagr_pct}%</strong></span>
                 <span class="metric-chip">10년 P10/P50/P90 CAGR: <strong>${bsData.horizon_10y.p10_cagr_pct}% / ${bsData.horizon_10y.p50_cagr_pct}% / ${bsData.horizon_10y.p90_cagr_pct}%</strong></span>
                 <span class="metric-chip">10년 원금보존 확률: <strong class="positive">${bsData.horizon_10y.prob_profit_pct}%</strong></span>
               </div>`
            : ""
        }
        <div class="ts-chart-wrap compact">
          <canvas id="ts-bootstrap-canvas"></canvas>
        </div>
      </div>
    </div>
  `;

  el.querySelectorAll("[data-ts-asset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedTsAsset = btn.dataset.tsAsset;
      renderTimeseriesView();
    });
  });

  el.querySelectorAll("[data-bs-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bootstrapTarget = btn.dataset.bsTarget;
      renderTimeseriesView();
    });
  });

  if (state.activeTab === "timeseries") {
    const hmmCanvas = document.getElementById("ts-hmm-canvas");
    const ltCanvas = document.getElementById("ts-logtrend-canvas");
    const hrpCanvas = document.getElementById("ts-hrp-canvas");
    const bsCanvas = document.getElementById("ts-bootstrap-canvas");
    if (hmmCanvas) renderHmmHistoryChart(hmmCanvas, hmm);
    if (ltCanvas) renderLogTrendChart(ltCanvas, activeAsset);
    if (hrpCanvas) renderHrpComparisonChart(hrpCanvas, hrp, state.profile, state.coreMarket);
    if (bsCanvas && bsData) renderBootstrapFanChart(bsCanvas, bsData, bsLabel);
  }
}

// ---------------------------------------------------------------------------
// News View (Market News & Big News Spotlight)
// ---------------------------------------------------------------------------
function formatRelativeTimeKo(isoStr) {
  if (!isoStr) return "";
  const ts = Date.parse(isoStr);
  if (!Number.isFinite(ts)) return isoStr.slice(5, 16);
  const diffMin = Math.max(1, Math.floor((Date.now() - ts) / 60000));
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}일 전`;
}

function directionMeta(dir) {
  const d = String(dir || "MIXED").toUpperCase();
  if (d === "BULLISH") return { label: "호재", cls: "bullish" };
  if (d === "BEARISH") return { label: "악재", cls: "bearish" };
  return { label: "양면 · 주의", cls: "mixed" };
}

function renderNewsView() {
  const el = document.getElementById("news-content");
  if (!el) return;

  const news = state.marketNews;
  if (!news || !Array.isArray(news.articles) || news.articles.length === 0) {
    el.innerHTML = `
      <div class="panel">
        <div class="panel-title">뉴스 브리핑</div>
        <div class="panel-sub" style="margin-top:6px;">market_news.json 데이터를 아직 불러오지 못했습니다. 매일 07:10 / 16:10 KST 자동 배치에서 갱신됩니다.</div>
      </div>
    `;
    return;
  }

  const bigNews = news.big_news || [];
  const briefing = news.daily_briefing || {};
  const counts = news.category_counts || {};
  const updated = news.generated_at_kst ? news.generated_at_kst.replace("T", " ").slice(0, 16) : "-";

  const spotlightHtml =
    bigNews.length > 0
      ? `
        <div>
          <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
            <span class="pulse-dot critical"></span>
            <span style="font-size:1.02rem;font-weight:800;color:#fff;">오늘의 빅 뉴스 스포트라이트</span>
            <span class="status-dot-badge badge-alert">${bigNews.length}건 주목</span>
          </div>
          <div class="bignews-spotlight-grid">
            ${bigNews
              .map((item, bIdx) => {
                const lvl = item.impact_level === "CRITICAL" ? "critical" : "high";
                const lvlLabel = lvl === "critical" ? "매우 중요 · BIG" : "주요 이슈";
                const dm = directionMeta(item.direction);
                const dispTitle = item.title_ko || item.title || "";
                const bigKey = `big::${item.link || bIdx}`;
                const isExpanded = state.expandedNewsIds.has(bigKey);
                const origLine =
                  item.title_ko && item.title && item.title_ko !== item.title
                    ? `<div style="font-size:0.74rem;color:var(--muted);">원문: ${escapeHtml(item.title)}</div>`
                    : "";
                const detailSummary = item.summary_ko || item.raw_summary || "";
                return `
                  <article class="bignews-card ${lvl} news-card-clickable ${isExpanded ? "expanded" : ""}" data-news-toggle="${escapeHtml(bigKey)}" role="button" tabindex="0" aria-expanded="${isExpanded}">
                    <div class="bignews-card-head">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span class="pulse-dot ${lvl}"></span>
                        <span class="big-badge ${lvl}">${lvlLabel}</span>
                        <span class="dir-pill ${dm.cls}">${dm.label}</span>
                      </div>
                      <span class="status-dot-badge badge-muted">${escapeHtml(item.category_label || "")}</span>
                    </div>
                    <div class="bignews-headline">${escapeHtml(dispTitle)}</div>
                    ${origLine}
                    ${
                      item.why_it_matters
                        ? `<div class="bignews-impact-box"><strong>내 포트폴리오 영향:</strong> ${escapeHtml(item.why_it_matters)}</div>`
                        : ""
                    }
                    <div class="news-card-drawer">
                      <div style="font-size:0.74rem;font-weight:700;color:var(--accent);">${item.summary_source === "AI_BODY" ? "AI 본문 요약" : item.summary_source === "BODY_EXCERPT" ? "기사 본문 발췌" : "핵심 요약"}</div>
                      <div>${escapeHtml(detailSummary || "상세 요약이 제공되지 않아 원문 버튼을 통해 확인하실 수 있습니다.")}</div>
                      <div style="display:flex;justify-content:flex-end;">
                        <a class="news-link-btn" href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">원문 기사 열기 ↗</a>
                      </div>
                    </div>
                    <div class="bignews-meta">
                      <span>${escapeHtml(item.source || "")} · ${escapeHtml(formatRelativeTimeKo(item.published_at_kst))}</span>
                      <div style="display:flex;align-items:center;gap:8px;">
                        <span class="news-expand-hint">${isExpanded ? "접기" : "요약"} <span class="news-expand-icon">▾</span></span>
                        <a class="news-link-btn" href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">원문 ↗</a>
                      </div>
                    </div>
                  </article>
                `;
              })
              .join("")}
          </div>
        </div>
      `
      : "";

  const briefingHtml =
    (briefing.market_lines || []).length > 0
      ? `
        <div class="daily-briefing-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div style="font-size:0.95rem;font-weight:800;color:#e0f2fe;">✨ 오늘의 AI 시황 3줄 요약</div>
            <span class="status-dot-badge badge-ai">${escapeHtml(news.ai_context?.model || "gemini-helium")}</span>
          </div>
          <div class="daily-briefing-lines">
            ${briefing.market_lines.map((line) => `<div>• ${escapeHtml(line)}</div>`).join("")}
          </div>
          ${
            briefing.core5_impact
              ? `<div class="daily-briefing-core"><strong>코어 5종 코멘트:</strong> ${escapeHtml(briefing.core5_impact)}</div>`
              : ""
          }
        </div>
      `
      : "";

  const tabs = [
    { id: "ALL", label: `전체 (${counts.ALL ?? news.articles.length})` },
    { id: "BIG", label: `빅 뉴스 (${counts.BIG ?? bigNews.length})` },
    { id: "US_EQUITY", label: `미국 증시 (${counts.US_EQUITY ?? 0})` },
    { id: "MACRO_FX", label: `거시·금리·환율 (${counts.MACRO_FX ?? 0})` },
    { id: "GOLD_BOND_DIV", label: `금·채권·배당 (${counts.GOLD_BOND_DIV ?? 0})` },
    { id: "RADAR_PICKS", label: `레이더 종목 (${counts.RADAR_PICKS ?? 0})` }
  ];

  const q = (state.newsQuery || "").trim().toLowerCase();
  const filtered = news.articles.filter((a) => {
    if (state.newsCategory === "BIG" && !a.is_big_news) return false;
    if (state.newsCategory !== "ALL" && state.newsCategory !== "BIG" && a.category !== state.newsCategory) return false;
    if (q) {
      const hay = [a.title, a.title_ko, a.source, a.category_label, a.related_ticker, a.why_it_matters]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const listHtml =
    filtered.length > 0
      ? filtered
          .map((a, idx) => {
            const dispTitle = a.title_ko || a.title || "";
            const dm = directionMeta(a.direction);
            const newsKey = `art::${a.link || idx}`;
            const isExpanded = state.expandedNewsIds.has(newsKey);
            const summaryText = a.summary_ko || a.raw_summary || "요약 내용을 불러오지 못했습니다. 원문 버튼으로 기사를 확인해 주세요.";
            return `
              <article class="news-card news-card-clickable ${a.is_big_news ? "is-big" : ""} ${isExpanded ? "expanded" : ""}" data-news-toggle="${escapeHtml(newsKey)}" role="button" tabindex="0" aria-expanded="${isExpanded}">
                <div class="news-card-main">
                  <div style="min-width:0;flex:1;">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                      ${a.is_big_news ? `<span class="big-badge ${a.impact_level === "CRITICAL" ? "critical" : "high"}">BIG</span>` : ""}
                      <span class="status-dot-badge badge-muted">${escapeHtml(a.category_label || "")}</span>
                      ${a.related_ticker ? `<span class="status-dot-badge badge-accent">${escapeHtml(a.related_ticker)}</span>` : ""}
                      <span class="dir-pill ${dm.cls}">${dm.label}</span>
                    </div>
                    <div class="news-card-title">${escapeHtml(dispTitle)}</div>
                    ${
                      a.title_ko && a.title && a.title_ko !== a.title
                        ? `<div style="font-size:0.74rem;color:var(--muted);margin-top:2px;">${escapeHtml(a.title)}</div>`
                        : ""
                    }
                    <div class="news-card-sub">
                      <span>${escapeHtml(a.source || "")}</span>
                      <span>·</span>
                      <span>${escapeHtml(formatRelativeTimeKo(a.published_at_kst))}</span>
                      ${a.lang === "en" ? `<span>· 영문 원문</span>` : ""}
                    </div>
                  </div>
                  <div class="news-card-actions">
                    <a class="news-link-btn" href="${escapeHtml(a.link)}" target="_blank" rel="noopener noreferrer">원문 ↗</a>
                    <span class="news-expand-hint">${isExpanded ? "접기" : "요약 펼치기"} <span class="news-expand-icon">▾</span></span>
                  </div>
                </div>
                <div class="news-card-drawer">
                  <div style="font-size:0.75rem;font-weight:700;color:var(--accent);">${a.summary_source === "AI_BODY" ? "AI 본문 요약" : a.summary_source === "BODY_EXCERPT" ? "기사 본문 발췌" : "핵심 요약"}</div>
                  <div>${escapeHtml(summaryText)}</div>
                  ${
                    a.why_it_matters && a.why_it_matters !== summaryText
                      ? `<div class="bignews-impact-box" style="margin-top:2px;"><strong>내 포트폴리오 영향:</strong> ${escapeHtml(a.why_it_matters)}</div>`
                      : ""
                  }
                  <div style="display:flex;justify-content:flex-end;">
                    <a class="news-link-btn" href="${escapeHtml(a.link)}" target="_blank" rel="noopener noreferrer">원문 기사 열기 ↗</a>
                  </div>
                </div>
              </article>
            `;
          })
          .join("")
      : `<div class="reason-list" style="text-align:center;padding:24px;">선택한 분류/검색어에 해당하는 기사가 없습니다.</div>`;

  el.innerHTML = `
    <div class="meta-bar">
      <span style="font-weight:700;color:var(--text);">맞춤 뉴스 브리핑 &amp; 빅 뉴스 스포트라이트</span>
      <span>갱신: ${escapeHtml(updated)} KST · Google News RSS + Yahoo Finance</span>
    </div>

    ${spotlightHtml}
    ${briefingHtml}

    <div class="panel">
      <div class="news-toolbar" style="margin-bottom:12px;">
        <div class="subtab-bar" style="flex-wrap:wrap;">
          ${tabs
            .map(
              (t) =>
                `<button class="subtab-btn ${state.newsCategory === t.id ? "active" : ""}" data-news-cat="${t.id}">${escapeHtml(t.label)}</button>`
            )
            .join("")}
        </div>
        <input type="search" class="input-field" id="news-search-input" value="${escapeHtml(state.newsQuery)}" placeholder="기사 검색 (예: 금리, 환율, UNH...)" />
      </div>
      <div class="news-list">${listHtml}</div>
    </div>
  `;

  el.querySelectorAll("[data-news-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.newsCategory = btn.dataset.newsCat;
      renderNewsView();
    });
  });

  // External link buttons MUST stopPropagation so only "원문 ↗" navigates without toggling drawer
  el.querySelectorAll(".news-link-btn").forEach((anchor) => {
    anchor.addEventListener("click", (e) => {
      e.stopPropagation();
    });
  });

  // Click anywhere on card (or Enter/Space) to expand/collapse inline summary drawer
  el.querySelectorAll("[data-news-toggle]").forEach((card) => {
    const toggle = () => {
      const key = card.dataset.newsToggle;
      if (state.expandedNewsIds.has(key)) {
        state.expandedNewsIds.delete(key);
      } else {
        state.expandedNewsIds.add(key);
      }
      renderNewsView();
    };
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  });

  const searchInp = document.getElementById("news-search-input");
  searchInp?.addEventListener("input", (e) => {
    const caret = e.target.selectionStart;
    state.newsQuery = e.target.value;
    renderNewsView();
    const nextInp = document.getElementById("news-search-input");
    if (nextInp) {
      nextInp.focus();
      try {
        nextInp.setSelectionRange(caret, caret);
      } catch {}
    }
  });
}

// ---------------------------------------------------------------------------
// Settings & Ledger View
// ---------------------------------------------------------------------------
function renderSettingsView() {
  const profile = state.profile;
  const coreEtfs = state.coreMarket?.core_etfs || [];
  const parking = state.coreMarket?.parking_etf;

  // Account Breakdown Donut & Holdings P&L Table (Priority 2 + User P&L Request)
  renderAccountBreakdownAndHoldings();

  // Pipeline Health Monitor Panel (Priority 2)
  const healthPanel = document.getElementById("pipeline-health-panel");
  if (healthPanel) {
    const health = evaluatePipelineHealth();
    healthPanel.innerHTML = `
      <div class="panel-header">
        <div>
          <div class="panel-title">데이터 파이프라인 헬스 모니터</div>
          <div class="panel-sub">GitHub Actions 배치 갱신 신선도 및 캐시(stale) 대체 여부를 점검합니다</div>
        </div>
        <span class="health-pill ${health.allOk ? "ok" : "warn"}">${health.allOk ? "● 전체 정상" : "▲ 점검 필요"}</span>
      </div>
      <div class="health-grid">
        ${health.engines
          .map(
            (eng) => `
          <div class="health-card">
            <div class="health-card-head">
              <span>${escapeHtml(eng.name)}</span>
              <span class="status-dot-badge ${eng.ok ? "badge-normal" : "badge-watch"}">${escapeHtml(eng.statusText)}</span>
            </div>
            <div style="font-size:0.76rem;color:var(--text-sub);" class="tabular-nums">${escapeHtml(eng.updatedAt)} (${escapeHtml(eng.ageText)})</div>
            <div style="font-size:0.74rem;color:var(--muted);">${escapeHtml(eng.detail)}</div>
          </div>
        `
          )
          .join("")}
      </div>
    `;
  }

  // Profile form values
  document.getElementById("set-income-bracket").value = profile.incomeBracket;
  document.getElementById("set-isa-type").value = profile.isaType;
  document.getElementById("set-isa-opened").value = profile.isaOpenedAt || "";
  document.getElementById("set-irp-enabled").checked = Boolean(profile.irpEnabled);
  document.getElementById("set-guardrail").value = String(profile.liquidityGuardrailPct);
  document.getElementById("set-guardrail-val").textContent = `${profile.liquidityGuardrailPct}%`;
  document.getElementById("set-radar-budget").value = String(profile.radarBudgetPct ?? 25);
  document.getElementById("set-radar-budget-val").textContent = `${profile.radarBudgetPct ?? 25}%`;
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

  // Populate modal ticker options (Core 5 + Parking + ALL Radar incl. earnings_watch + existing tx tickers)
  const tickerSelect = document.getElementById("tx-ticker");
  const uniqueOptions = getAllTickerOptions();
  tickerSelect.innerHTML = uniqueOptions
    .map((e) => `<option value="${escapeHtml(e.ticker)}">${escapeHtml(e.name)} (${escapeHtml(e.ticker)})</option>`)
    .join("");

  // Transaction Ledger Table (with Account / Type / Search filters)
  renderLedgerTable(uniqueOptions);
}

function renderAccountBreakdownAndHoldings() {
  const p = state.portfolio;
  if (!p) return;

  const donutCanvas = document.getElementById("account-donut-canvas");
  if (donutCanvas) {
    accountDonutChart = renderAccountDonutChart(donutCanvas, accountDonutChart, p);
  }

  const cardsEl = document.getElementById("account-breakdown-cards");
  if (cardsEl) {
    const pensionCap = Number(state.taxRules?.pension_savings?.annual_tax_credit_limit_krw ?? 6000000);
    const isaCap = Number(state.taxRules?.isa?.annual_contribution_limit_krw ?? 20000000);
    const totalVal = Math.max(0, Number(p.totalValueKrw || 0));

    cardsEl.innerHTML = ACCOUNT_ORDER.map((acc) => {
      const a = p.holdingsByAccount?.[acc] || {};
      const val = Number(a.valueKrw || 0);
      const cost = Number(a.investedKrw || 0);
      const pnl = val - cost;
      const retPct = cost > 0 ? (pnl / cost) * 100 : 0;
      const sharePct = totalVal > 0 ? (val / totalVal) * 100 : 0;
      const pnlCls = pnl >= 0 ? "positive" : "negative";

      let limitHtml = "";
      if (acc === "ISA") {
        const used = Number(p.limits?.isaUsedKrw || 0);
        const pct = Math.min(100, (used / isaCap) * 100);
        limitHtml = `
          <div class="account-stat-sub tabular-nums">올해 납입 ${fmtKrw(used)} / ${fmtKrw(isaCap)} (${pct.toFixed(0)}%)</div>
          <div class="limit-bar-track"><div class="limit-bar-fill" style="width:${pct}%"></div></div>
        `;
      } else if (acc === "PENSION") {
        const used = Number(p.limits?.pensionUsedKrw || 0);
        const pct = Math.min(100, (used / pensionCap) * 100);
        limitHtml = `
          <div class="account-stat-sub tabular-nums">세액공제 ${fmtKrw(used)} / ${fmtKrw(pensionCap)} (${pct.toFixed(0)}%)</div>
          <div class="limit-bar-track"><div class="limit-bar-fill" style="width:${pct}%"></div></div>
        `;
      } else if (acc === "IRP") {
        const riskyPct = (Number(p.irpRiskyRatio || 0) * 100).toFixed(1);
        limitHtml = `<div class="account-stat-sub tabular-nums">위험자산 비중 ${riskyPct}% / 한도 70%</div>`;
      } else {
        limitHtml = `<div class="account-stat-sub">해외 개별주 · 한도 초과분</div>`;
      }

      return `
        <div class="account-stat-card">
          <div class="account-stat-head">
            <span>${escapeHtml(ACCOUNT_LABELS[acc] || acc)}</span>
            <span class="status-dot-badge badge-muted tabular-nums">${sharePct.toFixed(1)}%</span>
          </div>
          <div class="account-stat-val tabular-nums">${fmtKrw(val)}</div>
          <div class="account-stat-sub tabular-nums">원금 ${fmtKrw(cost)} · <span class="${pnlCls}">${fmtSignedKrw(pnl)} (${fmtPct(retPct)})</span></div>
          ${limitHtml}
        </div>
      `;
    }).join("");
  }

  // Per-Holding Average Buy Price vs Current Price P&L Table
  const pnlPanel = document.getElementById("holdings-pnl-panel");
  if (!pnlPanel) return;

  const heldItems = Object.values(p.holdingsByTicker || {})
    .filter((item) => item && item.qty > 0)
    .sort((a, b) => Number(b.valueKrw || 0) - Number(a.valueKrw || 0));

  const totalPnlCls = p.totalPnlKrw >= 0 ? "positive" : "negative";
  const rowsHtml =
    heldItems.length > 0
      ? heldItems
          .map((item) => {
            const pnl = Number(item.pnlKrw ?? (item.valueKrw - item.costBasisKrw));
            const ret = Number(item.returnPct || 0);
            const curPx = Number(item.currentPriceKrw || (item.qty > 0 ? item.valueKrw / item.qty : 0));
            const avgPx = Number(item.avgPriceKrw || 0);
            const cls = pnl >= 0 ? "positive" : "negative";
            const accBadges = (item.accounts || [])
              .map((ac) => `<span class="status-dot-badge badge-muted" style="margin-left:3px;">${escapeHtml(ACCOUNT_LABELS[ac] || ac)}</span>`)
              .join("");
            return `
              <tr>
                <td>
                  <strong>${escapeHtml(item.name)}</strong>
                  <div style="font-size:0.72rem;color:var(--muted);">${escapeHtml(item.ticker)} · 비중 ${Number(item.weightPct || 0).toFixed(1)}%${accBadges}</div>
                </td>
                <td class="tabular-nums" style="text-align:right;">${Number(item.qty).toLocaleString()}주</td>
                <td class="tabular-nums" style="text-align:right;">${fmtKrw(avgPx)}</td>
                <td class="tabular-nums" style="text-align:right;"><strong>${fmtKrw(curPx)}</strong></td>
                <td class="tabular-nums" style="text-align:right;">
                  <div><strong>${fmtKrw(item.valueKrw)}</strong></div>
                  <div style="font-size:0.72rem;color:var(--muted);">원금 ${fmtKrw(item.costBasisKrw)}</div>
                </td>
                <td class="tabular-nums ${cls}" style="text-align:right;">
                  <div><strong>${fmtSignedKrw(pnl)}</strong></div>
                  <div style="font-size:0.74rem;font-weight:700;">${fmtPct(ret)}</div>
                </td>
              </tr>
            `;
          })
          .join("")
      : `<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:18px;">보유 중인 종목이 없습니다. 거래 이력을 추가하면 평단 대비 손익이 자동 계산됩니다.</td></tr>`;

  const footerHtml =
    heldItems.length > 0
      ? `<tfoot>
           <tr style="background:rgba(148,163,184,0.06);font-weight:700;">
             <td colspan="4">보유 합계 (${heldItems.length}종목)</td>
             <td class="tabular-nums" style="text-align:right;">
               <div>${fmtKrw(p.totalValueKrw)}</div>
               <div style="font-size:0.72rem;color:var(--muted);font-weight:500;">원금 ${fmtKrw(p.totalInvestedKrw)}</div>
             </td>
             <td class="tabular-nums ${totalPnlCls}" style="text-align:right;">
               <div>${fmtSignedKrw(p.totalPnlKrw)}</div>
               <div style="font-size:0.74rem;">${fmtPct(p.totalReturnPct)}</div>
             </td>
           </tr>
         </tfoot>`
      : "";

  pnlPanel.innerHTML = `
    <div class="panel-header">
      <div>
        <div class="panel-title">보유 종목별 평단 · 손익 현황</div>
        <div class="panel-sub">내 평균 매수단가(평단)와 현재가를 비교해 종목별 평가손익 금액과 손익률을 실시간으로 보여줍니다</div>
      </div>
      <span class="status-dot-badge ${p.totalPnlKrw >= 0 ? "badge-normal" : "badge-alert"} tabular-nums">총 손익 ${fmtSignedKrw(p.totalPnlKrw)} (${fmtPct(p.totalReturnPct)})</span>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>종목</th>
            <th style="text-align:right;">수량</th>
            <th style="text-align:right;">내 평단</th>
            <th style="text-align:right;">현재가</th>
            <th style="text-align:right;">평가금액 (원금)</th>
            <th style="text-align:right;">평가손익 (손익률)</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
        ${footerHtml}
      </table>
    </div>
  `;
}

function getAllTickerOptions() {
  const coreEtfs = state.coreMarket?.core_etfs || [];
  const parking = state.coreMarket?.parking_etf;
  const radarItems = [
    ...(state.radarSignals?.strong_opportunities || []),
    ...(state.radarSignals?.watchlist_candidates || []),
    ...(state.radarSignals?.earnings_watch || [])
  ];
  const allOptions = [...coreEtfs, ...(parking ? [parking] : []), ...radarItems];
  const uniqueOptions = [];
  const seenOpt = new Set();
  for (const item of allOptions) {
    if (!item?.ticker || seenOpt.has(item.ticker)) continue;
    seenOpt.add(item.ticker);
    uniqueOptions.push(item);
  }
  // Ensure any previously recorded custom/delisted ticker remains editable
  for (const tx of state.transactions || []) {
    const tkr = String(tx?.ticker || "").trim();
    if (!tkr || seenOpt.has(tkr)) continue;
    seenOpt.add(tkr);
    uniqueOptions.push({ ticker: tkr, name: tkr, short_name: tkr });
  }
  return uniqueOptions;
}

function renderLedgerTable(providedOptions = null) {
  const tbody = document.getElementById("tx-table-body");
  if (!tbody) return;
  const uniqueOptions = providedOptions || getAllTickerOptions();
  const nameLookup = Object.fromEntries(uniqueOptions.map((e) => [e.ticker, e.short_name || e.name]));

  const accFilter = state.ledgerAccountFilter || "ALL";
  const typeFilter = state.ledgerTypeFilter || "ALL";
  const query = (state.ledgerSearchQuery || "").trim().toLowerCase();

  const sorted = [...state.transactions].sort((a, b) =>
    String(b.date || "").localeCompare(String(a.date || ""))
  );
  const filtered = sorted.filter((tx) => {
    if (accFilter !== "ALL" && tx.account !== accFilter) return false;
    if (typeFilter !== "ALL" && String(tx.type || "BUY").toUpperCase() !== typeFilter) return false;
    if (query) {
      const hay = [tx.ticker, nameLookup[tx.ticker] || "", tx.note || ""].join(" ").toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const sumKrw = filtered.reduce((acc, tx) => {
    const qty = Number(tx.qty || 0);
    const px = Number(tx.price || 0);
    const t = String(tx.type || "BUY").toUpperCase();
    return acc + (t === "DIVIDEND" && !(qty > 0 && px > 0) ? Math.max(qty, px) : qty * px);
  }, 0);
  const summaryEl = document.getElementById("ledger-filter-summary");
  if (summaryEl) {
    summaryEl.textContent = `${filtered.length}건 / 전체 ${sorted.length}건 · 합계 ${fmtKrw(sumKrw)}`;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:20px;">${sorted.length === 0 ? "등록된 거래 이력이 없습니다. 우측 상단 '+ 빠른 매수 기록'으로 초기 잔고나 매수 내역을 추가하세요." : "선택한 필터/검색 조건에 맞는 거래 내역이 없습니다."}</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map(
      (tx) => `
    <tr>
      <td class="tabular-nums">${escapeHtml(tx.date)}</td>
      <td>${escapeHtml(ACCOUNT_LABELS[tx.account] || tx.account)}</td>
      <td><span class="status-dot-badge badge-muted">${escapeHtml(tx.type)}</span></td>
      <td><strong>${escapeHtml(nameLookup[tx.ticker] || tx.ticker)}</strong> <span style="color:var(--muted);">${escapeHtml(tx.ticker)}</span>${tx.note ? `<div style="font-size:0.71rem;color:var(--muted);">${escapeHtml(tx.note)}</div>` : ""}</td>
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
function findRadarItem(ticker) {
  const radarAll = [
    ...(state.radarSignals?.strong_opportunities || []),
    ...(state.radarSignals?.watchlist_candidates || []),
    ...(state.radarSignals?.earnings_watch || [])
  ];
  return radarAll.find((item) => item.ticker === ticker) || null;
}

function updateTxPriceGuidance(ticker) {
  const labelEl = document.getElementById("tx-price-label");
  const helperEl = document.getElementById("tx-price-helper");
  if (!labelEl || !helperEl) return;

  const radarItem = findRadarItem(ticker);
  const isUsd = radarItem && (radarItem.currency === "USD" || radarItem.asset_type === "US_STOCK");
  if (!isUsd) {
    labelEl.textContent = "체결 단가 (원)";
    helperEl.innerHTML = "";
    return;
  }

  const krwRate = Number(state.coreMarket?.macro?.["KRW=X"]?.value || 1350);
  const usdPrice = Number(radarItem.close || 0);
  const approxKrw = Math.round(usdPrice * krwRate);
  labelEl.textContent = "체결 단가 (원화 환산)";
  helperEl.innerHTML =
    `미국 개별주 참고: <strong>$${usdPrice.toFixed(2)}</strong> × ₩${krwRate.toLocaleString("ko-KR", { maximumFractionDigits: 1 })} ≈ <strong>${fmtKrw(approxKrw)}</strong> ` +
    `<button type="button" class="btn btn-outline btn-sm" id="tx-usd-convert-btn" style="margin-left:6px;padding:1px 7px;font-size:0.7rem;">달러 입력 → 원화 변환</button>`;

  document.getElementById("tx-usd-convert-btn")?.addEventListener("click", () => {
    const raw = prompt(
      `${radarItem.name} (${radarItem.ticker}) 1주당 체결 달러($) 단가를 입력하세요.\n적용 환율: ₩${krwRate.toLocaleString("ko-KR", { maximumFractionDigits: 1 })}`,
      usdPrice > 0 ? usdPrice.toFixed(2) : ""
    );
    if (raw === null) return;
    const usdVal = Number(String(raw).replaceAll(",", "").trim());
    if (!Number.isFinite(usdVal) || usdVal <= 0) {
      showToast("유효한 달러 단가를 입력해 주세요.", true);
      return;
    }
    const krwVal = Math.round(usdVal * krwRate);
    document.getElementById("tx-price").value = String(krwVal);
    showToast(`$${usdVal.toFixed(2)} → ${fmtKrw(krwVal)}로 환산 입력했습니다.`);
  });
}

function openTxModal(tx = null) {
  const modal = document.getElementById("tx-modal");
  state.editingTxId = tx?.id || null;
  document.getElementById("tx-modal-title").textContent = tx ? "거래 내역 수정" : "빠른 매수 / 거래 기록";
  document.getElementById("tx-date").value = tx?.date || getKstDateString();
  document.getElementById("tx-account").value = tx?.account || "ISA";
  document.getElementById("tx-type").value = tx?.type || "BUY";

  const tickerEl = document.getElementById("tx-ticker");
  const targetTicker = tx?.ticker || state.coreMarket?.core_etfs?.[0]?.ticker || "379800";
  if (targetTicker && !Array.from(tickerEl.options).some((opt) => opt.value === targetTicker)) {
    const opt = document.createElement("option");
    opt.value = targetTicker;
    opt.textContent = `${targetTicker} (${targetTicker})`;
    tickerEl.appendChild(opt);
  }
  tickerEl.value = targetTicker;

  const selectedEtf = state.coreMarket?.core_etfs?.find((e) => e.ticker === tickerEl.value);
  document.getElementById("tx-qty").value = tx ? String(tx.qty) : "1";
  document.getElementById("tx-price").value = tx
    ? String(tx.price)
    : String(selectedEtf?.domestic?.close || "");
  document.getElementById("tx-note").value = tx?.note || "";
  updateTxPriceGuidance(tickerEl.value);

  modal.classList.add("open");
}

function closeTxModal() {
  document.getElementById("tx-modal").classList.remove("open");
  state.editingTxId = null;
}

// ---------------------------------------------------------------------------
// Glossary Popup Modal
// ---------------------------------------------------------------------------
function renderGlossaryModal() {
  const catBar = document.getElementById("glossary-cat-bar");
  const listEl = document.getElementById("glossary-list");
  if (!catBar || !listEl) return;

  const catLabelMap = Object.fromEntries(GLOSSARY_CATEGORIES.map((c) => [c.id, c.label]));

  catBar.innerHTML = GLOSSARY_CATEGORIES.map(
    (c) =>
      `<button class="subtab-btn ${state.glossaryCategory === c.id ? "active" : ""}" data-glossary-cat="${c.id}">${escapeHtml(c.label)}</button>`
  ).join("");

  catBar.querySelectorAll("[data-glossary-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.glossaryCategory = btn.dataset.glossaryCat;
      renderGlossaryModal();
    });
  });

  const q = state.glossaryQuery.trim().toLowerCase();
  const filtered = GLOSSARY_ITEMS.filter((item) => {
    if (state.glossaryCategory !== "ALL" && item.category !== state.glossaryCategory) {
      return false;
    }
    if (!q) return true;
    const hay = [
      item.term,
      item.subtitle,
      item.meaning,
      item.howToUse,
      ...(item.keywords || [])
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="reason-list" style="text-align:center;padding:24px;">검색 조건에 맞는 용어가 없습니다.</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map(
      (item) => `
      <div class="glossary-card">
        <div class="glossary-card-head">
          <div>
            <div class="glossary-term">${escapeHtml(item.term)}</div>
            <div class="glossary-sub">${escapeHtml(item.subtitle)}</div>
          </div>
          <span class="status-dot-badge badge-muted">${escapeHtml(catLabelMap[item.category] || item.category)}</span>
        </div>
        <div class="glossary-meaning">${escapeHtml(item.meaning)}</div>
        <div class="glossary-usage"><strong>이 앱에서는:</strong> ${escapeHtml(item.howToUse)}</div>
      </div>
    `
    )
    .join("");
}

function openGlossaryModal() {
  const modal = document.getElementById("glossary-modal");
  if (!modal) return;
  renderGlossaryModal();
  modal.classList.add("open");
  requestAnimationFrame(() => {
    document.getElementById("glossary-search-input")?.focus();
  });
}

function closeGlossaryModal() {
  document.getElementById("glossary-modal")?.classList.remove("open");
}

// ---------------------------------------------------------------------------
// Virtual Portfolio / Lump-Sum & Monthly DCA Simulator (Non-Destructive)
// ---------------------------------------------------------------------------
const DEFAULT_ASSET_ASSUMPTIONS = {
  "379800": { cagr: 0.095, vol: 0.15, proxy: "^GSPC" },
  "379810": { cagr: 0.125, vol: 0.21, proxy: "^NDX" },
  "458730": { cagr: 0.085, vol: 0.14, proxy: "SCHD" },
  "411060": { cagr: 0.070, vol: 0.15, proxy: "GLD" },
  "0085N0": { cagr: 0.038, vol: 0.065, proxy: "IEF" }
};

function computeVirtualSimulation(lumpKrw, monthlyKrw, years, mode) {
  const weightsRaw = { "379800": 35, "379810": 25, "458730": 15, "411060": 15, "0085N0": 10 };
  let weights = { ...weightsRaw };

  if (mode === "USER_TARGET") {
    const tw = state.profile?.targetWeights || {};
    const sum = Object.values(tw).reduce((s, v) => s + Math.max(0, Number(v || 0)), 0);
    if (sum > 0) weights = tw;
  } else if (mode === "HRP_5") {
    const hrp5 = state.longtermTs?.hrp?.hrp_5asset?.by_kr_ticker;
    if (hrp5 && Object.values(hrp5).some((v) => Number(v) > 0)) {
      weights = hrp5;
    }
  } else if (mode === "EQUITY_FOCUS") {
    weights = { "379800": 50, "379810": 35, "458730": 15, "411060": 0, "0085N0": 0 };
  }

  const totalW = Object.entries(weights).reduce((s, [k, v]) => s + (DEFAULT_ASSET_ASSUMPTIONS[k] ? Math.max(0, Number(v || 0)) : 0), 0) || 1;
  let portCagr = 0;
  let portVol = 0;

  for (const [ticker, meta] of Object.entries(DEFAULT_ASSET_ASSUMPTIONS)) {
    const w = Math.max(0, Number(weights[ticker] || 0)) / totalW;
    if (w <= 0) continue;
    const tsAsset = state.longtermTs?.assets?.[meta.proxy];
    const histCagr = Number(tsAsset?.log_trend?.annual_trend_cagr_pct);
    const cagr = Number.isFinite(histCagr) && histCagr > -5 && histCagr < 20
      ? Math.min(0.14, Math.max(0.02, histCagr / 100))
      : meta.cagr;
    portCagr += w * cagr;
    portVol += w * meta.vol;
  }
  // Gentle diversification discount on blended volatility
  portVol = Math.max(0.05, portVol * 0.85);

  const labels = ["현재"];
  const principals = [Math.round(lumpKrw)];
  const base = [Math.round(lumpKrw)];
  const conservative = [Math.round(lumpKrw)];
  const optimistic = [Math.round(lumpKrw)];

  const monthlyRate = Math.pow(1 + portCagr, 1 / 12) - 1;
  let bal = lumpKrw;
  let prin = lumpKrw;

  for (let y = 1; y <= years; y++) {
    for (let m = 0; m < 12; m++) {
      bal = bal * (1 + monthlyRate) + monthlyKrw;
      prin += monthlyKrw;
    }
    const z25 = 0.6745;
    const tEff =
      prin > 0 ? (lumpKrw * y + monthlyKrw * 12 * y * (y / 2)) / prin : y;
    const spread = z25 * portVol * Math.sqrt(Math.max(0.25, tEff));
    labels.push(`${y}년`);
    principals.push(Math.round(prin));
    base.push(Math.round(bal));
    conservative.push(Math.round(bal * Math.exp(-spread)));
    optimistic.push(Math.round(bal * Math.exp(spread)));
  }

  // Tax savings rough estimate
  const guardrailPct = Math.min(100, Math.max(0, Number(state.profile?.liquidityGuardrailPct ?? 40)));
  const creditRate = state.profile?.incomeBracket === "LOW" ? 0.165 : 0.132;
  const pensionAnnualContrib = Math.min(6000000, Math.round(monthlyKrw * 12 * (guardrailPct / 100)));
  const estAnnualTaxCredit = Math.round(pensionAnnualContrib * creditRate);
  const estTotalTaxCredit = estAnnualTaxCredit * years;
  const finalGain = Math.max(0, base[years] - principals[years]);
  const isaTaxFree = state.profile?.isaType === "SEOMIN" ? 4000000 : 2000000;
  const estIsaSaving = Math.round(Math.min(finalGain, isaTaxFree) * 0.154);

  return {
    labels,
    principals,
    base,
    conservative,
    optimistic,
    portCagrPct: portCagr * 100,
    portVolPct: portVol * 100,
    finalPrincipal: principals[years],
    finalBase: base[years],
    finalGain,
    estAnnualTaxCredit,
    estTotalTaxCredit,
    estIsaSaving,
    years,
    creditRatePct: creditRate * 100
  };
}

function renderSimulator() {
  const kpiEl = document.getElementById("sim-kpi-grid");
  const taxEl = document.getElementById("sim-tax-summary");
  const canvas = document.getElementById("simulator-chart-canvas");
  if (!kpiEl || !taxEl || !canvas) return;

  const monthlyVal = state.simMonthlyKrw === null
    ? Number(state.profile?.monthlyBudgetKrw || 500000)
    : Number(state.simMonthlyKrw || 0);

  const res = computeVirtualSimulation(
    Math.max(0, Number(state.simLumpKrw || 0)),
    Math.max(0, monthlyVal),
    Math.min(20, Math.max(1, Number(state.simYears || 10))),
    state.simMode || "USER_TARGET"
  );

  const totalMultiple = res.finalPrincipal > 0 ? (res.finalBase / res.finalPrincipal).toFixed(2) : "0.00";
  kpiEl.innerHTML = `
    <div class="summary-card">
      <div class="summary-label">${res.years}년 누적 원금</div>
      <div class="summary-value tabular-nums">${fmtKrw(res.finalPrincipal)}</div>
      <div class="summary-sub">목돈 + 월 적립 합산</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">예상 자산 (기본 중앙값)</div>
      <div class="summary-value tabular-nums" style="color:var(--accent);">${fmtKrw(res.finalBase)}</div>
      <div class="summary-sub tabular-nums">원금 대비 ${totalMultiple}배</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">예상 누적 수익</div>
      <div class="summary-value tabular-nums positive">${fmtSignedKrw(res.finalGain)}</div>
      <div class="summary-sub tabular-nums">가정 연복리 ${res.portCagrPct.toFixed(1)}% · 변동성 ${res.portVolPct.toFixed(1)}%</div>
    </div>
    <div class="summary-card">
      <div class="summary-label">절세 예상 혜택 (연금+ISA)</div>
      <div class="summary-value tabular-nums positive">${fmtKrw(res.estTotalTaxCredit + res.estIsaSaving)}</div>
      <div class="summary-sub tabular-nums">연금 환급 ${fmtKrw(res.estTotalTaxCredit)} + ISA 비과세</div>
    </div>
  `;

  simulatorChart = renderSimulatorChart(canvas, simulatorChart, res);

  taxEl.innerHTML = `
    <div>• <strong>가정:</strong> 연금저축 세액공제율 <strong>${res.creditRatePct.toFixed(1)}%</strong> (유동성 가드레일 ${state.profile?.liquidityGuardrailPct ?? 40}% 기준 연 약 ${fmtKrw(res.estAnnualTaxCredit)} 환급) + ISA 비과세 절세 추정 ${fmtKrw(res.estIsaSaving)}</div>
    <div>• 본 시뮬레이션은 장기 과거 로그추세 수익률을 바탕으로 한 <strong>가상 연습 모드</strong>이며 실제 계좌 데이터에 반영되지 않습니다.</div>
  `;
}

function openSimulatorModal() {
  const modal = document.getElementById("simulator-modal");
  if (!modal) return;
  if (state.simMonthlyKrw === null) {
    state.simMonthlyKrw = Number(state.profile?.monthlyBudgetKrw || 500000);
  }
  const lumpInp = document.getElementById("sim-lump-input");
  const monthlyInp = document.getElementById("sim-monthly-input");
  const yearsInp = document.getElementById("sim-years-input");
  const yearsVal = document.getElementById("sim-years-val");
  const modeSel = document.getElementById("sim-mode-select");
  if (lumpInp) lumpInp.value = String(state.simLumpKrw);
  if (monthlyInp) monthlyInp.value = String(state.simMonthlyKrw);
  if (yearsInp) yearsInp.value = String(state.simYears);
  if (yearsVal) yearsVal.textContent = `${state.simYears}년`;
  if (modeSel) modeSel.value = state.simMode;

  modal.classList.add("open");
  requestAnimationFrame(() => renderSimulator());
}

function closeSimulatorModal() {
  document.getElementById("simulator-modal")?.classList.remove("open");
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------
function bindEvents() {
  // Navigation
  document.querySelectorAll("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  });
  document.getElementById("home-health-pill")?.addEventListener("click", () => {
    setActiveTab("settings");
    requestAnimationFrame(() => {
      document.getElementById("pipeline-health-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  });

  // Glossary popup controls
  document.getElementById("mobile-glossary-btn")?.addEventListener("click", openGlossaryModal);
  document.getElementById("sidebar-glossary-btn")?.addEventListener("click", openGlossaryModal);
  document.getElementById("home-glossary-btn")?.addEventListener("click", openGlossaryModal);
  document.getElementById("close-glossary-modal-btn")?.addEventListener("click", closeGlossaryModal);
  document.getElementById("glossary-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "glossary-modal") closeGlossaryModal();
  });
  document.getElementById("glossary-search-input")?.addEventListener("input", (e) => {
    state.glossaryQuery = e.target.value;
    renderGlossaryModal();
  });

  // Virtual Simulator popup controls
  document.getElementById("sidebar-simulator-btn")?.addEventListener("click", openSimulatorModal);
  document.getElementById("calc-simulator-btn")?.addEventListener("click", openSimulatorModal);
  document.getElementById("close-simulator-modal-btn")?.addEventListener("click", closeSimulatorModal);
  document.getElementById("simulator-modal")?.addEventListener("click", (e) => {
    if (e.target.id === "simulator-modal") closeSimulatorModal();
  });
  document.getElementById("sim-lump-input")?.addEventListener("input", (e) => {
    state.simLumpKrw = Math.max(0, Number(e.target.value || 0));
    renderSimulator();
  });
  document.querySelectorAll("[data-sim-lump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = Number(btn.dataset.simLump || 0);
      state.simLumpKrw = v;
      const inp = document.getElementById("sim-lump-input");
      if (inp) inp.value = String(v);
      renderSimulator();
    });
  });
  document.getElementById("sim-monthly-input")?.addEventListener("input", (e) => {
    state.simMonthlyKrw = Math.max(0, Number(e.target.value || 0));
    renderSimulator();
  });
  document.getElementById("sim-years-input")?.addEventListener("input", (e) => {
    state.simYears = Math.min(20, Math.max(1, Number(e.target.value || 10)));
    const lbl = document.getElementById("sim-years-val");
    if (lbl) lbl.textContent = `${state.simYears}년`;
    renderSimulator();
  });
  document.getElementById("sim-mode-select")?.addEventListener("change", (e) => {
    state.simMode = e.target.value;
    renderSimulator();
  });

  // Ledger filter controls
  document.getElementById("ledger-filter-account")?.addEventListener("change", (e) => {
    state.ledgerAccountFilter = e.target.value;
    renderLedgerTable();
  });
  document.getElementById("ledger-filter-type")?.addEventListener("change", (e) => {
    state.ledgerTypeFilter = e.target.value;
    renderLedgerTable();
  });
  document.getElementById("ledger-search-input")?.addEventListener("input", (e) => {
    state.ledgerSearchQuery = e.target.value;
    renderLedgerTable();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeGlossaryModal();
      closeSimulatorModal();
      closeTxModal();
    }
  });

  // Auth buttons
  const handleAuthClick = async () => {
    try {
      if (state.user) {
        const who = state.user.email || state.user.displayName || "Google 계정";
        if (!confirm(`${who}에서 로그아웃하고 로컬 모드로 전환할까요?`)) return;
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
    const sym = e.target.value;
    updateTxPriceGuidance(sym);
    if (state.editingTxId) return;
    const etf = state.coreMarket?.core_etfs?.find((item) => item.ticker === sym);
    const park = state.coreMarket?.parking_etf;
    const radarItem = findRadarItem(sym);
    const krwRate = Number(state.coreMarket?.macro?.["KRW=X"]?.value || 1350);
    const radarPrice = radarItem
      ? radarItem.currency === "USD" || radarItem.asset_type === "US_STOCK"
        ? Math.round(Number(radarItem.close || 0) * krwRate)
        : Math.round(Number(radarItem.close || 0))
      : "";
    const price = etf?.domestic?.close || (park?.ticker === sym ? park.close : "") || radarPrice;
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

  // Guardrail & Radar budget live labels
  document.getElementById("set-guardrail")?.addEventListener("input", (e) => {
    document.getElementById("set-guardrail-val").textContent = `${e.target.value}%`;
  });
  document.getElementById("set-radar-budget")?.addEventListener("input", (e) => {
    document.getElementById("set-radar-budget-val").textContent = `${e.target.value}%`;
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
      radarBudgetPct: Number(document.getElementById("set-radar-budget").value || 25),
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
      const hasProfile = Boolean(parsed && parsed.profile && typeof parsed.profile === "object");
      const hasTx = Boolean(parsed && Array.isArray(parsed.transactions));
      if (!hasProfile && !hasTx) {
        showToast("복원할 profile 또는 transactions 항목이 없습니다.", true);
        return;
      }
      const txCount = hasTx ? parsed.transactions.length : 0;
      const curCount = state.transactions.length;
      const ok = confirm(
        `백업 파일(${txCount}건)로 복원할까요?\n` +
        (hasTx
          ? `중복 방지를 위해 기존 거래 이력(${curCount}건)을 삭제하고 백업 내역(${txCount}건)으로 교체합니다.`
          : "설정(profile) 정보만 업데이트합니다.")
      );
      if (!ok) return;

      if (hasProfile) {
        await state.dataStore.saveProfile(mergeProfile(parsed.profile));
      }
      if (hasTx) {
        await state.dataStore.replaceAllTransactions(parsed.transactions);
      }
      await loadUserWorkspace(state.user);
      showToast(`백업 JSON을 안전하게 복원했습니다. (거래 ${txCount}건)`);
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
