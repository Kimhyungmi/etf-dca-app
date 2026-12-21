function rollingSma(values, windowSize) {
  return values.map((_, idx) => {
    if (idx + 1 < windowSize) return null;
    let sum = 0;
    for (let j = idx - windowSize + 1; j <= idx; j++) {
      sum += values[j];
    }
    return sum / windowSize;
  });
}

export function buildDailyPortfolioTimeline(transactions, coreMarket, radarSignals = null) {
  const coreEtfs = coreMarket?.core_etfs || [];
  const priceLookup = {};
  const fallbackLatest = {};
  const dateSet = new Set();

  const latestKrwRate = Number(coreMarket?.macro?.["KRW=X"]?.value || 1350);
  const fxHist = coreMarket?.macro?.["KRW=X"]?.history_1y || [];
  const fxMap = new Map();
  for (const pt of fxHist) {
    if (pt?.date && Number(pt.close) > 0) fxMap.set(pt.date, Number(pt.close));
  }
  const fxDates = Array.from(fxMap.keys()).sort();
  const getNearestFx = (dateStr) => {
    if (fxMap.has(dateStr)) return fxMap.get(dateStr);
    let chosen = latestKrwRate;
    for (const fd of fxDates) {
      if (fd <= dateStr) chosen = fxMap.get(fd);
      else break;
    }
    return chosen > 0 ? chosen : latestKrwRate;
  };

  for (const etf of coreEtfs) {
    const hist = etf.domestic?.history_1y || [];
    const map = new Map();
    for (const pt of hist) {
      if (pt?.date && Number(pt.close) > 0) {
        map.set(pt.date, Number(pt.close));
        dateSet.add(pt.date);
      }
    }
    if (etf.domestic?.as_of_date && Number(etf.domestic?.close) > 0) {
      map.set(etf.domestic.as_of_date, Number(etf.domestic.close));
      dateSet.add(etf.domestic.as_of_date);
    }
    priceLookup[etf.ticker] = map;
    fallbackLatest[etf.ticker] = Number(etf.domestic?.close || 0);
  }

  if (coreMarket?.parking_etf?.ticker && Number(coreMarket.parking_etf.close) > 0) {
    const pk = coreMarket.parking_etf;
    const map = new Map();
    if (pk.as_of_date) map.set(pk.as_of_date, Number(pk.close));
    priceLookup[pk.ticker] = map;
    fallbackLatest[pk.ticker] = Number(pk.close);
  }

  // Register ALL Radar buckets (strong, watchlist, earnings_watch) in KRW
  const radarBuckets = [
    ...(radarSignals?.strong_opportunities || []),
    ...(radarSignals?.watchlist_candidates || []),
    ...(radarSignals?.earnings_watch || [])
  ];
  for (const item of radarBuckets) {
    if (!item?.ticker || priceLookup[item.ticker]) continue;
    const isUsd = item.currency === "USD" || item.asset_type === "US_STOCK";
    const map = new Map();
    for (const pt of item.chart_1y || []) {
      const rawClose = Number(pt?.close || 0);
      if (pt?.date && rawClose > 0) {
        const krwPx = isUsd ? Math.round(rawClose * getNearestFx(pt.date)) : Math.round(rawClose);
        map.set(pt.date, krwPx);
      }
    }
    const latestRaw = Number(item.close || 0);
    if (latestRaw > 0) {
      const latestKrw = isUsd
        ? Math.round(latestRaw * (item.as_of_date ? getNearestFx(item.as_of_date) : latestKrwRate))
        : Math.round(latestRaw);
      if (item.as_of_date) map.set(item.as_of_date, latestKrw);
      fallbackLatest[item.ticker] = latestKrw;
    } else {
      fallbackLatest[item.ticker] = 0;
    }
    priceLookup[item.ticker] = map;
  }

  const baseDates = Array.from(dateSet).sort();
  if (baseDates.length === 0) {
    return { dates: [], valuations: [], principals: [] };
  }
  const earliestBaseDate = baseDates[0];

  // Include transaction dates occurring on or after the earliest core bar (e.g., today after latest close)
  for (const tx of transactions || []) {
    const d = String(tx?.date || "");
    if (d && d >= earliestBaseDate) dateSet.add(d);
  }

  const dates = Array.from(dateSet).sort();

  const sortedTx = [...(transactions || [])].sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || ""))
  );

  // Forward-fill (and backfill before first available point) prices for smooth daily valuation
  const filledPrices = {};
  for (const [ticker, map] of Object.entries(priceLookup)) {
    let lastValid = Number(fallbackLatest[ticker] || 0);
    for (const d of dates) {
      if (map.has(d)) {
        lastValid = map.get(d);
        break;
      }
    }
    const arr = [];
    for (const d of dates) {
      if (map.has(d)) lastValid = map.get(d);
      arr.push(lastValid);
    }
    filledPrices[ticker] = arr;
  }

  const lots = {};
  let txIdx = 0;
  const valuations = [];
  const principals = [];

  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    while (txIdx < sortedTx.length && String(sortedTx[txIdx].date || "") <= d) {
      const tx = sortedTx[txIdx++];
      const type = String(tx.type || "BUY").toUpperCase();
      if (type === "DIVIDEND") continue;
      const key = `${tx.account || "ISA"}::${tx.ticker}`;
      const qty = Number(tx.qty || 0);
      const price = Number(tx.price || 0);
      if (!lots[key]) lots[key] = { ticker: tx.ticker, qty: 0, cost: 0, lastTxPrice: price };
      if (price > 0) lots[key].lastTxPrice = price;
      if (type === "INIT" || type === "BUY") {
        lots[key].qty += qty;
        lots[key].cost += qty * price;
      } else if (type === "SELL" && lots[key].qty > 0) {
        const sellQty = Math.min(qty, lots[key].qty);
        const avg = lots[key].cost / lots[key].qty;
        lots[key].qty -= sellQty;
        lots[key].cost = Math.max(0, lots[key].cost - avg * sellQty);
      }
    }

    let dayVal = 0;
    let dayCost = 0;
    for (const lot of Object.values(lots)) {
      if (lot.qty <= 0) continue;
      const pxArr = filledPrices[lot.ticker];
      const px = pxArr && pxArr[i] > 0 ? pxArr[i] : lot.lastTxPrice || 0;
      dayVal += lot.qty * px;
      dayCost += lot.cost;
    }
    valuations.push(Math.round(dayVal));
    principals.push(Math.round(dayCost));
  }

  return { dates, valuations, principals };
}

export class ChartManager {
  constructor(canvas) {
    this.canvas = canvas;
    this.chart = null;
  }

  destroy() {
    if (this.chart) {
      this.chart.destroy();
      this.chart = null;
    }
  }

  _baseOptions(yFormatter) {
    return {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: {
          labels: { color: "#e2e8f0", boxWidth: 12, font: { size: 11 } }
        },
        tooltip: {
          backgroundColor: "#0f172a",
          borderColor: "#334155",
          borderWidth: 1,
          titleColor: "#f8fafc",
          bodyColor: "#cbd5e1",
          callbacks: {
            label: (item) =>
              `${item.dataset.label}: ${yFormatter(item.parsed.y)}`
          }
        }
      },
      scales: {
        x: {
          ticks: { color: "#94a3b8", maxTicksLimit: 8, font: { size: 11 } },
          grid: { color: "rgba(148, 163, 184, 0.12)" }
        },
        y: {
          ticks: {
            color: "#94a3b8",
            font: { size: 11 },
            callback: (v) => yFormatter(v)
          },
          grid: { color: "rgba(148, 163, 184, 0.12)" }
        }
      }
    };
  }

  renderPortfolio(transactions, coreMarket, radarSignals = null) {
    const { dates, valuations, principals } = buildDailyPortfolioTimeline(
      transactions,
      coreMarket,
      radarSignals
    );
    const hasHoldings = valuations.some((v) => v > 0);
    const fmtKrw = (v) => `₩${Math.round(Number(v || 0)).toLocaleString("ko-KR")}`;

    this.destroy();

    if (!hasHoldings) {
      // Show friendly baseline reference using S&P 500 domestic ETF when ledger is empty
      const sp500 = coreMarket?.core_etfs?.[0];
      const hist = sp500?.domestic?.history_1y || [];
      this.chart = new window.Chart(this.canvas.getContext("2d"), {
        type: "line",
        data: {
          labels: hist.map((p) => p.date.slice(5)),
          datasets: [
            {
              label: `${sp500?.name || "KODEX 미국S&P500"} (참고 시세 · 거래내역 추가 시 내 총자산 표시)`,
              data: hist.map((p) => p.close),
              borderColor: "#38bdf8",
              backgroundColor: "rgba(56, 189, 248, 0.14)",
              fill: true,
              pointRadius: 0,
              borderWidth: 2,
              tension: 0.25
            }
          ]
        },
        options: this._baseOptions(fmtKrw)
      });
      return { emptyPortfolio: true };
    }

    const firstActiveIdx = valuations.findIndex((v, i) => v > 0 || principals[i] > 0);
    const startIdx = firstActiveIdx >= 0 ? firstActiveIdx : 0;
    const activeDates = dates.slice(startIdx);
    const activeValuations = valuations.slice(startIdx);
    const activePrincipals = principals.slice(startIdx);

    const opts = this._baseOptions(fmtKrw);
    opts.scales.y.beginAtZero = false;
    opts.scales.y.grace = "10%";
    const ptRadius = activeDates.length <= 3 ? 4 : 0;

    this.chart = new window.Chart(this.canvas.getContext("2d"), {
      type: "line",
      data: {
        labels: activeDates.map((d) => d.slice(5)),
        datasets: [
          {
            label: "내 총 평가자산",
            data: activeValuations,
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.16)",
            fill: true,
            pointRadius: ptRadius,
            borderWidth: 2.2,
            tension: 0.25
          },
          {
            label: "누적 투입 원금",
            data: activePrincipals,
            borderColor: "#fbbf24",
            borderDash: [5, 5],
            fill: false,
            pointRadius: ptRadius,
            borderWidth: 1.8,
            tension: 0
          }
        ]
      },
      options: opts
    });
    return {
      emptyPortfolio: false,
      startDate: activeDates[0],
      endDate: activeDates[activeDates.length - 1]
    };
  }

  renderSeries({ label, history, unit = "", showHigh52w = true, decimals = 2 }) {
    const hist = history || [];
    const labels = hist.map((p) => p.date.slice(5));
    const values = hist.map((p) => Number(p.close));
    const sma60 = rollingSma(values, 60);
    const sma200 = values.length >= 200 ? rollingSma(values, 200) : null;
    const high52w = values.length > 0 ? Math.max(...values) : null;

    const fmt = (v) => {
      if (v === null || v === undefined || Number.isNaN(Number(v))) return "-";
      const n = Number(v);
      if (unit === "KRW") return `₩${Math.round(n).toLocaleString("ko-KR")}`;
      if (unit === "%") return `${n.toFixed(decimals)}%`;
      if (unit === "%p") return `${n >= 0 ? "+" : ""}${n.toFixed(decimals)}%p`;
      return n.toLocaleString("ko-KR", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals
      });
    };

    const datasets = [
      {
        label,
        data: values,
        borderColor: "#38bdf8",
        backgroundColor: "rgba(56, 189, 248, 0.14)",
        fill: true,
        pointRadius: 0,
        borderWidth: 2.2,
        tension: 0.25
      },
      {
        label: "60일 이평선",
        data: sma60,
        borderColor: "#34d399",
        fill: false,
        pointRadius: 0,
        borderWidth: 1.6,
        tension: 0.2
      }
    ];

    if (sma200) {
      datasets.push({
        label: "200일 이평선",
        data: sma200,
        borderColor: "#fbbf24",
        borderDash: [5, 5],
        fill: false,
        pointRadius: 0,
        borderWidth: 1.6,
        tension: 0.2
      });
    }

    if (showHigh52w && high52w !== null) {
      datasets.push({
        label: "52주 고점",
        data: values.map(() => high52w),
        borderColor: "rgba(148, 163, 184, 0.6)",
        borderDash: [2, 4],
        fill: false,
        pointRadius: 0,
        borderWidth: 1.2
      });
    }

    this.destroy();
    this.chart = new window.Chart(this.canvas.getContext("2d"), {
      type: "line",
      data: { labels, datasets },
      options: this._baseOptions(fmt)
    });
  }
}

// ---------------------------------------------------------------------------
// Managed Chart Registry for Phase 2 Radar & Phase 3 Long-Term Timeseries
// ---------------------------------------------------------------------------
const managedCharts = new Map();

function resetCanvasChart(canvas) {
  if (!canvas) return null;
  const key = canvas.id || canvas;
  const prev = managedCharts.get(key);
  if (prev) {
    prev.destroy();
    managedCharts.delete(key);
  }
  return canvas.getContext("2d");
}

function darkChartBase(yFormatter, extraScales = {}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: {
        labels: { color: "#e2e8f0", boxWidth: 11, font: { size: 11 } }
      },
      tooltip: {
        backgroundColor: "#0f172a",
        borderColor: "#334155",
        borderWidth: 1,
        titleColor: "#f8fafc",
        bodyColor: "#cbd5e1",
        callbacks: {
          label: (item) => `${item.dataset.label}: ${yFormatter(item.parsed.y)}`
        }
      }
    },
    scales: {
      x: {
        ticks: { color: "#94a3b8", maxTicksLimit: 9, font: { size: 10.5 } },
        grid: { color: "rgba(148, 163, 184, 0.12)" },
        ...(extraScales.x || {})
      },
      y: {
        ticks: {
          color: "#94a3b8",
          font: { size: 10.5 },
          callback: (v) => yFormatter(v)
        },
        grid: { color: "rgba(148, 163, 184, 0.12)" },
        ...(extraScales.y || {})
      }
    }
  };
}

export function renderRadarDetailChart(canvas, item) {
  const ctx = resetCanvasChart(canvas);
  if (!ctx || !item?.chart_1y?.length) return;
  const pts = item.chart_1y;
  const isUsd = item.currency === "USD";
  const fmt = (v) => {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "-";
    return isUsd
      ? `$${Number(v).toFixed(2)}`
      : `₩${Math.round(Number(v)).toLocaleString("ko-KR")}`;
  };
  const high52 = Number(item.high_52w || Math.max(...pts.map((p) => Number(p.close || 0))));

  const chart = new window.Chart(ctx, {
    type: "line",
    data: {
      labels: pts.map((p) => p.date.slice(2)),
      datasets: [
        {
          label: `${item.ticker} 종가`,
          data: pts.map((p) => p.close),
          borderColor: "#38bdf8",
          backgroundColor: "rgba(56, 189, 248, 0.14)",
          fill: true,
          pointRadius: 0,
          borderWidth: 2.2,
          tension: 0.2
        },
        {
          label: "60일선",
          data: pts.map((p) => p.sma60),
          borderColor: "#34d399",
          fill: false,
          pointRadius: 0,
          borderWidth: 1.5,
          tension: 0.2
        },
        {
          label: "200일선",
          data: pts.map((p) => p.sma200),
          borderColor: "#fbbf24",
          borderDash: [5, 5],
          fill: false,
          pointRadius: 0,
          borderWidth: 1.6,
          tension: 0.2
        },
        {
          label: "볼린저 하단",
          data: pts.map((p) => p.bb_lower),
          borderColor: "#f87171",
          borderDash: [3, 3],
          fill: false,
          pointRadius: 0,
          borderWidth: 1.4,
          tension: 0.15
        },
        {
          label: "52주 고점",
          data: pts.map(() => high52),
          borderColor: "rgba(148, 163, 184, 0.6)",
          borderDash: [2, 4],
          fill: false,
          pointRadius: 0,
          borderWidth: 1.2
        }
      ]
    },
    options: darkChartBase(fmt)
  });
  managedCharts.set(canvas.id || canvas, chart);
}

export function renderLogTrendChart(canvas, assetData) {
  const ctx = resetCanvasChart(canvas);
  const pts = assetData?.log_trend?.series || [];
  if (!ctx || pts.length === 0) return;
  const unit = assetData.unit || "";
  const fmt = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return "-";
    if (unit === "KRW") return `₩${Math.round(n).toLocaleString("ko-KR")}`;
    if (unit === "USD") return `$${n.toLocaleString("ko-KR", { maximumFractionDigits: 1 })}`;
    return n.toLocaleString("ko-KR", { maximumFractionDigits: 0 });
  };

  const chart = new window.Chart(ctx, {
    type: "line",
    data: {
      labels: pts.map((p) => p.date),
      datasets: [
        {
          label: `${assetData.short_name} (로그 스케일)`,
          data: pts.map((p) => p.close),
          borderColor: "#38bdf8",
          borderWidth: 2,
          pointRadius: 0,
          fill: false,
          tension: 0.15
        },
        {
          label: "로그 추세선",
          data: pts.map((p) => p.trend),
          borderColor: "#f8fafc",
          borderWidth: 1.5,
          pointRadius: 0,
          fill: false
        },
        {
          label: "+1σ",
          data: pts.map((p) => p.plus_1s),
          borderColor: "rgba(56, 189, 248, 0.55)",
          borderDash: [4, 4],
          borderWidth: 1.2,
          pointRadius: 0,
          fill: false
        },
        {
          label: "-1σ",
          data: pts.map((p) => p.minus_1s),
          borderColor: "rgba(56, 189, 248, 0.55)",
          borderDash: [4, 4],
          borderWidth: 1.2,
          pointRadius: 0,
          fill: false
        },
        {
          label: "+2σ 과열",
          data: pts.map((p) => p.plus_2s),
          borderColor: "#f87171",
          borderDash: [2, 4],
          borderWidth: 1.3,
          pointRadius: 0,
          fill: false
        },
        {
          label: "-2σ 심층저평가",
          data: pts.map((p) => p.minus_2s),
          borderColor: "#4ade80",
          borderDash: [2, 4],
          borderWidth: 1.3,
          pointRadius: 0,
          fill: false
        }
      ]
    },
    options: darkChartBase(fmt, { y: { type: "logarithmic" } })
  });
  managedCharts.set(canvas.id || canvas, chart);
}

export function renderHmmHistoryChart(canvas, hmmData) {
  const ctx = resetCanvasChart(canvas);
  const hist = hmmData?.history_5y || [];
  if (!ctx || hist.length === 0) return;

  const chart = new window.Chart(ctx, {
    type: "bar",
    data: {
      labels: hist.map((h) => h.date),
      datasets: [
        {
          label: "안정 상승",
          data: hist.map((h) => h.stable_bull_pct),
          backgroundColor: "rgba(74, 222, 128, 0.8)",
          stack: "hmm"
        },
        {
          label: "국면 전환",
          data: hist.map((h) => h.transition_pct),
          backgroundColor: "rgba(251, 191, 36, 0.85)",
          stack: "hmm"
        },
        {
          label: "고변동 위기",
          data: hist.map((h) => h.high_vol_crisis_pct),
          backgroundColor: "rgba(248, 113, 113, 0.9)",
          stack: "hmm"
        }
      ]
    },
    options: darkChartBase((v) => `${Number(v).toFixed(0)}%`, {
      x: { stacked: true, ticks: { color: "#94a3b8", maxTicksLimit: 10, font: { size: 10 } } },
      y: { stacked: true, min: 0, max: 100 }
    })
  });
  managedCharts.set(canvas.id || canvas, chart);
}

export function renderHrpComparisonChart(canvas, hrpData, profile, coreMarket) {
  const ctx = resetCanvasChart(canvas);
  if (!ctx || !hrpData || !coreMarket) return;

  const etfs = coreMarket.core_etfs || [];
  const labels = etfs.map((e) => e.short_name || e.ticker);
  const userRawSum = etfs.reduce((s, e) => s + Number(profile?.targetWeights?.[e.ticker] ?? 0), 0) || 1;
  const userPct = etfs.map((e) =>
    Number(((Number(profile?.targetWeights?.[e.ticker] ?? 0) / userRawSum) * 100).toFixed(1))
  );
  const hrp5Pct = etfs.map((e) => Number(hrpData.hrp_5asset?.by_kr_ticker_pct?.[e.ticker] ?? 0));
  const hrp3Pct = etfs.map((e) => Number(hrpData.hrp_3asset_equity?.by_kr_ticker_pct?.[e.ticker] ?? 0));

  const chart = new window.Chart(ctx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          label: "내 목표 비중",
          data: userPct,
          backgroundColor: "rgba(56, 189, 248, 0.85)",
          borderRadius: 5
        },
        {
          label: "5자산 HRP",
          data: hrp5Pct,
          backgroundColor: "rgba(52, 211, 153, 0.85)",
          borderRadius: 5
        },
        {
          label: "주식 3종 HRP",
          data: hrp3Pct,
          backgroundColor: "rgba(251, 191, 36, 0.8)",
          borderRadius: 5
        }
      ]
    },
    options: darkChartBase((v) => `${Number(v).toFixed(1)}%`)
  });
  managedCharts.set(canvas.id || canvas, chart);
}

export function renderBootstrapFanChart(canvas, bootstrapData, titleLabel) {
  const ctx = resetCanvasChart(canvas);
  const fan = bootstrapData?.fan_chart || [];
  if (!ctx || fan.length === 0) return;

  const chart = new window.Chart(ctx, {
    type: "line",
    data: {
      labels: fan.map((f) => `${f.year}년`),
      datasets: [
        {
          label: "P90 (낙관)",
          data: fan.map((f) => f.p90),
          borderColor: "#34d399",
          backgroundColor: "rgba(52, 211, 153, 0.14)",
          fill: "+2",
          pointRadius: 2,
          borderWidth: 1.8,
          tension: 0.2
        },
        {
          label: `${titleLabel} P50 (중립)`,
          data: fan.map((f) => f.p50),
          borderColor: "#38bdf8",
          fill: false,
          pointRadius: 2.5,
          borderWidth: 2.4,
          tension: 0.2
        },
        {
          label: "P10 (보수)",
          data: fan.map((f) => f.p10),
          borderColor: "#f87171",
          fill: false,
          pointRadius: 2,
          borderWidth: 1.8,
          borderDash: [4, 4],
          tension: 0.2
        }
      ]
    },
    options: darkChartBase((v) => `${Number(v).toFixed(0)}`)
  });
  managedCharts.set(canvas.id || canvas, chart);
}

export function renderAccountDonutChart(canvas, existingChart, portfolioState) {
  if (existingChart && typeof existingChart.destroy === "function") {
    existingChart.destroy();
  }
  if (!canvas || !window.Chart) return null;

  const byAcc = portfolioState?.holdingsByAccount || {};
  const entries = [
    { key: "ISA", label: "중개형 ISA", value: Math.round(byAcc.ISA?.valueKrw || 0), color: "#38bdf8" },
    { key: "PENSION", label: "연금저축", value: Math.round(byAcc.PENSION?.valueKrw || 0), color: "#34d399" },
    { key: "IRP", label: "IRP", value: Math.round(byAcc.IRP?.valueKrw || 0), color: "#fbbf24" },
    { key: "GENERAL", label: "일반계좌", value: Math.round(byAcc.GENERAL?.valueKrw || 0), color: "#a78bfa" }
  ].filter((e) => e.value > 0);

  const hasData = entries.length > 0;
  const total = entries.reduce((s, e) => s + e.value, 0);

  return new window.Chart(canvas.getContext("2d"), {
    type: "doughnut",
    data: {
      labels: hasData ? entries.map((e) => e.label) : ["보유 자산 없음"],
      datasets: [
        {
          data: hasData ? entries.map((e) => e.value) : [1],
          backgroundColor: hasData ? entries.map((e) => e.color) : ["#334155"],
          borderColor: "#1e293b",
          borderWidth: 2,
          hoverOffset: hasData ? 6 : 0
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "62%",
      plugins: {
        legend: {
          position: "bottom",
          labels: { color: "#cbd5e1", boxWidth: 11, font: { size: 11 }, padding: 12 }
        },
        tooltip: {
          backgroundColor: "rgba(15, 23, 42, 0.95)",
          titleColor: "#f8fafc",
          bodyColor: "#e2e8f0",
          borderColor: "#334155",
          borderWidth: 1,
          callbacks: {
            label: (ctx) => {
              if (!hasData) return " 거래 이력을 추가하면 계좌 비중이 표시됩니다";
              const val = Number(ctx.parsed || 0);
              const pct = total > 0 ? ((val / total) * 100).toFixed(1) : "0.0";
              return ` ₩${val.toLocaleString("ko-KR")} (${pct}%)`;
            }
          }
        }
      }
    }
  });
}

export function renderSimulatorChart(canvas, existingChart, simResult) {
  if (existingChart && typeof existingChart.destroy === "function") {
    existingChart.destroy();
  }
  if (!canvas || !window.Chart || !simResult) return null;

  return new window.Chart(canvas.getContext("2d"), {
    type: "line",
    data: {
      labels: simResult.labels,
      datasets: [
        {
          label: "낙관적 시나리오 (상위 25%)",
          data: simResult.optimistic,
          borderColor: "#34d399",
          backgroundColor: "rgba(52, 211, 153, 0.12)",
          fill: false,
          pointRadius: 2,
          borderWidth: 1.8,
          tension: 0.25
        },
        {
          label: "기본 예상 (중앙값)",
          data: simResult.base,
          borderColor: "#38bdf8",
          backgroundColor: "rgba(56, 189, 248, 0.16)",
          fill: true,
          pointRadius: 2.5,
          borderWidth: 2.4,
          tension: 0.25
        },
        {
          label: "보수적 시나리오 (하위 25%)",
          data: simResult.conservative,
          borderColor: "#94a3b8",
          fill: false,
          pointRadius: 2,
          borderWidth: 1.6,
          borderDash: [4, 4],
          tension: 0.25
        },
        {
          label: "누적 투입 원금",
          data: simResult.principals,
          borderColor: "#fbbf24",
          fill: false,
          pointRadius: 0,
          borderWidth: 1.8,
          borderDash: [6, 4],
          tension: 0
        }
      ]
    },
    options: darkChartBase((v) => {
      const man = Math.round(Number(v) / 10000);
      return man >= 10000 ? `${(man / 10000).toFixed(1)}억` : `${man.toLocaleString("ko-KR")}만`;
    })
  });
}
