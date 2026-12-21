"""Engine 3: Long-Term Time-Series Analysis & 5-Asset HRP Optimization
(Weekly Batch -> `docs/data/longterm_ts.json`).

Modules (DESIGN_SPEC Section 2.4):
  1. 15-20Y Log Trend Regression Channel (ln(P_t) trend, +-1s / +-2s bands, Z-score)
  2. STL Seasonal Decomposition (statsmodels) & Monthly Seasonality Heatmap
  3. 3-Regime Market Detection (hmmlearn Gaussian HMM on ^GSPC) + Leading Indicator Cross-Summary
  4. 5-Asset HRP & 3-Asset Equity Subset HRP Risk-Parity Weights (PyPortfolioOpt + scipy fallback)
  5. 6-Month Block Bootstrap Fan Chart (2,000 paths, 5Y/10Y P10/P50/P90) & QuantStats Metrics
"""

from __future__ import annotations

import json
import math
import sys
import warnings
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
from scipy.cluster.hierarchy import leaves_list, linkage
from scipy.spatial.distance import squareform
from statsmodels.tsa.seasonal import STL

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402
import engine_core  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

warnings.filterwarnings("ignore", category=FutureWarning)
warnings.filterwarnings("ignore", category=UserWarning)

KST = timezone(timedelta(hours=9))

# Optional heavy libraries (with exact fallbacks for portability)
try:
    from pypfopt import HRPOpt  # type: ignore

    HAS_PYPFOPT = True
except Exception:
    HRPOpt = None
    HAS_PYPFOPT = False

try:
    from hmmlearn.hmm import GaussianHMM  # type: ignore

    HAS_HMMLEARN = True
except Exception:
    GaussianHMM = None
    HAS_HMMLEARN = False

try:
    import quantstats as qs  # type: ignore

    HAS_QUANTSTATS = True
except Exception:
    qs = None
    HAS_QUANTSTATS = False


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def _load_json_safe(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        print(f"[WARN] Failed to load {path}: {exc}", file=sys.stderr)
        return {}


def _safe_normalize_weights(raw: Dict[str, float]) -> Dict[str, float]:
    clean = {k: max(0.0, float(v)) for k, v in raw.items()}
    total = sum(clean.values())
    if total <= 0:
        n = len(clean)
        return {k: 1.0 / n for k in clean} if n > 0 else {}
    return {k: v / total for k, v in clean.items()}


def _round_pct_weights(weights: Dict[str, float]) -> Dict[str, float]:
    """Convert unit weights to percentages summing to exactly 100.0."""
    keys = list(weights.keys())
    if not keys:
        return {}
    pcts = {k: round(weights[k] * 100.0, 2) for k in keys}
    diff = round(100.0 - sum(pcts.values()), 2)
    largest_key = max(keys, key=lambda k: pcts[k])
    pcts[largest_key] = round(pcts[largest_key] + diff, 2)
    return pcts


# ---------------------------------------------------------------------------
# Module 1: Log Trend Regression Channel
# ---------------------------------------------------------------------------
def _valuation_zone_label(z_score: float) -> Tuple[str, str]:
    if z_score <= -1.5:
        return "DEEP_UNDERVALUED", "심층 저평가 (-1.5σ 이하)"
    if z_score <= -0.75:
        return "UNDERVALUED", "저평가 구간"
    if z_score < 0.75:
        return "FAIR_VALUE", "적정 추세 범위"
    if z_score < 1.5:
        return "ELEVATED", "다소 과열"
    return "OVERHEATED", "강한 과열 (+1.5σ 이상)"


def compute_log_trend_channel(
    monthly_close: pd.Series, ndigits: int = 2
) -> Dict[str, Any]:
    s = monthly_close.dropna()
    if len(s) < 24:
        raise RuntimeError(f"Insufficient monthly history for log trend ({len(s)} pts)")

    y = np.log(s.values.astype("float64"))
    x = np.arange(len(y), dtype="float64")
    slope, intercept = np.polyfit(x, y, 1)
    y_hat = intercept + slope * x
    resid = y - y_hat

    dof = max(1, len(y) - 2)
    sigma = float(np.sqrt(np.sum(resid ** 2) / dof))
    sigma = sigma if sigma > 1e-8 else 1e-8
    z_arr = resid / sigma

    ss_res = float(np.sum(resid ** 2))
    ss_tot = float(np.sum((y - np.mean(y)) ** 2))
    r_squared = 1.0 - (ss_res / ss_tot) if ss_tot > 0 else 0.0
    annual_trend_cagr_pct = (math.exp(slope * 12.0) - 1.0) * 100.0

    latest_z = float(z_arr[-1])
    zone_code, zone_label = _valuation_zone_label(latest_z)

    series_points: List[Dict[str, Any]] = []
    for i, (dt, close_val) in enumerate(s.items()):
        yh = float(y_hat[i])
        series_points.append(
            {
                "date": pd.Timestamp(dt).strftime("%Y-%m"),
                "close": engine_core._clean_float(close_val, ndigits),
                "trend": engine_core._clean_float(math.exp(yh), ndigits),
                "plus_1s": engine_core._clean_float(math.exp(yh + sigma), ndigits),
                "minus_1s": engine_core._clean_float(math.exp(yh - sigma), ndigits),
                "plus_2s": engine_core._clean_float(math.exp(yh + 2.0 * sigma), ndigits),
                "minus_2s": engine_core._clean_float(math.exp(yh - 2.0 * sigma), ndigits),
                "z_score": engine_core._clean_float(z_arr[i], 3),
            }
        )

    return {
        "start_date": pd.Timestamp(s.index[0]).strftime("%Y-%m-%d"),
        "end_date": pd.Timestamp(s.index[-1]).strftime("%Y-%m-%d"),
        "months": int(len(s)),
        "annual_trend_cagr_pct": engine_core._clean_float(annual_trend_cagr_pct, 2),
        "r_squared": engine_core._clean_float(r_squared, 4),
        "residual_sigma": engine_core._clean_float(sigma, 4),
        "latest_z_score": engine_core._clean_float(latest_z, 3),
        "zone_code": zone_code,
        "zone_label": zone_label,
        "series": series_points,
    }


# ---------------------------------------------------------------------------
# Module 2: STL Decomposition & 20Y Monthly Seasonality Heatmap
# ---------------------------------------------------------------------------
def compute_stl_and_seasonality(monthly_close: pd.Series) -> Dict[str, Any]:
    s = monthly_close.dropna()
    log_vals = np.log(s.values.astype("float64"))

    stl_res = STL(log_vals, period=12, robust=True).fit()
    trend_comp = np.asarray(stl_res.trend, dtype="float64")
    seas_comp = np.asarray(stl_res.seasonal, dtype="float64")
    resid_comp = np.asarray(stl_res.resid, dtype="float64")

    var_resid = float(np.var(resid_comp))
    var_tr = float(np.var(trend_comp + resid_comp))
    var_sr = float(np.var(seas_comp + resid_comp))
    trend_strength = max(0.0, 1.0 - (var_resid / var_tr)) if var_tr > 0 else 0.0
    seasonal_strength = max(0.0, 1.0 - (var_resid / var_sr)) if var_sr > 0 else 0.0

    # Average STL seasonal effect by calendar month (1..12)
    month_nums = s.index.month.to_numpy()
    stl_effect_by_month: Dict[int, float] = {}
    for m in range(1, 13):
        mask = month_nums == m
        if np.any(mask):
            stl_effect_by_month[m] = (math.exp(float(np.mean(seas_comp[mask]))) - 1.0) * 100.0
        else:
            stl_effect_by_month[m] = 0.0

    m_ret = s.pct_change().dropna() * 100.0
    monthly_stats: List[Dict[str, Any]] = []
    for m in range(1, 13):
        vals = m_ret[m_ret.index.month == m].values
        if len(vals) > 0:
            win_rate = float(np.mean(vals > 0.0) * 100.0)
            avg_ret = float(np.mean(vals))
            med_ret = float(np.median(vals))
            best_ret = float(np.max(vals))
            worst_ret = float(np.min(vals))
        else:
            win_rate = avg_ret = med_ret = best_ret = worst_ret = 0.0

        monthly_stats.append(
            {
                "month": m,
                "label": f"{m}월",
                "sample_years": int(len(vals)),
                "win_rate_pct": engine_core._clean_float(win_rate, 1),
                "avg_return_pct": engine_core._clean_float(avg_ret, 2),
                "median_return_pct": engine_core._clean_float(med_ret, 2),
                "best_return_pct": engine_core._clean_float(best_ret, 2),
                "worst_return_pct": engine_core._clean_float(worst_ret, 2),
                "stl_effect_pct": engine_core._clean_float(stl_effect_by_month[m], 2),
            }
        )

    ranked = sorted(monthly_stats, key=lambda r: r["avg_return_pct"] or 0.0, reverse=True)
    current_month = int(s.index[-1].month)

    return {
        "stl": {
            "trend_strength": engine_core._clean_float(trend_strength, 3),
            "seasonal_strength": engine_core._clean_float(seasonal_strength, 3),
            "latest_seasonal_effect_pct": engine_core._clean_float(
                (math.exp(float(seas_comp[-1])) - 1.0) * 100.0, 2
            ),
            "current_month": current_month,
        },
        "months": monthly_stats,
        "best_months": [r["month"] for r in ranked[:3]],
        "worst_months": [r["month"] for r in ranked[-3:]],
    }


# ---------------------------------------------------------------------------
# Module 3: Gaussian HMM 3-Regime Market Detection (^GSPC)
# ---------------------------------------------------------------------------
def compute_hmm_regimes(
    gspc_daily: pd.Series, core_market: Dict[str, Any]
) -> Dict[str, Any]:
    if not HAS_HMMLEARN:
        raise RuntimeError("hmmlearn is required to compute 3-regime HMM states")

    daily_ret = gspc_daily.pct_change().dropna()
    vol20 = daily_ret.rolling(20).std(ddof=1) * math.sqrt(config.TRADING_DAYS_PER_YEAR)
    feat_df = pd.DataFrame({"ret": daily_ret, "vol20": vol20}).dropna()

    X_raw = feat_df.values.astype("float64")
    means = X_raw.mean(axis=0)
    stds = np.where(X_raw.std(axis=0) > 1e-12, X_raw.std(axis=0), 1.0)
    X_scaled = (X_raw - means) / stds

    model = None
    last_err: Optional[Exception] = None
    for cov_type in ("full", "diag"):
        try:
            candidate = GaussianHMM(
                n_components=3,
                covariance_type=cov_type,
                n_iter=300,
                random_state=42,
            )
            candidate.fit(X_scaled)
            probs = candidate.predict_proba(X_scaled)
            if np.all(np.isfinite(probs)):
                model = candidate
                break
        except Exception as exc:
            last_err = exc

    if model is None:
        raise RuntimeError(f"GaussianHMM failed to converge: {last_err}")

    post_probs = model.predict_proba(X_scaled)
    hidden_states = model.predict(X_scaled)

    # Order states deterministically by realized annualized volatility ascending
    vol_by_state = []
    for k in range(3):
        mask = hidden_states == k
        mean_vol = float(feat_df["vol20"].values[mask].mean()) if np.any(mask) else float("inf")
        vol_by_state.append((mean_vol, k))
    vol_by_state.sort(key=lambda pair: pair[0])

    canonical_meta = [
        ("STABLE_BULL", "안정 상승"),
        ("TRANSITION", "국면 전환"),
        ("HIGH_VOL_CRISIS", "고변동 위기"),
    ]
    state_remap = {raw_id: idx for idx, (_, raw_id) in enumerate(vol_by_state)}

    # Reorder posterior probabilities into canonical [0: STABLE_BULL, 1: TRANSITION, 2: HIGH_VOL_CRISIS]
    ordered_probs = np.zeros_like(post_probs)
    for raw_id, canon_idx in state_remap.items():
        ordered_probs[:, canon_idx] = post_probs[:, raw_id]

    ordered_states = np.array([state_remap[int(s)] for s in hidden_states])

    # Per-regime historical stats
    regime_stats: List[Dict[str, Any]] = []
    for canon_idx, (code, label) in enumerate(canonical_meta):
        mask = ordered_states == canon_idx
        sub_ret = feat_df["ret"].values[mask]
        ann_ret = float(np.mean(sub_ret) * 252.0 * 100.0) if len(sub_ret) > 0 else 0.0
        ann_vol = float(np.std(sub_ret, ddof=1) * math.sqrt(252.0) * 100.0) if len(sub_ret) > 1 else 0.0
        share_pct = float(np.mean(mask) * 100.0)
        regime_stats.append(
            {
                "code": code,
                "label": label,
                "ann_return_pct": engine_core._clean_float(ann_ret, 2),
                "ann_vol_pct": engine_core._clean_float(ann_vol, 2),
                "day_share_pct": engine_core._clean_float(share_pct, 1),
            }
        )

    latest_probs = ordered_probs[-1] * 100.0
    probs_pct = {
        "STABLE_BULL": round(float(latest_probs[0]), 1),
        "TRANSITION": round(float(latest_probs[1]), 1),
        "HIGH_VOL_CRISIS": round(float(latest_probs[2]), 1),
    }
    diff = round(100.0 - sum(probs_pct.values()), 1)
    max_k = max(probs_pct, key=lambda k: probs_pct[k])
    probs_pct[max_k] = round(probs_pct[max_k] + diff, 1)

    dom_code = max(probs_pct, key=lambda k: probs_pct[k])
    dom_label = dict(canonical_meta)[dom_code]
    crisis_prob_pct = probs_pct["HIGH_VOL_CRISIS"]
    crisis_alert = bool(crisis_prob_pct >= config.HMM_CRISIS_THRESHOLD_PCT)

    # Last 5 years monthly average probabilities for stacked chart
    prob_df = pd.DataFrame(
        ordered_probs * 100.0,
        index=feat_df.index,
        columns=["STABLE_BULL", "TRANSITION", "HIGH_VOL_CRISIS"],
    )
    prob_monthly = prob_df.resample("ME").mean().dropna().iloc[-60:]
    history_5y = [
        {
            "date": pd.Timestamp(dt).strftime("%Y-%m"),
            "stable_bull_pct": engine_core._clean_float(row["STABLE_BULL"], 1),
            "transition_pct": engine_core._clean_float(row["TRANSITION"], 1),
            "high_vol_crisis_pct": engine_core._clean_float(row["HIGH_VOL_CRISIS"], 1),
        }
        for dt, row in prob_monthly.iterrows()
    ]

    # Cross-summary with Engine 1 leading indicators
    flags = core_market.get("regime_flags", {}) if core_market else {}
    leading = core_market.get("leading_indicators", {}) if core_market else {}
    credit_alert = bool(flags.get("credit_crunch_alert", False))
    yield_caution = bool(flags.get("yield_curve_caution", False))
    narrow_breadth = bool(flags.get("narrow_market_breadth", False))
    copper_defensive = bool(flags.get("copper_gold_defensive", False))

    leading_risk_count = sum(
        [credit_alert, yield_caution, narrow_breadth, copper_defensive]
    )
    block_c_plan = bool(credit_alert or crisis_alert)

    if crisis_alert and credit_alert:
        verdict = "HMM 고변동 위기 + HYG/IEF 신용경색 경보 동시 발동 → 방어 코어 비중 보강 · B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장"
        severity = "ALERT"
    elif crisis_alert:
        verdict = f"HMM 고변동 위기 확률 {crisis_prob_pct:.1f}% (임계치 60% 초과) → B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장"
        severity = "ALERT"
    elif credit_alert:
        verdict = (
            f"HMM은 '{dom_label}'({probs_pct[dom_code]:.1f}%)이나 신용경색(HYG/IEF) 경보 활성 → "
            "B·C안 공격 진입 비추천 · A안(정량 틸팅) 권장"
        )
        severity = "CAUTION"
    elif leading_risk_count >= 2:
        verdict = f"HMM '{dom_label}' + 선행지표 {leading_risk_count}개 경계 신호 → 코어 분산 분할매수 유지"
        severity = "CAUTION"
    else:
        verdict = f"HMM '{dom_label}' 우세 및 선행지표 안정적 → 정상 분할매수 및 틸팅 운용"
        severity = "NORMAL"

    return {
        "as_of_date": pd.Timestamp(feat_df.index[-1]).strftime("%Y-%m-%d"),
        "source_symbol": "^GSPC",
        "dominant_code": dom_code,
        "dominant_label": dom_label,
        "probabilities_pct": probs_pct,
        "crisis_prob_pct": crisis_prob_pct,
        "crisis_threshold_pct": config.HMM_CRISIS_THRESHOLD_PCT,
        "crisis_alert": crisis_alert,
        "regime_stats": regime_stats,
        "history_5y": history_5y,
        "leading_cross_summary": {
            "severity": severity,
            "verdict": verdict,
            "block_c_plan": block_c_plan,
            "leading_risk_count": int(leading_risk_count),
            "signals": {
                "credit_risk": leading.get("credit_risk", {}).get("badge", "-"),
                "yield_spread": leading.get("yield_spread", {}).get("badge", "-"),
                "market_breadth": leading.get("market_breadth", {}).get("badge", "-"),
                "copper_gold_ratio": leading.get("copper_gold_ratio", {}).get("badge", "-"),
            },
        },
    }


# ---------------------------------------------------------------------------
# Module 4: 5-Asset & 3-Asset Subset HRP (PyPortfolioOpt + scipy fallback)
# ---------------------------------------------------------------------------
def _get_quasi_diag(link: np.ndarray) -> List[int]:
    return [int(i) for i in leaves_list(link)]


def _get_cluster_var(cov: pd.DataFrame, cluster_items: List[str]) -> float:
    sub_cov = cov.loc[cluster_items, cluster_items]
    diag = np.diag(sub_cov.values)
    ivp = np.where(diag > 0, 1.0 / diag, 0.0)
    if ivp.sum() <= 0:
        w = np.full(len(cluster_items), 1.0 / len(cluster_items))
    else:
        w = ivp / ivp.sum()
    return float(w.T @ sub_cov.values @ w)


def scipy_hrp_weights(returns_df: pd.DataFrame) -> Dict[str, float]:
    """Exact Marcos López de Prado Hierarchical Risk Parity (HRP) algorithm."""
    cov = returns_df.cov()
    corr = returns_df.corr().clip(-1.0, 1.0)
    dist = np.sqrt(np.clip(0.5 * (1.0 - corr.values), 0.0, 1.0))
    np.fill_diagonal(dist, 0.0)
    link = linkage(squareform(dist, checks=False), method="single")
    sort_ix = [returns_df.columns[i] for i in _get_quasi_diag(link)]

    weights = pd.Series(1.0, index=sort_ix, dtype="float64")
    clusters = [sort_ix]
    while len(clusters) > 0:
        next_clusters: List[List[str]] = []
        for cluster in clusters:
            if len(cluster) <= 1:
                continue
            mid = len(cluster) // 2
            left = cluster[:mid]
            right = cluster[mid:]
            c_var_l = _get_cluster_var(cov, left)
            c_var_r = _get_cluster_var(cov, right)
            denom = c_var_l + c_var_r
            alpha = 1.0 - (c_var_l / denom) if denom > 0 else 0.5
            weights[left] *= alpha
            weights[right] *= (1.0 - alpha)
            if len(left) > 1:
                next_clusters.append(left)
            if len(right) > 1:
                next_clusters.append(right)
        clusters = next_clusters

    return _safe_normalize_weights({col: float(weights[col]) for col in returns_df.columns})


def compute_hrp_weights(returns_df: pd.DataFrame) -> Tuple[Dict[str, float], str]:
    if HAS_PYPFOPT:
        try:
            hrp = HRPOpt(returns_df)
            hrp.optimize()
            cleaned = hrp.clean_weights()
            return _safe_normalize_weights(dict(cleaned)), "PyPortfolioOpt"
        except Exception as exc:
            print(f"[WARN] PyPortfolioOpt failed, falling back to scipy HRP: {exc}", file=sys.stderr)
    return scipy_hrp_weights(returns_df), "scipy_hrp"


def compute_hrp_section(daily_map: Dict[str, pd.Series]) -> Dict[str, Any]:
    proxy_to_kr = {
        a["symbol"]: a["kr_ticker"]
        for a in config.LONGTERM_TS_ASSETS
        if a["kr_ticker"] is not None
    }
    price_df5 = pd.DataFrame(
        {sym: daily_map[sym] for sym in config.CORE_5_PROXIES}
    ).dropna()
    ret_df5 = price_df5.pct_change().dropna()
    ret_df3 = ret_df5[config.CORE_3_EQUITY_PROXIES].copy()

    w5, backend5 = compute_hrp_weights(ret_df5)
    w3, backend3 = compute_hrp_weights(ret_df3)

    corr = ret_df5.corr().round(3)
    corr_matrix = {
        row_sym: {
            col_sym: engine_core._clean_float(corr.loc[row_sym, col_sym], 3)
            for col_sym in config.CORE_5_PROXIES
        }
        for row_sym in config.CORE_5_PROXIES
    }

    w5_kr = {proxy_to_kr[sym]: val for sym, val in w5.items()}
    w3_kr = {proxy_to_kr[sym]: val for sym, val in w3.items()}

    return {
        "backend": backend5 if backend5 == backend3 else f"{backend5}/{backend3}",
        "overlap_start_date": pd.Timestamp(ret_df5.index[0]).strftime("%Y-%m-%d"),
        "overlap_end_date": pd.Timestamp(ret_df5.index[-1]).strftime("%Y-%m-%d"),
        "overlap_trading_days": int(len(ret_df5)),
        "hrp_5asset": {
            "by_proxy": {k: engine_core._clean_float(v, 4) for k, v in w5.items()},
            "by_proxy_pct": _round_pct_weights(w5),
            "by_kr_ticker": {k: engine_core._clean_float(v, 4) for k, v in w5_kr.items()},
            "by_kr_ticker_pct": _round_pct_weights(w5_kr),
        },
        "hrp_3asset_equity": {
            "by_proxy": {k: engine_core._clean_float(v, 4) for k, v in w3.items()},
            "by_proxy_pct": _round_pct_weights(w3),
            "by_kr_ticker": {k: engine_core._clean_float(v, 4) for k, v in w3_kr.items()},
            "by_kr_ticker_pct": _round_pct_weights(w3_kr),
        },
        "correlation_matrix": corr_matrix,
        "_raw_w5": w5,
        "_raw_w3": w3,
        "_ret_df5": ret_df5,
    }


# ---------------------------------------------------------------------------
# Module 5: Block Bootstrap Fan Chart & QuantStats Performance Metrics
# ---------------------------------------------------------------------------
def compute_perf_metrics(daily_returns: pd.Series) -> Dict[str, Any]:
    r = daily_returns.dropna().astype("float64")
    if len(r) < 60:
        return {
            "cagr_pct": None,
            "ann_vol_pct": None,
            "sharpe": None,
            "sortino": None,
            "max_drawdown_pct": None,
            "calmar": None,
            "win_month_pct": None,
            "engine": "fallback",
        }

    years = len(r) / float(config.TRADING_DAYS_PER_YEAR)
    wealth = (1.0 + r).cumprod()
    total_mult = float(wealth.iloc[-1])

    fb_cagr = (total_mult ** (1.0 / years) - 1.0) if (years > 0 and total_mult > 0) else 0.0
    fb_vol = float(r.std(ddof=1) * math.sqrt(252.0))
    fb_sharpe = float((r.mean() / r.std(ddof=1)) * math.sqrt(252.0)) if r.std(ddof=1) > 0 else 0.0
    downside = r[r < 0.0]
    down_std = float(np.sqrt(np.mean(downside.values ** 2))) if len(downside) > 0 else 0.0
    fb_sortino = float((r.mean() / down_std) * math.sqrt(252.0)) if down_std > 0 else 0.0
    dd = wealth / wealth.cummax() - 1.0
    fb_mdd = float(dd.min())
    fb_calmar = float(fb_cagr / abs(fb_mdd)) if fb_mdd < 0 else 0.0

    used_engine = "numpy_fallback"
    cagr_val, vol_val, sharpe_val, sortino_val, mdd_val, calmar_val = (
        fb_cagr,
        fb_vol,
        fb_sharpe,
        fb_sortino,
        fb_mdd,
        fb_calmar,
    )

    if HAS_QUANTSTATS:
        try:
            q_cagr = float(qs.stats.cagr(r, rf=0.0, compounded=True, periods=252))
            q_vol = float(qs.stats.volatility(r, periods=252, annualize=True))
            q_sharpe = float(qs.stats.sharpe(r, rf=0.0, periods=252, annualize=True))
            q_sortino = float(qs.stats.sortino(r, rf=0.0, periods=252, annualize=True))
            q_mdd = float(qs.stats.max_drawdown(r))
            q_calmar = float(qs.stats.calmar(r, prepare_returns=False))
            if all(math.isfinite(x) for x in (q_cagr, q_vol, q_sharpe, q_sortino, q_mdd)):
                cagr_val, vol_val, sharpe_val, sortino_val, mdd_val = (
                    q_cagr,
                    q_vol,
                    q_sharpe,
                    q_sortino,
                    q_mdd,
                )
                calmar_val = q_calmar if math.isfinite(q_calmar) else fb_calmar
                used_engine = "quantstats"
        except Exception:
            used_engine = "numpy_fallback"

    m_ret = (1.0 + r).resample("ME").prod() - 1.0
    win_month_pct = float((m_ret > 0.0).mean() * 100.0) if len(m_ret) > 0 else 0.0

    return {
        "cagr_pct": engine_core._clean_float(cagr_val * 100.0, 2),
        "ann_vol_pct": engine_core._clean_float(vol_val * 100.0, 2),
        "sharpe": engine_core._clean_float(sharpe_val, 2),
        "sortino": engine_core._clean_float(sortino_val, 2),
        "max_drawdown_pct": engine_core._clean_float(mdd_val * 100.0, 2),
        "calmar": engine_core._clean_float(calmar_val, 2),
        "win_month_pct": engine_core._clean_float(win_month_pct, 1),
        "engine": used_engine,
    }


def compute_block_bootstrap(
    monthly_returns: pd.Series,
    iterations: int = config.BOOTSTRAP_ITERATIONS,
    block_months: int = config.BOOTSTRAP_BLOCK_MONTHS,
    horizon_years: int = config.BOOTSTRAP_HORIZON_YEARS,
    seed: int = config.BOOTSTRAP_SEED,
) -> Dict[str, Any]:
    r_arr = monthly_returns.dropna().values.astype("float64")
    n_obs = len(r_arr)
    horizon_months = horizon_years * 12
    effective_block = min(block_months, max(1, n_obs // 2))
    max_start = max(0, n_obs - effective_block)
    n_blocks = math.ceil(horizon_months / effective_block)

    rng = np.random.default_rng(seed)
    starts = rng.integers(0, max_start + 1, size=(iterations, n_blocks))
    offsets = np.arange(effective_block)[None, None, :]
    idx = (starts[:, :, None] + offsets).reshape(iterations, n_blocks * effective_block)
    idx = idx[:, :horizon_months]

    sampled = r_arr[idx]  # (iterations, 120)
    wealth_paths = 100.0 * np.cumprod(1.0 + sampled, axis=1)

    yearly_fan: List[Dict[str, Any]] = [
        {
            "year": 0,
            "p10": 100.0,
            "p25": 100.0,
            "p50": 100.0,
            "p75": 100.0,
            "p90": 100.0,
        }
    ]
    for yr in range(1, horizon_years + 1):
        col = wealth_paths[:, yr * 12 - 1]
        p10, p25, p50, p75, p90 = np.percentile(col, [10, 25, 50, 75, 90])
        yearly_fan.append(
            {
                "year": yr,
                "p10": engine_core._clean_float(p10, 1),
                "p25": engine_core._clean_float(p25, 1),
                "p50": engine_core._clean_float(p50, 1),
                "p75": engine_core._clean_float(p75, 1),
                "p90": engine_core._clean_float(p90, 1),
            }
        )

    def _horizon_stats(years: int) -> Dict[str, Any]:
        w = wealth_paths[:, years * 12 - 1]
        p10, p50, p90 = np.percentile(w, [10, 50, 90])
        cagr = lambda val: (max(val / 100.0, 1e-6) ** (1.0 / years) - 1.0) * 100.0
        return {
            "years": years,
            "p10_wealth": engine_core._clean_float(p10, 1),
            "p50_wealth": engine_core._clean_float(p50, 1),
            "p90_wealth": engine_core._clean_float(p90, 1),
            "p10_cagr_pct": engine_core._clean_float(cagr(p10), 2),
            "p50_cagr_pct": engine_core._clean_float(cagr(p50), 2),
            "p90_cagr_pct": engine_core._clean_float(cagr(p90), 2),
            "prob_profit_pct": engine_core._clean_float(float(np.mean(w > 100.0) * 100.0), 1),
        }

    return {
        "iterations": int(iterations),
        "block_months": int(effective_block),
        "sample_months": int(n_obs),
        "horizon_5y": _horizon_stats(5),
        "horizon_10y": _horizon_stats(10),
        "fan_chart": yearly_fan,
    }


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------
def build_longterm_ts() -> Dict[str, Any]:
    now_kst = datetime.now(KST)
    end_date = date.today() + timedelta(days=1)
    start_date = date.today() - timedelta(days=int(365.25 * config.LONGTERM_LOOKBACK_YEARS) + 30)
    start_str = start_date.strftime("%Y-%m-%d")
    end_str = end_date.strftime("%Y-%m-%d")

    core_market = _load_json_safe(config.CORE_MARKET_JSON)

    daily_map: Dict[str, pd.Series] = {}
    monthly_map: Dict[str, pd.Series] = {}
    for asset in config.LONGTERM_TS_ASSETS:
        sym = asset["symbol"]
        s, _ = engine_core.fetch_yf_series(sym, start_str, end_str)
        daily_map[sym] = s
        monthly_map[sym] = s.resample("ME").last().dropna()

    # Module 4: HRP on common overlapping 5-asset window
    hrp_raw = compute_hrp_section(daily_map)
    w5 = hrp_raw.pop("_raw_w5")
    w3 = hrp_raw.pop("_raw_w3")
    ret_df5 = hrp_raw.pop("_ret_df5")

    # Module 3: Gaussian HMM 3-regime detection on ^GSPC
    hmm_data = compute_hmm_regimes(daily_map["^GSPC"], core_market)

    # Modules 1, 2, 5 per asset
    assets_out: Dict[str, Any] = {}
    for idx, asset in enumerate(config.LONGTERM_TS_ASSETS):
        sym = asset["symbol"]
        d_series = daily_map[sym]
        m_series = monthly_map[sym]
        ndigits = 2 if asset["unit"] != "KRW" else 1

        log_trend = compute_log_trend_channel(m_series, ndigits=ndigits)
        stl_seas = compute_stl_and_seasonality(m_series)
        daily_ret = d_series.pct_change().dropna()
        monthly_ret = m_series.pct_change().dropna()
        metrics = compute_perf_metrics(daily_ret)
        bootstrap = compute_block_bootstrap(
            monthly_ret, seed=config.BOOTSTRAP_SEED + idx
        )

        assets_out[sym] = {
            **asset,
            "as_of_date": pd.Timestamp(d_series.index[-1]).strftime("%Y-%m-%d"),
            "latest_close": engine_core._clean_float(d_series.iloc[-1], ndigits),
            "years_available": engine_core._clean_float(len(m_series) / 12.0, 1),
            "log_trend": log_trend,
            "seasonality": stl_seas,
            "metrics": metrics,
            "bootstrap": bootstrap,
        }

    # Portfolio-level bootstrap & QuantStats metrics (overlapping ~15Y window)
    w5_vec = np.array([w5[s] for s in config.CORE_5_PROXIES], dtype="float64")
    w3_vec = np.array([w3[s] for s in config.CORE_3_EQUITY_PROXIES], dtype="float64")
    eq5_vec = np.full(5, 0.2, dtype="float64")

    port_ret5_daily = pd.Series(
        ret_df5[config.CORE_5_PROXIES].values @ w5_vec, index=ret_df5.index
    )
    port_ret3_daily = pd.Series(
        ret_df5[config.CORE_3_EQUITY_PROXIES].values @ w3_vec, index=ret_df5.index
    )
    port_eq5_daily = pd.Series(
        ret_df5[config.CORE_5_PROXIES].values @ eq5_vec, index=ret_df5.index
    )

    port_ret5_monthly = (1.0 + port_ret5_daily).resample("ME").prod() - 1.0
    port_ret3_monthly = (1.0 + port_ret3_daily).resample("ME").prod() - 1.0

    portfolios_out = {
        "hrp_5asset": {
            "label": "코어 5종 HRP 위험균형",
            "weights_pct": hrp_raw["hrp_5asset"]["by_proxy_pct"],
            "metrics": compute_perf_metrics(port_ret5_daily),
            "bootstrap": compute_block_bootstrap(port_ret5_monthly, seed=101),
        },
        "hrp_3asset_equity": {
            "label": "주식 3종 HRP 서브셋",
            "weights_pct": hrp_raw["hrp_3asset_equity"]["by_proxy_pct"],
            "metrics": compute_perf_metrics(port_ret3_daily),
            "bootstrap": compute_block_bootstrap(port_ret3_monthly, seed=102),
        },
        "equal_5asset": {
            "label": "코어 5종 동일비중(20%×5)",
            "weights_pct": {s: 20.0 for s in config.CORE_5_PROXIES},
            "metrics": compute_perf_metrics(port_eq5_daily),
        },
    }

    payload = {
        "schema_version": "1.0",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "lookback_years": config.LONGTERM_LOOKBACK_YEARS,
        "libraries": {
            "pypfopt": HAS_PYPFOPT,
            "hmmlearn": HAS_HMMLEARN,
            "quantstats": HAS_QUANTSTATS,
        },
        "hmm_regime": hmm_data,
        "hrp": hrp_raw,
        "portfolios": portfolios_out,
        "assets": assets_out,
    }
    return engine_core._sanitize_for_json(payload)


def main() -> int:
    config.DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
    payload = build_longterm_ts()

    with config.LONGTERM_TS_JSON.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, allow_nan=False)

    size_kb = config.LONGTERM_TS_JSON.stat().st_size / 1024.0
    print(f"[OK] Wrote {config.LONGTERM_TS_JSON} ({size_kb:.1f} KB)")
    print(f"Libraries: {payload['libraries']} | HRP backend: {payload['hrp']['backend']}")
    print("-" * 78)
    for sym, a in payload["assets"].items():
        lt = a["log_trend"]
        m = a["metrics"]
        print(
            f"{sym:<6} ({a['years_available']:>4}Y) | Z={lt['latest_z_score']:>+6.3f} ({lt['zone_label']:<14}) | "
            f"CAGR {m['cagr_pct']:>6}% | Sharpe {m['sharpe']:>5} | MDD {m['max_drawdown_pct']:>6}%"
        )
    print("-" * 78)
    hmm = payload["hmm_regime"]
    print(f"HMM Dominant: {hmm['dominant_label']} | Probs: {hmm['probabilities_pct']} | Crisis>=60%: {hmm['crisis_alert']}")
    print(f"Cross Summary: {hmm['leading_cross_summary']['verdict']}")
    print("-" * 78)
    print(f"5-Asset HRP (%): {payload['hrp']['hrp_5asset']['by_kr_ticker_pct']}")
    print(f"3-Asset HRP (%): {payload['hrp']['hrp_3asset_equity']['by_kr_ticker_pct']}")
    p5 = payload["portfolios"]["hrp_5asset"]
    print(
        f"5-Asset HRP Bootstrap 10Y CAGR: P10 {p5['bootstrap']['horizon_10y']['p10_cagr_pct']}% | "
        f"P50 {p5['bootstrap']['horizon_10y']['p50_cagr_pct']}% | "
        f"P90 {p5['bootstrap']['horizon_10y']['p90_cagr_pct']}%"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
