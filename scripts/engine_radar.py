"""Engine 2: Opportunity Radar Scanner (Daily Batch -> `docs/data/radar_signals.json`).

Scans 20 US mega-cap bluechips + 15 domestic global/sector ETFs + ACWX benchmark:
  Stage 1: Lightweight Piotroski F-Score (6-pt scale, <4 excluded for US stocks; ETFs exempt)
  Stage 2: 100-pt quantitative scoring (40 Drawdown/Oversold + 35 Trend/Valuation + 25 Volatility Calming)
  Safety:  Integrates Engine 1 `HYG/IEF` credit crunch alert & `^VIX` panic moderation
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
import requests
import yfinance as yf

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402
import engine_core  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

KST = timezone(timedelta(hours=9))


# ---------------------------------------------------------------------------
# Cache & Core Context Loaders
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


def _index_cached_radar(cache: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    by_ticker: Dict[str, Dict[str, Any]] = {}
    for bucket in ("strong_opportunities", "watchlist_candidates", "earnings_watch"):
        for item in cache.get(bucket, []) or []:
            if isinstance(item, dict) and item.get("ticker"):
                by_ticker[item["ticker"]] = item
    return by_ticker


# ---------------------------------------------------------------------------
# Price Data Fetching
# ---------------------------------------------------------------------------
def fetch_us_batch_series(
    tickers: List[str], start_str: str, end_str: str
) -> Dict[str, pd.Series]:
    out: Dict[str, pd.Series] = {}
    if not tickers:
        return out

    df = yf.download(
        tickers,
        start=start_str,
        end=end_str,
        auto_adjust=True,
        group_by="ticker",
        threads=True,
        progress=False,
    )
    if df is None or df.empty:
        return out

    if isinstance(df.columns, pd.MultiIndex):
        lvl0 = set(df.columns.get_level_values(0))
        for sym in tickers:
            try:
                if sym in lvl0:
                    sub = df[sym]
                    col = sub["Close"] if "Close" in sub.columns else sub.iloc[:, 0]
                    s = engine_core._normalize_close_series(col)
                    if not s.empty:
                        out[sym] = s
                elif "Close" in lvl0 and sym in df["Close"].columns:
                    s = engine_core._normalize_close_series(df["Close"][sym])
                    if not s.empty:
                        out[sym] = s
            except Exception as exc:
                print(f"[WARN] Failed extracting US batch {sym}: {exc}", file=sys.stderr)
    else:
        if len(tickers) == 1:
            s = engine_core._extract_close_column(df)
            if not s.empty:
                out[tickers[0]] = s

    # Fallback individual downloads for any missed ticker
    for sym in tickers:
        if sym not in out:
            try:
                s, _ = engine_core.fetch_yf_series(sym, start_str, end_str)
                if not s.empty:
                    out[sym] = s
            except Exception as exc:
                print(f"[WARN] US fallback failed for {sym}: {exc}", file=sys.stderr)

    return out


# ---------------------------------------------------------------------------
# Stage 1: Lightweight Piotroski F-Score (6-Point Gatekeeper for US Stocks)
# ---------------------------------------------------------------------------
def _pick_stmt_pair(
    df: Optional[pd.DataFrame], row_aliases: List[str]
) -> Tuple[Optional[float], Optional[float]]:
    """Return (latest_annual, prior_annual) numeric values for the first matching row alias."""
    if df is None or not isinstance(df, pd.DataFrame) or df.empty:
        return None, None
    idx_map = {str(k).strip().lower(): k for k in df.index}
    matched_key = None
    for alias in row_aliases:
        key_lower = alias.lower()
        if key_lower in idx_map:
            matched_key = idx_map[key_lower]
            break
    if matched_key is None:
        return None, None

    row = df.loc[matched_key]
    vals: List[float] = []
    for col in df.columns:
        v = row[col]
        if v is not None and pd.notna(v):
            try:
                fv = float(v)
                if math.isfinite(fv):
                    vals.append(fv)
            except (TypeError, ValueError):
                continue
        if len(vals) >= 2:
            break
    latest = vals[0] if len(vals) >= 1 else None
    prior = vals[1] if len(vals) >= 2 else None
    return latest, prior


def fetch_us_fundamentals(ticker: str) -> Dict[str, Any]:
    """Fetch info + lightweight F-Score inputs for a single US stock."""
    t = yf.Ticker(ticker)
    info: Dict[str, Any] = {}
    try:
        raw_info = t.info
        if isinstance(raw_info, dict):
            info = raw_info
    except Exception:
        info = {}

    try:
        inc = t.income_stmt
    except Exception:
        inc = None
    try:
        cf = t.cashflow
    except Exception:
        cf = None
    try:
        bs = t.balance_sheet
    except Exception:
        bs = None

    ni_cur, _ = _pick_stmt_pair(
        inc,
        ["Net Income", "Net Income Common Stockholders", "Net Income Continuous Operations"],
    )
    ocf_cur, _ = _pick_stmt_pair(
        cf,
        [
            "Operating Cash Flow",
            "Cash Flow From Continuing Operating Activities",
            "Total Cash From Operating Activities",
        ],
    )
    gp_cur, gp_prev = _pick_stmt_pair(inc, ["Gross Profit"])
    rev_cur, rev_prev = _pick_stmt_pair(inc, ["Total Revenue", "Operating Revenue"])
    debt_cur, debt_prev = _pick_stmt_pair(
        bs, ["Total Debt", "Long Term Debt", "Long Term Debt And Capital Lease Obligation"]
    )
    assets_cur, assets_prev = _pick_stmt_pair(bs, ["Total Assets"])
    shares_cur, shares_prev = _pick_stmt_pair(
        bs, ["Ordinary Shares Number", "Share Issued"]
    )

    # Info fallbacks when statement rows are unavailable
    if ocf_cur is None and isinstance(info.get("operatingCashflow"), (int, float)):
        ocf_cur = float(info["operatingCashflow"])
    if ni_cur is None and isinstance(info.get("netIncomeToCommon"), (int, float)):
        ni_cur = float(info["netIncomeToCommon"])

    forward_pe = engine_core._clean_float(info.get("forwardPE"), 2)
    trailing_pe = engine_core._clean_float(info.get("trailingPE"), 2)
    target_price = engine_core._clean_float(info.get("targetMeanPrice"), 2)
    debt_to_equity = engine_core._clean_float(info.get("debtToEquity"), 2)
    gross_margins_info = engine_core._clean_float(info.get("grossMargins"), 4)

    # Evaluate 6 lightweight F-Score criteria
    checks: Dict[str, Optional[bool]] = {}
    checks["net_income_positive"] = (ni_cur > 0.0) if ni_cur is not None else None
    checks["ocf_positive"] = (ocf_cur > 0.0) if ocf_cur is not None else None
    checks["ocf_gt_ni"] = (
        (ocf_cur > ni_cur) if (ocf_cur is not None and ni_cur is not None) else None
    )

    if (
        debt_cur is not None
        and assets_cur is not None
        and assets_cur > 0
    ):
        lev_cur = debt_cur / assets_cur
        if debt_prev is not None and assets_prev is not None and assets_prev > 0:
            lev_prev = debt_prev / assets_prev
            checks["leverage_ok"] = bool(lev_cur <= lev_prev + 0.01 or lev_cur <= 0.45)
        else:
            checks["leverage_ok"] = bool(lev_cur <= 0.45)
    elif debt_to_equity is not None:
        checks["leverage_ok"] = bool(debt_to_equity <= 100.0)
    else:
        checks["leverage_ok"] = None

    if gp_cur is not None and rev_cur is not None and rev_cur > 0:
        gm_cur = gp_cur / rev_cur
        if gp_prev is not None and rev_prev is not None and rev_prev > 0:
            gm_prev = gp_prev / rev_prev
            checks["gross_margin_ok"] = bool(gm_cur >= gm_prev - 0.015 or gm_cur >= 0.35)
        else:
            checks["gross_margin_ok"] = bool(gm_cur >= 0.35)
    elif gross_margins_info is not None:
        checks["gross_margin_ok"] = bool(gross_margins_info >= 0.35)
    else:
        checks["gross_margin_ok"] = None

    if shares_cur is not None and shares_prev is not None and shares_prev > 0:
        checks["no_dilution"] = bool(shares_cur <= shares_prev * 1.02)
    else:
        checks["no_dilution"] = None

    confirmed_count = sum(1 for v in checks.values() if v is not None)
    passed_count = sum(1 for v in checks.values() if v is True)
    failed_criteria = [k for k, v in checks.items() if v is False]

    return {
        "has_fundamentals": confirmed_count >= 3,
        "confirmed_count": confirmed_count,
        "f_score": passed_count,
        "f_score_max": 6,
        "checks": checks,
        "failed_criteria": failed_criteria,
        "forward_pe": forward_pe,
        "trailing_pe": trailing_pe,
        "target_price": target_price,
    }


# ---------------------------------------------------------------------------
# Stage 2: 100-Point Quantitative Scoring
# ---------------------------------------------------------------------------
CRITERIA_LABELS_KO: Dict[str, str] = {
    "net_income_positive": "순이익 흑자",
    "ocf_positive": "영업현금흐름 흑자",
    "ocf_gt_ni": "OCF > 순이익(이익의 질)",
    "leverage_ok": "부채비율 개선·저부채",
    "gross_margin_ok": "매출총이익률 유지",
    "no_dilution": "주식수 희석 없음",
}


def score_asset(
    series: pd.Series,
    asset_type: str,
    fundamentals: Optional[Dict[str, Any]],
    vix_now: Optional[float],
    vix_change_1d: Optional[float],
) -> Dict[str, Any]:
    latest = float(series.iloc[-1])
    prev = float(series.iloc[-2]) if len(series) >= 2 else latest
    change_1d_pct = ((latest / prev) - 1.0) * 100.0 if prev > 0 else 0.0

    win_52w = series.iloc[-min(len(series), config.HISTORY_1Y_DAYS) :]
    high_52w = float(win_52w.max())
    low_52w = float(win_52w.min())
    mdd_52w_pct = ((latest / high_52w) - 1.0) * 100.0 if high_52w > 0 else 0.0

    rsi_series = engine_core.compute_rsi_14(series, period=14)
    rsi_14 = float(rsi_series.iloc[-1]) if len(rsi_series) >= 14 and pd.notna(rsi_series.iloc[-1]) else 50.0

    sma_60 = float(series.iloc[-60:].mean()) if len(series) >= 60 else latest
    sma_200 = float(series.iloc[-200:].mean()) if len(series) >= 200 else sma_60
    disp_60_pct = ((latest / sma_60) - 1.0) * 100.0 if sma_60 > 0 else 0.0
    disp_200_pct = ((latest / sma_200) - 1.0) * 100.0 if sma_200 > 0 else 0.0

    # 20D Bollinger Band %B
    bb_win = series.iloc[-min(len(series), 20) :]
    bb_mid = float(bb_win.mean())
    bb_std = float(bb_win.std(ddof=1)) if len(bb_win) >= 2 else 0.0
    bb_lower = bb_mid - 2.0 * bb_std
    bb_upper = bb_mid + 2.0 * bb_std
    bb_pct_b = (
        (latest - bb_lower) / (bb_upper - bb_lower)
        if (bb_upper - bb_lower) > 0
        else 0.5
    )

    # 1) Drawdown & Oversold (40 pts)
    mdd_pts = min(18.0, max(0.0, (-mdd_52w_pct / 25.0) * 18.0))
    rsi_pts = min(12.0, max(0.0, ((65.0 - rsi_14) / 35.0) * 12.0))
    bb_pts = min(10.0, max(0.0, ((0.5 - bb_pct_b) / 0.5) * 10.0))
    drawdown_score = round(mdd_pts + rsi_pts + bb_pts, 1)

    # 2) Trend & Valuation (35 pts)
    forward_pe = fundamentals.get("forward_pe") if fundamentals else None
    trailing_pe = fundamentals.get("trailing_pe") if fundamentals else None
    target_price = fundamentals.get("target_price") if fundamentals else None
    target_upside_pct = (
        ((float(target_price) / latest) - 1.0) * 100.0
        if (target_price is not None and latest > 0)
        else None
    )
    per_discount_pct = (
        ((float(trailing_pe) - float(forward_pe)) / float(trailing_pe)) * 100.0
        if (
            trailing_pe is not None
            and forward_pe is not None
            and trailing_pe > 0
            and forward_pe > 0
        )
        else None
    )

    if asset_type == "US_STOCK":
        if -18.0 <= disp_200_pct <= -2.0:
            disp200_pts = 15.0 - abs(disp_200_pct + 10.0) * 0.25
        elif -2.0 < disp_200_pct <= 6.0:
            disp200_pts = 11.0 - (disp_200_pct + 2.0) * 0.4
        elif disp_200_pct < -18.0:
            disp200_pts = max(6.0, 12.0 + (disp_200_pct + 18.0) * 0.3)
        else:
            disp200_pts = max(1.0, 7.0 - (disp_200_pct - 6.0) * 0.35)

        if per_discount_pct is not None:
            if per_discount_pct >= 0:
                per_pts = 5.0 + min(5.0, (per_discount_pct / 25.0) * 5.0)
            else:
                per_pts = max(1.5, 5.0 + per_discount_pct * 0.15)
        else:
            per_pts = 5.0

        if target_upside_pct is not None:
            upside_pts = min(10.0, max(0.0, (target_upside_pct / 25.0) * 10.0))
        else:
            upside_pts = 4.0

        trend_val_score = round(
            min(35.0, max(0.0, disp200_pts + per_pts + upside_pts)), 1
        )
    else:
        if -15.0 <= disp_200_pct <= -2.0:
            disp200_pts = 20.0 - abs(disp_200_pct + 8.5) * 0.35
        elif -2.0 < disp_200_pct <= 6.0:
            disp200_pts = 14.0 - (disp_200_pct + 2.0) * 0.5
        elif disp_200_pct < -15.0:
            disp200_pts = max(8.0, 16.0 + (disp_200_pct + 15.0) * 0.35)
        else:
            disp200_pts = max(2.0, 9.0 - (disp_200_pct - 6.0) * 0.4)

        pos_52w = (
            (latest - low_52w) / (high_52w - low_52w)
            if (high_52w - low_52w) > 0
            else 0.5
        )
        range_pts = min(8.0, max(0.0, (1.0 - pos_52w) * 8.0))
        disp60_pts = min(7.0, max(0.0, (-disp_60_pct / 10.0) * 7.0)) if disp_60_pct < 0 else 2.5
        trend_val_score = round(
            min(35.0, max(0.0, disp200_pts + range_pts + disp60_pts)), 1
        )

    # 3) Volatility Calming Filter (25 pts - Moreira & Muir)
    daily_ret = series.pct_change().dropna()
    vol20_series = daily_ret.rolling(20).std(ddof=1) * math.sqrt(252) * 100.0
    vol60_series = daily_ret.rolling(60).std(ddof=1) * math.sqrt(252) * 100.0

    vol20_now = float(vol20_series.iloc[-1]) if pd.notna(vol20_series.iloc[-1]) else 20.0
    vol60_now = float(vol60_series.iloc[-1]) if pd.notna(vol60_series.iloc[-1]) else vol20_now
    vol20_5d_ago = (
        float(vol20_series.iloc[-6])
        if len(vol20_series) >= 6 and pd.notna(vol20_series.iloc[-6])
        else vol20_now
    )
    vol20_peak_60d = (
        float(vol20_series.iloc[-60:].max())
        if len(vol20_series.dropna()) >= 20
        else vol20_now
    )

    cooling = (vol20_now <= vol20_peak_60d * 0.90) and (vol20_now < vol20_5d_ago)
    spiking = (vol20_now > vol60_now * 1.20) and (vol20_now >= vol20_5d_ago)

    if cooling and mdd_52w_pct <= -5.0:
        drop_ratio = 1.0 - (vol20_now / max(vol20_peak_60d, 1e-6))
        vol_score = min(25.0, 19.0 + drop_ratio * 20.0)
        vol_state = "CALMING_AFTER_PULLBACK"
        vol_label = "변동성 고점 대비 진정"
    elif cooling:
        vol_score = 18.0
        vol_state = "COOLING"
        vol_label = "단기 변동성 둔화"
    elif spiking:
        vol_score = 5.0
        vol_state = "SPIKING"
        vol_label = "변동성 급등 경계"
    elif vol20_now <= vol60_now * 1.05:
        vol_score = 15.0
        vol_state = "STABLE"
        vol_label = "변동성 안정"
    else:
        vol_score = 10.0
        vol_state = "ELEVATED"
        vol_label = "변동성 다소 확대"

    if vix_now is not None and vix_now >= 30.0 and (vix_change_1d or 0.0) > 0.0:
        vol_score = min(vol_score, 12.0)

    vol_calm_score = round(min(25.0, max(0.0, vol_score)), 1)
    total_score = round(min(100.0, max(0.0, drawdown_score + trend_val_score + vol_calm_score)), 1)

    # Concise reason tags (3-4 tags)
    tags: List[str] = []
    if mdd_52w_pct <= -5.0:
        tags.append(f"52주 고점 대비 {mdd_52w_pct:.1f}%")
    if rsi_14 <= 40.0:
        tags.append(f"RSI(14) {rsi_14:.0f} 과매도")
    if bb_pct_b <= 0.15:
        tags.append("볼린저 하단 이탈")
    if disp_200_pct < 0.0:
        tags.append(f"200일선 이격 {disp_200_pct:.1f}%")
    if per_discount_pct is not None and per_discount_pct >= 10.0:
        tags.append(f"Forward PER {per_discount_pct:.0f}% 할인")
    if target_upside_pct is not None and target_upside_pct >= 12.0:
        tags.append(f"목표주가 여력 +{target_upside_pct:.0f}%")
    tags.append(vol_label)
    if len(tags) < 3:
        tags.append(f"52주 고점 대비 {mdd_52w_pct:.1f}%")
    tags = tags[:4]

    # Clear structured Korean rationale for each score bucket + 1-sentence summary
    dd_reason = (
        f"52주 고점 대비 {mdd_52w_pct:.1f}%, RSI(14) {rsi_14:.1f}, 볼린저 %B {bb_pct_b:.2f}"
        + (" (하단권 과매도)" if (rsi_14 <= 40.0 or bb_pct_b <= 0.15) else "")
    )
    if asset_type == "US_STOCK":
        val_parts = [f"200일선 이격 {disp_200_pct:+.1f}%"]
        if per_discount_pct is not None:
            val_parts.append(
                f"Forward PER {trailing_pe}→{forward_pe} ({per_discount_pct:+.1f}% 할인)"
            )
        if target_upside_pct is not None:
            val_parts.append(f"목표주가 여력 {target_upside_pct:+.1f}%")
        tv_reason = " · ".join(val_parts)
    else:
        tv_reason = (
            f"200일선 이격 {disp_200_pct:+.1f}% · 60일선 이격 {disp_60_pct:+.1f}% · "
            f"52주 저~고점 내 위치 {((latest - low_52w) / (high_52w - low_52w) * 100.0 if (high_52w - low_52w) > 0 else 50.0):.0f}%"
        )

    vol_reason = (
        f"{vol_label} — 20일 연변동성 {vol20_now:.1f}% (60일 평균 {vol60_now:.1f}% · 60일 고점 {vol20_peak_60d:.1f}%)"
    )
    if asset_type == "US_STOCK" and target_upside_pct is not None and target_upside_pct >= 10.0:
        summary_reason = (
            f"고점 대비 {mdd_52w_pct:.1f}% 조정·목표주가 여력 +{target_upside_pct:.0f}% 구간이며, 현재 '{vol_label}' 상태입니다."
        )
    elif rsi_14 <= 40.0 or bb_pct_b <= 0.15:
        summary_reason = (
            f"고점 대비 {mdd_52w_pct:.1f}% 하락으로 단기 과매도(RSI {rsi_14:.0f}) 신호가 켜졌으며, 현재 '{vol_label}' 상태입니다."
        )
    else:
        summary_reason = (
            f"고점 대비 {mdd_52w_pct:.1f}% · 200일선 이격 {disp_200_pct:+.1f}% 구간이며, 현재 '{vol_label}' 상태입니다."
        )

    # Lightweight 1-year chart series (~85 points, every 3rd trading day + latest point)
    ndig = 2 if asset_type == "US_STOCK" else 0
    pos_52w_pct = (
        max(0.0, min(100.0, ((latest - low_52w) / (high_52w - low_52w)) * 100.0))
        if (high_52w - low_52w) > 0
        else 50.0
    )
    macd_info = engine_core.compute_macd(series)
    sma60_s = series.rolling(60).mean()
    sma200_s = series.rolling(200).mean()
    bb_low_s = series.rolling(20).mean() - 2.0 * series.rolling(20).std(ddof=1)
    tail_len = min(len(series), config.HISTORY_1Y_DAYS)
    start_pos = len(series) - tail_len
    sample_positions = list(range(start_pos, len(series), 3))
    if sample_positions[-1] != len(series) - 1:
        sample_positions.append(len(series) - 1)

    chart_1y: List[Dict[str, Any]] = []
    for pos in sample_positions:
        chart_1y.append(
            {
                "date": pd.Timestamp(series.index[pos]).strftime("%Y-%m-%d"),
                "close": engine_core._clean_float(series.iloc[pos], ndig),
                "sma60": engine_core._clean_float(sma60_s.iloc[pos], ndig),
                "sma200": engine_core._clean_float(sma200_s.iloc[pos], ndig),
                "bb_lower": engine_core._clean_float(bb_low_s.iloc[pos], ndig),
            }
        )

    return {
        "as_of_date": pd.Timestamp(series.index[-1]).strftime("%Y-%m-%d"),
        "close": engine_core._clean_float(latest, ndig),
        "change_1d_pct": engine_core._clean_float(change_1d_pct, 2),
        "high_52w": engine_core._clean_float(high_52w, ndig),
        "low_52w": engine_core._clean_float(low_52w, ndig),
        "pos_52w_pct": engine_core._clean_float(pos_52w_pct, 1),
        "mdd_52w_pct": engine_core._clean_float(mdd_52w_pct, 2),
        "rsi_14": engine_core._clean_float(rsi_14, 1),
        "macd": macd_info,
        "bb_pct_b": engine_core._clean_float(bb_pct_b, 2),
        "disparity_60_pct": engine_core._clean_float(disp_60_pct, 2),
        "disparity_200_pct": engine_core._clean_float(disp_200_pct, 2),
        "vol_20d_ann_pct": engine_core._clean_float(vol20_now, 2),
        "vol_60d_ann_pct": engine_core._clean_float(vol60_now, 2),
        "vol_20d_peak_60d_pct": engine_core._clean_float(vol20_peak_60d, 2),
        "vol_state": vol_state,
        "forward_pe": forward_pe,
        "trailing_pe": trailing_pe,
        "per_discount_pct": engine_core._clean_float(per_discount_pct, 1),
        "target_price": target_price,
        "target_upside_pct": engine_core._clean_float(target_upside_pct, 1),
        "score_breakdown": {
            "drawdown_oversold": drawdown_score,
            "trend_valuation": trend_val_score,
            "volatility_calming": vol_calm_score,
        },
        "score_reasons": {
            "drawdown_oversold": dd_reason,
            "trend_valuation": tv_reason,
            "volatility_calming": vol_reason,
        },
        "summary_reason": summary_reason,
        "total_score": total_score,
        "reason_tags": tags,
        "chart_1y": chart_1y,
    }


# ---------------------------------------------------------------------------
# Stage 3 (Optional): Lightweight Gemini AI Briefing for Top 1-2 Strong Picks
# ---------------------------------------------------------------------------
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"


def fetch_recent_news_headlines(
    ticker: str,
    asset_type: str,
    max_items: int = 5,
    asset_name: str = "",
    category: str = "",
) -> List[str]:
    """Fetch up to `max_items` recent news titles via yfinance; KR ETF falls back to Google News RSS."""
    yf_symbol = ticker if asset_type == "US_STOCK" else f"{ticker}.KS"
    headlines: List[str] = []
    seen = set()
    try:
        raw_news = yf.Ticker(yf_symbol).news or []
        for item in raw_news:
            if not isinstance(item, dict):
                continue
            title = item.get("title")
            if not title and isinstance(item.get("content"), dict):
                title = item["content"].get("title")
            if not isinstance(title, str):
                continue
            clean = " ".join(title.split()).strip()
            if clean and clean not in seen:
                seen.add(clean)
                headlines.append(clean)
            if len(headlines) >= max_items:
                break
    except Exception as exc:
        print(f"[WARN] News fetch skipped for {yf_symbol}: {exc}", file=sys.stderr)

    # Fallback: Google News Korean RSS for domestic ETFs when Yahoo Finance has no headlines
    if asset_type != "US_STOCK" and len(headlines) == 0:
        try:
            import engine_news  # noqa: E402

            kw = engine_news._clean_kr_etf_keyword(asset_name or ticker, category)
            rss_items = engine_news.fetch_google_news_rss(
                f"{kw} when:7d", max_items=max_items
            )
            for r in rss_items:
                clean = " ".join(str(r.get("title") or "").split()).strip()
                if clean and clean not in seen:
                    seen.add(clean)
                    headlines.append(clean)
                if len(headlines) >= max_items:
                    break
        except Exception as exc:
            print(f"[WARN] KR RSS fallback skipped for {ticker}: {exc}", file=sys.stderr)
    return headlines


def _parse_gemini_json(text: str) -> Optional[Dict[str, Any]]:
    """Strip optional markdown fences, parse JSON, and validate briefing schema."""
    if not isinstance(text, str):
        return None
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    cleaned = cleaned.strip()
    if not cleaned:
        return None
    try:
        parsed = json.loads(cleaned)
    except Exception:
        return None
    if not isinstance(parsed, dict):
        return None

    news_summary = parsed.get("news_summary")
    bull_points = parsed.get("bull_points")
    bear_points = parsed.get("bear_points")

    if not isinstance(news_summary, str) or not news_summary.strip():
        return None
    if not isinstance(bull_points, list) or not isinstance(bear_points, list):
        return None

    bull_clean = [str(x).strip() for x in bull_points if isinstance(x, str) and str(x).strip()][:2]
    bear_clean = [str(x).strip() for x in bear_points if isinstance(x, str) and str(x).strip()][:2]
    if not (1 <= len(bull_clean) <= 2) or not (1 <= len(bear_clean) <= 2):
        return None

    return {
        "news_summary": news_summary.strip(),
        "bull_points": bull_clean,
        "bear_points": bear_clean,
    }


def generate_gemini_briefing(
    entry: Dict[str, Any], api_key: str, model: str, now_date: str
) -> Optional[Dict[str, Any]]:
    """Call Gemini REST API once for a top radar pick. Never puts API key in URL or logs."""
    ticker = entry.get("ticker", "")
    asset_type = entry.get("asset_type", "US_STOCK")
    headlines = fetch_recent_news_headlines(
        ticker,
        asset_type,
        max_items=5,
        asset_name=str(entry.get("name", "")),
        category=str(entry.get("category", "")),
    )
    headline_block = (
        "\n".join(f"- {h}" for h in headlines)
        if headlines
        else "- (최근 수집된 영문/국문 헤드라인 없음 — 정량 지표 중심으로 객관적 해석)"
    )

    f_text = (
        "ETF (재무 과락 면제)"
        if entry.get("f_score_exempt")
        else f"{entry.get('f_score')}/{entry.get('f_score_max', 6)}"
    )
    sr = entry.get("score_reasons", {}) or {}
    prompt = (
        "당신은 보수적인 장기 분할매수 퀀트 투자 리서치 비서입니다.\n"
        "아래 정량 지표와 최신 뉴스 헤드라인을 근거로, 개인 투자자가 10초 안에 이해할 수 있는 "
        "한국어 JSON 브리핑만 출력하세요. 과장된 매수 권유나 확정적 수익 표현은 절대 금지합니다.\n\n"
        f"[종목 정보]\n"
        f"- 티커/이름: {ticker} / {entry.get('name', '')} ({entry.get('category', '')})\n"
        f"- 레이더 총점: {entry.get('total_score')}/100\n"
        f"- 52주 고점 대비 낙폭: {entry.get('mdd_52w_pct')}%\n"
        f"- RSI(14): {entry.get('rsi_14')} | 200일선 이격도: {entry.get('disparity_200_pct')}%\n"
        f"- F-Score: {f_text}\n"
        f"- 정량 한 줄 요약: {entry.get('summary_reason', '')}\n"
        f"- 세부 근거: {sr.get('drawdown_oversold', '')} / {sr.get('trend_valuation', '')} / {sr.get('volatility_calming', '')}\n\n"
        f"[최근 뉴스 헤드라인]\n{headline_block}\n\n"
        "반드시 아래 JSON 스키마로만 응답하세요:\n"
        '{\n'
        '  "news_summary": "최근 이슈/조정 원인을 2~3문장으로 간결하게 한국어 요약",\n'
        '  "bull_points": ["매수 찬성(Bull) 핵심 논거 1줄", "매수 찬성(Bull) 핵심 논거 1줄"],\n'
        '  "bear_points": ["주의할 리스크(Bear) 1줄", "주의할 리스크(Bear) 1줄"]\n'
        '}'
    )

    candidates_models = [model]
    for fb in ("gemini-helium", "gemini-4-hydrogen", "gemini-flash-lite-latest", "gemini-3.5-flash-lite"):
        if fb not in candidates_models:
            candidates_models.append(fb)

    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
    }
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.3,
            "maxOutputTokens": 2048,
        },
    }

    for active_model in candidates_models:
        url = f"{GEMINI_API_BASE}/{active_model}:generateContent"
        try:
            resp = requests.post(url, headers=headers, json=body, timeout=40)
            if resp.status_code in (404, 429, 500, 502, 503, 504):
                print(
                    f"[WARN] Gemini model {active_model} returned HTTP {resp.status_code} for {ticker}; trying fallback",
                    file=sys.stderr,
                )
                continue
            if resp.status_code != 200:
                print(
                    f"[WARN] Gemini briefing HTTP {resp.status_code} ({active_model}) for {ticker}",
                    file=sys.stderr,
                )
                return None
            data = resp.json()
            candidates = data.get("candidates") or []
            if not candidates:
                continue
            parts = candidates[0].get("content", {}).get("parts") or []
            raw_text = "".join(
                str(p.get("text", ""))
                for p in parts
                if isinstance(p, dict) and not p.get("thought")
            )
            parsed = _parse_gemini_json(raw_text)
            if not parsed:
                print(f"[WARN] Gemini JSON parse failed ({active_model}) for {ticker}", file=sys.stderr)
                continue
            return {
                "model": active_model,
                "generated_date": now_date,
                "headlines_used": len(headlines),
                "news_summary": parsed["news_summary"],
                "bull_points": parsed["bull_points"],
                "bear_points": parsed["bear_points"],
            }
        except requests.exceptions.RequestException as exc:
            print(
                f"[WARN] Gemini briefing error ({active_model}) for {ticker}: {type(exc).__name__}; trying fallback",
                file=sys.stderr,
            )
            continue
        except Exception as exc:
            print(
                f"[WARN] Gemini briefing error ({active_model}) for {ticker}: {type(exc).__name__}",
                file=sys.stderr,
            )
            return None
    return None


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------
def build_radar_signals() -> Dict[str, Any]:
    now_kst = datetime.now(KST)
    end_date = date.today() + timedelta(days=1)
    start_date = date.today() - timedelta(days=config.FETCH_CALENDAR_DAYS)
    start_str = start_date.strftime("%Y-%m-%d")
    end_str = end_date.strftime("%Y-%m-%d")

    core_market = _load_json_safe(config.CORE_MARKET_JSON)
    prev_cache = _load_json_safe(config.RADAR_SIGNALS_JSON)
    cached_by_ticker = _index_cached_radar(prev_cache)

    regime_flags = core_market.get("regime_flags", {})
    credit_ind = core_market.get("leading_indicators", {}).get("credit_risk", {})
    vix_info = core_market.get("macro", {}).get("^VIX", {})

    credit_crunch_alert = bool(regime_flags.get("credit_crunch_alert", False))
    vix_now = vix_info.get("value")
    vix_change_1d = vix_info.get("change_1d_pct")

    us_list = config.RADAR_UNIVERSE["US_BLUECHIPS"]
    kr_list = config.RADAR_UNIVERSE["KR_GLOBAL_SECTOR_ETFS"]
    acwx_meta = config.RADAR_UNIVERSE["GLOBAL_EX_US_BENCHMARK"]

    # 1. Batch fetch US price series + ACWX
    us_symbols = [item["ticker"] for item in us_list] + [acwx_meta["ticker"]]
    us_series_map = fetch_us_batch_series(us_symbols, start_str, end_str)

    # 2. Fetch KR sector/global ETFs concurrently
    kr_series_map: Dict[str, Tuple[pd.Series, str]] = {}
    with ThreadPoolExecutor(max_workers=5) as pool:
        future_map = {
            pool.submit(engine_core.fetch_kr_etf_series, item["ticker"], start_str, end_str): item["ticker"]
            for item in kr_list
        }
        for fut in as_completed(future_map):
            sym = future_map[fut]
            try:
                kr_series_map[sym] = fut.result()
            except Exception as exc:
                print(f"[WARN] KR radar ETF fetch failed for {sym}: {exc}", file=sys.stderr)

    # 3. Fetch US fundamentals concurrently (conservative pool size for 40 US stocks)
    us_fundamentals_map: Dict[str, Dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        future_map = {
            pool.submit(fetch_us_fundamentals, item["ticker"]): item["ticker"]
            for item in us_list
        }
        for fut in as_completed(future_map):
            sym = future_map[fut]
            try:
                us_fundamentals_map[sym] = fut.result()
            except Exception as exc:
                print(f"[WARN] Fundamental fetch failed for {sym}: {exc}", file=sys.stderr)

    # 4. Score all US bluechips
    strong_opportunities: List[Dict[str, Any]] = []
    watchlist_candidates: List[Dict[str, Any]] = []
    earnings_watch: List[Dict[str, Any]] = []

    for meta in us_list:
        ticker = meta["ticker"]
        series = us_series_map.get(ticker)
        fund = us_fundamentals_map.get(ticker, {"has_fundamentals": False})

        # Cache fallback if fundamentals failed completely
        fundamental_stale = False
        if not fund.get("has_fundamentals") and ticker in cached_by_ticker:
            prev_item = cached_by_ticker[ticker]
            if prev_item.get("f_score") is not None:
                fund = {
                    "has_fundamentals": True,
                    "confirmed_count": 6,
                    "f_score": prev_item["f_score"],
                    "f_score_max": 6,
                    "checks": prev_item.get("f_score_checks", {}),
                    "failed_criteria": prev_item.get("failed_criteria", []),
                    "forward_pe": prev_item.get("forward_pe"),
                    "trailing_pe": prev_item.get("trailing_pe"),
                    "target_price": prev_item.get("target_price"),
                }
                fundamental_stale = True

        if series is None or series.empty:
            if ticker in cached_by_ticker:
                cached_item = dict(cached_by_ticker[ticker])
                cached_item["stale"] = True
                if not cached_item.get("passed_fundamental", True):
                    earnings_watch.append(cached_item)
                elif cached_item.get("total_score", 0) >= 75:
                    strong_opportunities.append(cached_item)
                else:
                    watchlist_candidates.append(cached_item)
            continue

        scored = score_asset(series, "US_STOCK", fund, vix_now, vix_change_1d)
        f_score = int(fund.get("f_score", 0))
        passed_fundamental = bool(f_score >= 4) if fund.get("has_fundamentals") else False
        failed_ko = [
            CRITERIA_LABELS_KO.get(k, k) for k in fund.get("failed_criteria", [])
        ]
        f_checks = fund.get("checks", {})
        f_score_items = [
            {"key": k, "label": label, "passed": f_checks.get(k)}
            for k, label in CRITERIA_LABELS_KO.items()
        ]

        entry = {
            "ticker": ticker,
            "name": meta["name"],
            "category": meta["sector"],
            "asset_type": "US_STOCK",
            "currency": "USD",
            "f_score": f_score,
            "f_score_max": 6,
            "f_score_exempt": False,
            "f_score_checks": f_checks,
            "f_score_items": f_score_items,
            "failed_criteria": fund.get("failed_criteria", []),
            "failed_criteria_ko": failed_ko,
            "passed_fundamental": passed_fundamental,
            "fundamental_stale": fundamental_stale,
            "stale": False,
            **scored,
        }

        if not passed_fundamental:
            earnings_watch.append(entry)
        elif entry["total_score"] >= 75.0:
            strong_opportunities.append(entry)
        else:
            watchlist_candidates.append(entry)

    # 5. Score all KR Global / Sector ETFs (F-Score exempt)
    for meta in kr_list:
        ticker = meta["ticker"]
        pair = kr_series_map.get(ticker)
        if pair is None:
            if ticker in cached_by_ticker:
                cached_item = dict(cached_by_ticker[ticker])
                cached_item["stale"] = True
                if cached_item.get("total_score", 0) >= 75:
                    strong_opportunities.append(cached_item)
                else:
                    watchlist_candidates.append(cached_item)
            continue

        series, data_source = pair
        scored = score_asset(series, "KR_ETF", None, vix_now, vix_change_1d)
        entry = {
            "ticker": ticker,
            "name": meta["name"],
            "category": meta["category"],
            "asset_type": "KR_ETF",
            "currency": "KRW",
            "data_source": data_source,
            "f_score": None,
            "f_score_max": None,
            "f_score_exempt": True,
            "passed_fundamental": True,
            "stale": False,
            **scored,
        }
        if entry["total_score"] >= 75.0:
            strong_opportunities.append(entry)
        else:
            watchlist_candidates.append(entry)

    # Sort descending by total_score
    strong_opportunities.sort(key=lambda x: x.get("total_score", 0), reverse=True)
    watchlist_candidates.sort(key=lambda x: x.get("total_score", 0), reverse=True)
    earnings_watch.sort(key=lambda x: x.get("f_score", 0))

    # Optional Stage 3: Ultra-lightweight Gemini AI Briefing (top 2 strong picks only)
    today_kst_str = now_kst.strftime("%Y-%m-%d")
    gemini_api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    gemini_model = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
    briefings_generated = 0

    for idx, entry in enumerate(strong_opportunities):
        if idx >= 2:
            entry["ai_briefing"] = None
            continue
        prev_item = cached_by_ticker.get(entry["ticker"]) or {}
        prev_brief = prev_item.get("ai_briefing")
        same_model_ok = (
            isinstance(prev_brief, dict)
            and prev_brief.get("generated_date") == today_kst_str
            and prev_brief.get("news_summary")
            and prev_brief.get("model") in (gemini_model, "gemini-4-hydrogen")
        )
        if same_model_ok:
            entry["ai_briefing"] = prev_brief
            briefings_generated += 1
        elif gemini_api_key:
            brief = generate_gemini_briefing(
                entry, gemini_api_key, gemini_model, today_kst_str
            )
            entry["ai_briefing"] = brief
            if brief is not None:
                briefings_generated += 1
        else:
            entry["ai_briefing"] = None

    # ACWX Global ex-US comparison benchmark
    acwx_summary: Optional[Dict[str, Any]] = None
    if acwx_meta["ticker"] in us_series_map:
        acwx_scored = score_asset(
            us_series_map[acwx_meta["ticker"]], "KR_ETF", None, vix_now, vix_change_1d
        )
        acwx_summary = {
            "ticker": acwx_meta["ticker"],
            "name": acwx_meta["name"],
            "close": engine_core._clean_float(float(us_series_map[acwx_meta["ticker"]].iloc[-1]), 2),
            "mdd_52w_pct": acwx_scored["mdd_52w_pct"],
            "disparity_200_pct": acwx_scored["disparity_200_pct"],
            "as_of_date": acwx_scored["as_of_date"],
        }

    c_plan_allowed = bool((not credit_crunch_alert) and len(strong_opportunities) > 0)
    if credit_crunch_alert:
        c_plan_warning = (
            "HYG/IEF 신용경색 경보 발동 중 — 개별주·섹터 공격 진입(C안)을 제한하고 B안(정량 틸팅)을 권장합니다."
        )
    elif len(strong_opportunities) == 0:
        c_plan_warning = "현재 75점 이상 강력 기회 종목이 없어 억지 추천을 차단했습니다(B안 권장)."
    else:
        c_plan_warning = None

    total_scanned = (
        len(strong_opportunities) + len(watchlist_candidates) + len(earnings_watch)
    )

    payload = {
        "schema_version": "1.0",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "summary": {
            "total_scanned": total_scanned,
            "strong_count": len(strong_opportunities),
            "watchlist_count": len(watchlist_candidates),
            "earnings_watch_count": len(earnings_watch),
        },
        "macro_context": {
            "credit_crunch_alert": credit_crunch_alert,
            "credit_badge": credit_ind.get("badge", "신용 안정"),
            "vix": vix_now,
            "acwx": acwx_summary,
            "c_plan_allowed": c_plan_allowed,
            "c_plan_warning": c_plan_warning,
        },
        "ai_context": {
            "enabled": bool(gemini_api_key),
            "model": gemini_model,
            "briefings_generated": briefings_generated,
        },
        "strong_opportunities": strong_opportunities,
        "watchlist_candidates": watchlist_candidates,
        "earnings_watch": earnings_watch,
    }
    return engine_core._sanitize_for_json(payload)


def main() -> int:
    config.DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
    payload = build_radar_signals()

    with config.RADAR_SIGNALS_JSON.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, allow_nan=False)

    size_kb = config.RADAR_SIGNALS_JSON.stat().st_size / 1024.0
    s = payload["summary"]
    mc = payload["macro_context"]
    print(f"[OK] Wrote {config.RADAR_SIGNALS_JSON} ({size_kb:.1f} KB)")
    print(
        f"Scanned: {s['total_scanned']} | Strong(>=75): {s['strong_count']} | "
        f"Watchlist: {s['watchlist_count']} | Earnings Watch(<4/6): {s['earnings_watch_count']}"
    )
    print(
        f"Credit Crunch Alert: {mc['credit_crunch_alert']} ({mc['credit_badge']}) | "
        f"C-Plan Allowed: {mc['c_plan_allowed']}"
    )
    if payload["strong_opportunities"]:
        print("-" * 78)
        for item in payload["strong_opportunities"][:8]:
            print(
                f"  [{item['total_score']:>5.1f}] {item['ticker']:<8} {item['name']:<24} | "
                f"F:{item['f_score'] if item['f_score'] is not None else 'ETF'} | "
                f"MDD {item['mdd_52w_pct']}% | {', '.join(item['reason_tags'])}"
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
