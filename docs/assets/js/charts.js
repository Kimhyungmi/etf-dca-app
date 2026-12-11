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

function buildDailyPortfolioTimeline(transactions, coreMarket) {
  const coreEtfs = coreMarket?.core_etfs || [];
  const priceLookup = {};
  const dateSet = new Set();

  for (const etf of coreEtfs) {
    const hist = etf.domestic?.history_1y || [];
    const map = new Map();
    for (const pt of hist) {
      map.set(pt.date, Number(pt.close));
      dateSet.add(pt.date);
    }
    priceLookup[etf.ticker] = map;
  }

  const dates = Array.from(dateSet).sort();
  if (dates.length === 0) {
    return { dates: [], valuations: [], principals: [] };
  }

  const sortedTx = [...(transactions || [])].sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || ""))
  );

  // Forward-fill missing holiday prices for smooth daily valuation
  const filledPrices = {};
  for (const etf of coreEtfs) {
    const map = priceLookup[etf.ticker];
    let lastValid = Number(etf.domestic?.close || 0);
    // Find earliest valid if available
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
    filledPrices[etf.ticker] = arr;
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
      if (!lots[key]) lots[key] = { ticker: tx.ticker, qty: 0, cost: 0 };
      const qty = Number(tx.qty || 0);
      const price = Number(tx.price || 0);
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
      const px = pxArr ? pxArr[i] : 0;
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

  renderPortfolio(transactions, coreMarket) {
    const { dates, valuations, principals } = buildDailyPortfolioTimeline(
      transactions,
      coreMarket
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

    this.chart = new window.Chart(this.canvas.getContext("2d"), {
      type: "line",
      data: {
        labels: dates.map((d) => d.slice(5)),
        datasets: [
          {
            label: "내 총 평가자산",
            data: valuations,
            borderColor: "#38bdf8",
            backgroundColor: "rgba(56, 189, 248, 0.16)",
            fill: true,
            pointRadius: 0,
            borderWidth: 2.2,
            tension: 0.25
          },
          {
            label: "누적 투입 원금",
            data: principals,
            borderColor: "#fbbf24",
            borderDash: [5, 5],
            fill: false,
            pointRadius: 0,
            borderWidth: 1.8,
            tension: 0
          }
        ]
      },
      options: this._baseOptions(fmtKrw)
    });
    return { emptyPortfolio: false };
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
