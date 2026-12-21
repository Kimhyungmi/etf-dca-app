"""15-Year Causal Monthly DCA Backtest Verification Script.

Compares three 100%-invested monthly DCA strategies (KRW 500,000 / month, no selling,
no cash sitting idle) over the full common overlapping history (SCHD inception -> today)
with a 12-month causal warm-up window (zero look-ahead bias):

  1. Equity-3 Fixed DCA:  45% ^GSPC / 35% ^NDX / 20% SCHD
  2. Core-5 HRP DCA:      Expanding-window causal HRP risk-parity target deficit fill
  3. Core-5 Improved B:   Expanding-window causal HRP + MDD/200D filter + 13612W +
                          expanding log-trend Z-score + causal HYG/IEF & HG/GC defensive boost
"""

from __future__ import annotations

import math
import sys
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

import numpy as np
import pandas as pd

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402
import engine_core  # noqa: E402
import engine_timeseries as ets  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def _compute_xirr(cashflows: List[Tuple[pd.Timestamp, float]]) -> float:
    """Solve annualized internal rate of return via bisection."""
    if not cashflows or len(cashflows) < 2:
        return 0.0
    t0 = cashflows[0][0]
    times = np.array([(dt - t0).days / 365.25 for dt, _ in cashflows], dtype="float64")
    cfs = np.array([cf for _, cf in cashflows], dtype="float64")

    def npv(rate: float) -> float:
        return float(np.sum(cfs / ((1.0 + rate) ** times)))

    lo, hi = -0.95, 5.0
    f_lo, f_hi = npv(lo), npv(hi)
    if f_lo * f_hi > 0:
        return 0.0
    for _ in range(100):
        mid = 0.5 * (lo + hi)
        f_mid = npv(mid)
        if abs(f_mid) < 1e-6:
            return mid
        if f_lo * f_mid <= 0:
            hi, f_hi = mid, f_mid
        else:
            lo, f_lo = mid, f_mid
    return 0.5 * (lo + hi)


def _deficit_fill(
    holdings_val: Dict[str, float],
    budget: float,
    target_weights: Dict[str, float],
) -> Dict[str, float]:
    """Sell-free target deficit allocation across active tickers."""
    active = {k: v for k, v in target_weights.items() if v > 0}
    w_sum = sum(active.values())
    norm_w = {k: v / w_sum for k, v in active.items()}

    post_total = sum(holdings_val.get(k, 0.0) for k in norm_w) + budget
    deficits = {
        k: max(0.0, post_total * norm_w[k] - holdings_val.get(k, 0.0)) for k in norm_w
    }
    d_sum = sum(deficits.values())
    if d_sum > 0:
        return {k: budget * (deficits[k] / d_sum) for k in norm_w}
    return {k: budget * norm_w[k] for k in norm_w}


def _expanding_log_zscore(monthly_prices: pd.Series) -> float:
    s = monthly_prices.dropna()
    if len(s) < 24:
        return 0.0
    y = np.log(s.values.astype("float64"))
    x = np.arange(len(y), dtype="float64")
    slope, intercept = np.polyfit(x, y, 1)
    resid = y - (intercept + slope * x)
    sigma = float(np.std(resid, ddof=2))
    return float(resid[-1] / sigma) if sigma > 1e-8 else 0.0


def _causal_leading_defensive_flags(
    idx_date: pd.Timestamp,
    hyg_ief_ratio: pd.Series,
    cg_ratio: pd.Series,
) -> Tuple[bool, bool]:
    # Credit risk: below 60D SMA & 20D return Z-score <= -1.5
    c_sub = hyg_ief_ratio.loc[:idx_date].dropna()
    credit_alert = False
    if len(c_sub) >= 100:
        c_sma60 = float(c_sub.iloc[-60:].mean())
        c_ret20 = c_sub.pct_change(20).dropna()
        if len(c_ret20) >= 60:
            win = c_ret20.iloc[-min(252, len(c_ret20)) :]
            std = float(win.std(ddof=1))
            z = (float(c_ret20.iloc[-1]) - float(win.mean())) / std if std > 0 else 0.0
            credit_alert = (float(c_sub.iloc[-1]) < c_sma60) and (z <= -1.5)

    # Copper / Gold defensive: below 60D SMA
    cg_sub = cg_ratio.loc[:idx_date].dropna()
    cg_defensive = False
    if len(cg_sub) >= 60:
        cg_defensive = float(cg_sub.iloc[-1]) < float(cg_sub.iloc[-60:].mean())

    return credit_alert, cg_defensive


def simulate_dca_strategy(
    name: str,
    price_df: pd.DataFrame,
    rebalance_dates: List[pd.Timestamp],
    monthly_amount: float,
    allocator_fn: Callable[[pd.Timestamp, Dict[str, float], pd.DataFrame], Dict[str, float]],
) -> Dict[str, Any]:
    tickers = list(price_df.columns)
    shares = {t: 0.0 for t in tickers}
    total_contrib = 0.0
    cashflows: List[Tuple[pd.Timestamp, float]] = []

    # Track unitized NAV (time-weighted return free of cashflow distortion)
    unit_nav = 100.0
    total_units = 0.0
    nav_series: List[Tuple[pd.Timestamp, float]] = []
    dca_pnl_ratio_series: List[float] = []

    reb_set = set(rebalance_dates)
    start_dt = rebalance_dates[0]
    sim_dates = [d for d in price_df.index if d >= start_dt]

    for dt in sim_dates:
        row = price_df.loc[dt]
        val_before = sum(shares[t] * float(row[t]) for t in tickers)
        if total_units > 0:
            unit_nav = val_before / total_units

        if dt in reb_set:
            holdings_val = {t: shares[t] * float(row[t]) for t in tickers}
            alloc = allocator_fn(dt, holdings_val, price_df.loc[:dt])
            for t, krw in alloc.items():
                if krw > 0:
                    shares[t] += krw / float(row[t])
            total_contrib += monthly_amount
            total_units += monthly_amount / unit_nav
            cashflows.append((dt, -monthly_amount))

        val_after = sum(shares[t] * float(row[t]) for t in tickers)
        nav_series.append((dt, val_after / total_units))
        if total_contrib > 0:
            dca_pnl_ratio_series.append((val_after / total_contrib) - 1.0)

    final_val = sum(shares[t] * float(price_df.loc[sim_dates[-1], t]) for t in tickers)
    cashflows.append((sim_dates[-1], final_val))

    nav_s = pd.Series(
        [v for _, v in nav_series],
        index=pd.DatetimeIndex([d for d, _ in nav_series]),
    )
    twr_daily_ret = nav_s.pct_change().dropna()
    twr_metrics = ets.compute_perf_metrics(twr_daily_ret)
    xirr_pct = _compute_xirr(cashflows) * 100.0
    simple_return_pct = ((final_val / total_contrib) - 1.0) * 100.0
    worst_principal_dd_pct = min(dca_pnl_ratio_series) * 100.0 if dca_pnl_ratio_series else 0.0

    return {
        "name": name,
        "start_date": sim_dates[0].strftime("%Y-%m-%d"),
        "end_date": sim_dates[-1].strftime("%Y-%m-%d"),
        "months": len(rebalance_dates),
        "total_contrib_krw": round(total_contrib),
        "final_value_krw": round(final_val),
        "profit_krw": round(final_val - total_contrib),
        "simple_return_pct": round(simple_return_pct, 2),
        "xirr_pct": round(xirr_pct, 2),
        "worst_principal_dd_pct": round(worst_principal_dd_pct, 2),
        "twr_cagr_pct": twr_metrics["cagr_pct"],
        "twr_ann_vol_pct": twr_metrics["ann_vol_pct"],
        "twr_sharpe": twr_metrics["sharpe"],
        "twr_sortino": twr_metrics["sortino"],
        "twr_mdd_pct": twr_metrics["max_drawdown_pct"],
        "twr_calmar": twr_metrics["calmar"],
    }


def run_backtest() -> List[Dict[str, Any]]:
    end_date = date.today() + timedelta(days=1)
    start_date = date.today() - timedelta(days=int(365.25 * 16) + 60)
    start_str = start_date.strftime("%Y-%m-%d")
    end_str = end_date.strftime("%Y-%m-%d")

    symbols = config.CORE_5_PROXIES + ["HYG", "HG=F", "GC=F"]
    series_map: Dict[str, pd.Series] = {}
    for sym in symbols:
        s, _ = engine_core.fetch_yf_series(sym, start_str, end_str)
        series_map[sym] = s

    price_df = pd.DataFrame(
        {sym: series_map[sym] for sym in config.CORE_5_PROXIES}
    ).dropna()

    # Align leading indicator pairs on price_df's index (causal ffill)
    hyg_ief_df = engine_core._align_pair(series_map["HYG"], series_map["IEF"])
    hyg_ief_ratio = (hyg_ief_df["a"] / hyg_ief_df["b"]).reindex(price_df.index).ffill()

    cg_df = engine_core._align_pair(series_map["HG=F"], series_map["GC=F"])
    cg_ratio = (cg_df["a"] / cg_df["b"]).reindex(price_df.index).ffill()

    # Determine monthly rebalance dates after a 12-month causal warm-up
    month_ends = price_df.resample("ME").last().index
    all_reb_dates: List[pd.Timestamp] = []
    for me in month_ends:
        eligible = price_df.index[price_df.index <= me]
        if len(eligible) > 0:
            all_reb_dates.append(eligible[-1])
    all_reb_dates = sorted(set(all_reb_dates))

    # Skip first 12 months so expanding HRP and 200D SMA have causal history
    reb_dates = all_reb_dates[12:]
    monthly_amount = float(config.BACKTEST_MONTHLY_DCA_KRW)

    eq3_weights = {"^GSPC": 0.45, "^NDX": 0.35, "SCHD": 0.20}
    asset_class_map = {a["symbol"]: a["asset_class"] for a in config.LONGTERM_TS_ASSETS}
    signal_boost_map = {0: 1.0, 1: 1.12, 2: 1.28, 3: 1.45}

    def alloc_eq3(
        _dt: pd.Timestamp, holdings_val: Dict[str, float], _hist: pd.DataFrame
    ) -> Dict[str, float]:
        return _deficit_fill(holdings_val, monthly_amount, eq3_weights)

    def alloc_hrp5(
        _dt: pd.Timestamp, holdings_val: Dict[str, float], hist: pd.DataFrame
    ) -> Dict[str, float]:
        rets = hist[config.CORE_5_PROXIES].pct_change().dropna()
        hrp_w, _ = ets.compute_hrp_weights(rets)
        return _deficit_fill(holdings_val, monthly_amount, hrp_w)

    def alloc_improved_b(
        dt: pd.Timestamp, holdings_val: Dict[str, float], hist: pd.DataFrame
    ) -> Dict[str, float]:
        rets = hist[config.CORE_5_PROXIES].pct_change().dropna()
        hrp_w, _ = ets.compute_hrp_weights(rets)
        base_alloc = _deficit_fill(holdings_val, monthly_amount, hrp_w)

        credit_alert, cg_defensive = _causal_leading_defensive_flags(
            dt, hyg_ief_ratio, cg_ratio
        )
        defensive_boost = credit_alert or cg_defensive

        scores: Dict[str, float] = {}
        for sym in config.CORE_5_PROXIES:
            base_share = base_alloc.get(sym, 0.0) / monthly_amount
            s = hist[sym].dropna()
            metrics = engine_core.compute_proxy_metrics(
                s, asset_class=asset_class_map[sym]
            )
            sig_level = int(metrics["signal"]["level"])
            regime = metrics["signal"]["trend_regime"]

            mult = 1.0
            if regime == "BELOW_200D_FALLING_KNIFE":
                mult *= min(signal_boost_map.get(sig_level, 1.0), 1.15)
            else:
                mult *= signal_boost_map.get(sig_level, 1.0)

            mom_score = metrics["momentum_13612w"]["score"]
            if mom_score is not None and mom_score > 0:
                mult *= 1.04

            # Causal expanding log-trend Z-score tilt
            z = _expanding_log_zscore(s.resample("ME").last())
            if z <= -0.75:
                mult *= 1.12
            elif z >= 1.5:
                mult *= 0.90

            if defensive_boost and sym in ("SCHD", "GLD", "IEF"):
                mult *= 1.25

            scores[sym] = max(0.01, base_share * mult)

        s_sum = sum(scores.values())
        return {sym: monthly_amount * (scores[sym] / s_sum) for sym in config.CORE_5_PROXIES}

    # Pre-cache monthly HRP weights slightly for speed (recomputing 170 HRPs is still fast!)
    res_eq3 = simulate_dca_strategy(
        "주식 3종 단순 DCA (45/35/20)", price_df, reb_dates, monthly_amount, alloc_eq3
    )
    res_hrp5 = simulate_dca_strategy(
        "코어 5종 HRP DCA (Expanding)", price_df, reb_dates, monthly_amount, alloc_hrp5
    )
    res_b = simulate_dca_strategy(
        "코어 5종 개선 B안 (HRP+틸팅+선행)", price_df, reb_dates, monthly_amount, alloc_improved_b
    )
    return [res_eq3, res_hrp5, res_b]


def main() -> int:
    results = run_backtest()
    r0 = results[0]
    print("=" * 100)
    print(
        f"15년(가용 공통 구간) 월 적립식(₩{config.BACKTEST_MONTHLY_DCA_KRW:,}/월) "
        f"인과적(Look-ahead Zero) 백테스트 비교 리포트"
    )
    print(f"시뮬레이션 기간: {r0['start_date']} ~ {r0['end_date']} ({r0['months']}개월, 원금 ₩{r0['total_contrib_krw']:,})")
    print("=" * 100)
    header = (
        f"{'전략':<32} | {'최종평가액(만)':>11} | {'원금수익률':>8} | {'XIRR':>7} | "
        f"{'TWR CAGR':>8} | {'변동성':>7} | {'샤프':>5} | {'소르티노':>6} | {'MDD':>8}"
    )
    print(header)
    print("-" * 100)
    for r in results:
        print(
            f"{r['name']:<32} | "
            f"{r['final_value_krw']/10000:>10,.0f}만 | "
            f"{r['simple_return_pct']:>7.2f}% | "
            f"{r['xirr_pct']:>6.2f}% | "
            f"{r['twr_cagr_pct']:>7.2f}% | "
            f"{r['twr_ann_vol_pct']:>6.2f}% | "
            f"{r['twr_sharpe']:>5.2f} | "
            f"{r['twr_sortino']:>6.2f} | "
            f"{r['twr_mdd_pct']:>7.2f}%"
        )
    print("=" * 100)
    print(
        "※ 참고: USD 수정주가(auto_adjust=True) 기준, 세금·거래수수료·환율 변동 미반영. "
        "HRP·로그추세 Z-score·선행지표는 모두 각 시점 이전 데이터만 사용한 인과적(Expanding) 계산입니다."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
