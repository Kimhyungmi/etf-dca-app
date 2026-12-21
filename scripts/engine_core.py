"""Engine 1: Core 5 ETFs, US/Global Proxies, FX Double-Discount, KRX Gold Premium,
Macro Series, 4 Leading Indicators, 13612W Momentum, and 4-Level Buy Signals.

Outputs `docs/data/core_market.json`.
"""

from __future__ import annotations

import io
import json
import math
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import FinanceDataReader as fdr
import numpy as np
import pandas as pd
import requests
import yfinance as yf

# Support running either `python scripts/engine_core.py` or `python -m scripts.engine_core`
SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

KST = timezone(timedelta(hours=9))


# ---------------------------------------------------------------------------
# Formatting & Sanitization Helpers
# ---------------------------------------------------------------------------
def _clean_float(value: Any, ndigits: int = 4) -> Optional[float]:
    if value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return round(num, ndigits)


def _clean_int_or_float(value: Any, ndigits: int = 2) -> Optional[float]:
    cleaned = _clean_float(value, ndigits=ndigits)
    if cleaned is None:
        return None
    return cleaned


def _sanitize_for_json(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {str(k): _sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_sanitize_for_json(v) for v in obj]
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, (np.floating, float)):
        val = float(obj)
        return val if math.isfinite(val) else None
    if isinstance(obj, (np.bool_, bool)):
        return bool(obj)
    if pd.isna(obj) if not isinstance(obj, (str, bytes)) else False:
        return None
    return obj


def _series_to_history(
    series: pd.Series, days: int = config.HISTORY_1Y_DAYS, ndigits: int = 2
) -> List[Dict[str, Any]]:
    if series is None or series.empty:
        return []
    sub = series.dropna().iloc[-days:]
    records: List[Dict[str, Any]] = []
    for idx, val in sub.items():
        cleaned = _clean_float(val, ndigits=ndigits)
        if cleaned is None:
            continue
        dt_str = pd.Timestamp(idx).strftime("%Y-%m-%d")
        records.append({"date": dt_str, "close": cleaned})
    return records


def _load_existing_cache(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        print(f"[WARN] Failed to read existing cache {path}: {exc}", file=sys.stderr)
        return {}


# ---------------------------------------------------------------------------
# Data Fetching & Normalization
# ---------------------------------------------------------------------------
def _normalize_close_series(raw_close: Any) -> pd.Series:
    if raw_close is None:
        return pd.Series(dtype="float64")
    if isinstance(raw_close, pd.DataFrame):
        if raw_close.empty:
            return pd.Series(dtype="float64")
        series = raw_close.iloc[:, 0]
    else:
        series = raw_close

    series = pd.to_numeric(series, errors="coerce").dropna()
    if series.empty:
        return pd.Series(dtype="float64")

    idx = pd.to_datetime(series.index, errors="coerce")
    valid_mask = ~idx.isna()
    series = series[valid_mask]
    idx = idx[valid_mask]
    if getattr(idx, "tz", None) is not None:
        idx = idx.tz_localize(None)
    series.index = idx.normalize()
    series = series[~series.index.duplicated(keep="last")].sort_index()
    return series.astype("float64")


def _extract_close_column(df: pd.DataFrame) -> pd.Series:
    if df is None or df.empty:
        return pd.Series(dtype="float64")
    if isinstance(df.columns, pd.MultiIndex):
        level0 = df.columns.get_level_values(0)
        if "Close" in level0:
            return _normalize_close_series(df["Close"])
        if "Adj Close" in level0:
            return _normalize_close_series(df["Adj Close"])
        return _normalize_close_series(df.iloc[:, 0])
    if "Close" in df.columns:
        return _normalize_close_series(df["Close"])
    if "Adj Close" in df.columns:
        return _normalize_close_series(df["Adj Close"])
    return _normalize_close_series(df.iloc[:, 0])


def fetch_yf_series(
    symbol: str, start_str: str, end_str: str, alt_symbol: Optional[str] = None
) -> Tuple[pd.Series, str]:
    """Fetch adjusted close series via yfinance (auto_adjust=True)."""
    candidates = [symbol] + ([alt_symbol] if alt_symbol else [])
    last_err: Optional[Exception] = None
    for candidate in candidates:
        try:
            df = yf.download(
                candidate,
                start=start_str,
                end=end_str,
                auto_adjust=True,
                progress=False,
                threads=False,
            )
            series = _extract_close_column(df)
            if not series.empty:
                return series, candidate
        except Exception as exc:
            last_err = exc
    raise RuntimeError(
        f"Failed to fetch yfinance series for {candidates}: {last_err}"
    )


def fetch_kr_etf_series(
    ticker: str, start_str: str, end_str: str
) -> Tuple[pd.Series, str]:
    """Fetch domestic KRX ETF series via FinanceDataReader with Naver/yfinance fallbacks."""
    attempts: List[Tuple[str, Any]] = [
        ("FDR", lambda: fdr.DataReader(ticker, start_str, end_str)),
        ("FDR_NAVER", lambda: fdr.DataReader(f"NAVER:{ticker}", start_str, end_str)),
        (
            "YFINANCE",
            lambda: yf.download(
                f"{ticker}.KS",
                start=start_str,
                end=end_str,
                auto_adjust=True,
                progress=False,
                threads=False,
            ),
        ),
    ]
    errors: List[str] = []
    for source_name, loader in attempts:
        try:
            df = loader()
            series = _extract_close_column(df)
            if not series.empty:
                return series, source_name
            errors.append(f"{source_name}: empty")
        except Exception as exc:
            errors.append(f"{source_name}: {exc}")

    raise RuntimeError(
        f"Failed to fetch domestic ETF {ticker} ({'; '.join(errors)})"
    )


def _extract_ohlc_df(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return pd.DataFrame(columns=["High", "Low", "Close"])
    if isinstance(df.columns, pd.MultiIndex):
        lvl0 = df.columns.get_level_values(0)
        close_col = _normalize_close_series(df["Close"]) if "Close" in lvl0 else _normalize_close_series(df.iloc[:, 0])
        high_col = _normalize_close_series(df["High"]) if "High" in lvl0 else close_col
        low_col = _normalize_close_series(df["Low"]) if "Low" in lvl0 else close_col
    else:
        close_col = _extract_close_column(df)
        high_col = _normalize_close_series(df["High"]) if "High" in df.columns else close_col
        low_col = _normalize_close_series(df["Low"]) if "Low" in df.columns else close_col
    out = pd.DataFrame({"High": high_col, "Low": low_col, "Close": close_col}).dropna(subset=["Close"])
    out["High"] = out["High"].fillna(out["Close"])
    out["Low"] = out["Low"].fillna(out["Close"])
    return out.sort_index()


def fetch_kr_etf_ohlc(
    ticker: str, start_str: str, end_str: str
) -> Tuple[pd.DataFrame, str]:
    """Fetch domestic KRX ETF OHLC (High/Low/Close) with Naver/yfinance fallbacks."""
    attempts: List[Tuple[str, Any]] = [
        ("FDR", lambda: fdr.DataReader(ticker, start_str, end_str)),
        ("FDR_NAVER", lambda: fdr.DataReader(f"NAVER:{ticker}", start_str, end_str)),
        (
            "YFINANCE",
            lambda: yf.download(
                f"{ticker}.KS",
                start=start_str,
                end=end_str,
                auto_adjust=True,
                progress=False,
                threads=False,
            ),
        ),
    ]
    errors: List[str] = []
    for source_name, loader in attempts:
        try:
            df = loader()
            ohlc = _extract_ohlc_df(df)
            if not ohlc.empty:
                return ohlc, source_name
            errors.append(f"{source_name}: empty")
        except Exception as exc:
            errors.append(f"{source_name}: {exc}")

    raise RuntimeError(
        f"Failed to fetch domestic ETF OHLC {ticker} ({'; '.join(errors)})"
    )


def _round_krx_tick(price: Any) -> Optional[float]:
    if price is None:
        return None
    try:
        p = float(price)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(p) or p <= 0:
        return None
    if p >= 2000:
        return float(round(p / 5.0) * 5.0)
    return float(round(p))


# ---------------------------------------------------------------------------
# Quantitative Calculations
# ---------------------------------------------------------------------------
def compute_rsi_14(series: pd.Series, period: int = 14) -> pd.Series:
    delta = series.diff()
    gain = delta.clip(lower=0.0)
    loss = -delta.clip(upper=0.0)
    avg_gain = gain.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    rsi = 100.0 - (100.0 / (1.0 + rs))
    # Handle zero-loss (all gains) cleanly
    rsi = rsi.where(avg_loss != 0.0, 100.0)
    rsi = rsi.where(~((avg_gain == 0.0) & (avg_loss == 0.0)), 50.0)
    return rsi


def compute_macd(
    series: pd.Series, fast: int = 12, slow: int = 26, signal: int = 9
) -> Dict[str, Any]:
    """Compute TradingView-style MACD(12, 26, 9) summary."""
    if series is None or len(series) < slow + signal:
        return {
            "macd": None,
            "signal": None,
            "histogram": None,
            "prev_histogram": None,
            "turning_up": None,
            "state": "UNKNOWN",
            "label": "MACD 데이터 부족",
        }
    ema_fast = series.ewm(span=fast, adjust=False).mean()
    ema_slow = series.ewm(span=slow, adjust=False).mean()
    macd_line = ema_fast - ema_slow
    signal_line = macd_line.ewm(span=signal, adjust=False).mean()
    hist = macd_line - signal_line

    m_now = float(macd_line.iloc[-1])
    s_now = float(signal_line.iloc[-1])
    h_now = float(hist.iloc[-1])
    h_prev = float(hist.iloc[-2])
    turning_up = bool(h_now > h_prev)

    if h_prev <= 0.0 and h_now > 0.0:
        state = "BULLISH_CROSS"
        label = "MACD 골든크로스"
    elif h_now < 0.0 and turning_up:
        state = "REBOUND_TURN"
        label = "MACD 반등 전환"
    elif h_now >= 0.0:
        state = "BULLISH"
        label = "MACD 상승 우세"
    else:
        state = "BEARISH"
        label = "MACD 하락 우세"

    return {
        "macd": _clean_float(m_now, 3),
        "signal": _clean_float(s_now, 3),
        "histogram": _clean_float(h_now, 3),
        "prev_histogram": _clean_float(h_prev, 3),
        "turning_up": turning_up,
        "state": state,
        "label": label,
    }


def compute_atr_14(ohlc_df: pd.DataFrame, period: int = 14) -> Dict[str, Any]:
    """Compute Wilder-smoothed ATR(14) and brokerage limit-buy reference prices."""
    if ohlc_df is None or len(ohlc_df) < period + 1:
        return {
            "atr_14": None,
            "atr_pct": None,
            "limit_1atr": None,
            "limit_2atr": None,
        }
    high = ohlc_df["High"].astype("float64")
    low = ohlc_df["Low"].astype("float64")
    close = ohlc_df["Close"].astype("float64")
    prev_close = close.shift(1)

    tr = pd.concat(
        [
            (high - low).abs(),
            (high - prev_close).abs(),
            (low - prev_close).abs(),
        ],
        axis=1,
    ).max(axis=1)
    atr_series = tr.ewm(alpha=1.0 / period, min_periods=period, adjust=False).mean()
    atr_now = float(atr_series.iloc[-1])
    latest_close = float(close.iloc[-1])
    atr_pct = (atr_now / latest_close * 100.0) if latest_close > 0 else None

    return {
        "atr_14": _round_krx_tick(atr_now),
        "atr_pct": _clean_float(atr_pct, 2),
        "limit_1atr": _round_krx_tick(max(5.0, latest_close - atr_now)),
        "limit_2atr": _round_krx_tick(max(5.0, latest_close - 2.0 * atr_now)),
    }


def compute_monthly_pivots(ohlc_df: pd.DataFrame) -> Dict[str, Any]:
    """Compute standard Monthly Pivot Points (P, S1, S2, R1) from last completed month."""
    if ohlc_df is None or ohlc_df.empty:
        return {"pivot_month": None, "pivot": None, "s1": None, "s2": None, "r1": None}

    cur_period = pd.Timestamp(ohlc_df.index[-1]).to_period("M")
    prev_period = cur_period - 1
    prev_df = ohlc_df[ohlc_df.index.to_period("M") == prev_period]

    if prev_df.empty or len(prev_df) < 5:
        prev_df = ohlc_df.iloc[-min(len(ohlc_df), 21) :]
        pivot_label = "최근 21거래일"
    else:
        pivot_label = str(prev_period)

    h = float(prev_df["High"].max())
    l = float(prev_df["Low"].min())
    c = float(prev_df["Close"].iloc[-1])

    p = (h + l + c) / 3.0
    s1 = 2.0 * p - h
    s2 = p - (h - l)
    r1 = 2.0 * p - l

    return {
        "pivot_month": pivot_label,
        "pivot": _round_krx_tick(p),
        "s1": _round_krx_tick(max(5.0, s1)),
        "s2": _round_krx_tick(max(5.0, s2)),
        "r1": _round_krx_tick(r1),
    }


def compute_13612w(series: pd.Series) -> Dict[str, Any]:
    """Compute Wouter Keller 13612W momentum: 12*r1m + 4*r3m + 2*r6m + 1*r12m."""
    latest = float(series.iloc[-1])
    returns_dec: Dict[str, Optional[float]] = {}
    returns_pct: Dict[str, Optional[float]] = {}

    for label, lookback in config.MOMENTUM_LOOKBACK_DAYS.items():
        if len(series) > lookback:
            base = float(series.iloc[-1 - lookback])
            ret = (latest / base) - 1.0 if base > 0 else None
        else:
            ret = None
        returns_dec[label] = ret
        returns_pct[label] = _clean_float(ret * 100.0, 2) if ret is not None else None

    if all(returns_dec[k] is not None for k in ("1m", "3m", "6m", "12m")):
        raw_score = sum(
            config.MOMENTUM_13612W_WEIGHTS[k] * float(returns_dec[k])
            for k in ("1m", "3m", "6m", "12m")
        )
        score = _clean_float(raw_score, 4)
        score_pct = _clean_float(raw_score * 100.0, 2)
    else:
        score = None
        score_pct = None

    return {
        "score": score,
        "score_pct": score_pct,
        "returns_pct": returns_pct,
        "positive_trend": (score > 0.0) if score is not None else None,
    }


def _evaluate_four_stage_signal(
    asset_class: str,
    latest: float,
    sma_200: Optional[float],
    mdd_52w_pct: Optional[float],
    rsi_14: Optional[float],
    rsi_5d_ago: Optional[float],
    ret_5d_pct: Optional[float],
    vol_expanding: Optional[bool],
    momentum_score: Optional[float],
    macd_turning_up: Optional[bool] = None,
) -> Dict[str, Any]:
    """Meb Faber 200D trend filter + MACD confirmation + 4-stage buy signal (0..3)."""
    thresholds = config.MDD_THRESHOLDS_BY_CLASS.get(
        asset_class, config.MDD_THRESHOLDS_BY_CLASS["EQUITY"]
    )
    watch_th = thresholds["watch"]
    opp_th = thresholds["opportunity"]
    strong_th = thresholds["strong"]

    below_200d = (latest < sma_200) if (sma_200 is not None and sma_200 > 0) else False

    if not below_200d:
        trend_regime = "ABOVE_200D"
    elif (
        vol_expanding is True
        and ret_5d_pct is not None
        and ret_5d_pct < 0.0
        and momentum_score is not None
        and momentum_score < 0.0
    ):
        trend_regime = "BELOW_200D_FALLING_KNIFE"
    elif (
        ret_5d_pct is not None
        and ret_5d_pct > 0.0
        and rsi_14 is not None
        and rsi_5d_ago is not None
        and rsi_14 > rsi_5d_ago
        and rsi_14 <= 50.0
        and macd_turning_up is not False
    ):
        trend_regime = "BELOW_200D_REBOUND"
    else:
        trend_regime = "BELOW_200D_STABILIZING"

    base_level = 0
    if mdd_52w_pct is not None:
        if mdd_52w_pct <= watch_th:
            base_level = 1
        if mdd_52w_pct <= opp_th:
            base_level = 2
        if mdd_52w_pct <= strong_th or (
            mdd_52w_pct <= opp_th and rsi_14 is not None and rsi_14 <= 35.0
        ):
            base_level = 3

    if rsi_14 is not None and rsi_14 <= 35.0 and base_level < 1:
        base_level = 1

    reasons: List[str] = []
    if trend_regime == "BELOW_200D_FALLING_KNIFE":
        level = min(base_level, 2)
        if base_level >= 2:
            reasons.append(
                "200일선 하회 및 변동성 확대 구간 — 낙폭 과대이나 하락 가속 중(강력 매수 보류, 기회 단계 제한)"
            )
        elif base_level == 1:
            reasons.append("200일선 하회 하락 구간 진입 — 소폭 분할 관심")
        else:
            reasons.append("200일선 하회 및 변동성 확대 — 추세 안정 대기")
    elif trend_regime == "BELOW_200D_REBOUND":
        level = base_level
        if mdd_52w_pct is not None and (
            mdd_52w_pct <= strong_th
            or (mdd_52w_pct <= opp_th and rsi_14 is not None and rsi_14 <= 38.0)
        ):
            level = 3
            reasons.append("200일선 하회 과매도 후 단기 모멘텀·RSI 반등 초입 포착")
        elif mdd_52w_pct is not None and mdd_52w_pct <= watch_th:
            level = max(level, 2)
            reasons.append("200일선 아래에서 단기 모멘텀 회복 초입")
        else:
            reasons.append("200일선 하회 후 단기 반등 시도")
    elif trend_regime == "BELOW_200D_STABILIZING":
        level = min(base_level, 2) if vol_expanding else base_level
        reasons.append("200일선 하회 변동성 진정 여부 관찰 구간")
    else:
        level = base_level
        if level >= 2:
            reasons.append("200일선 상방 장기 상승 추세 내 눌림목 구간")
        elif level == 1:
            reasons.append("200일선 상방에서 소폭 조정(관심)")
        else:
            reasons.append("200일선 상방 안정 추세(정기 적립 평시)")

    if mdd_52w_pct is not None and mdd_52w_pct <= watch_th:
        reasons.append(f"52주 고점 대비 {mdd_52w_pct:.1f}%")
    if rsi_14 is not None and rsi_14 <= 35.0:
        reasons.append(f"RSI(14) 과매도({rsi_14:.1f})")
    if trend_regime == "BELOW_200D_REBOUND" and macd_turning_up is True:
        reasons.append("MACD 히스토그램 상승 전환 확인")

    return {
        "level": int(level),
        "label": config.SIGNAL_LABELS[int(level)],
        "trend_regime": trend_regime,
        "below_200d": bool(below_200d),
        "vol_expanding": bool(vol_expanding) if vol_expanding is not None else False,
        "reasons": reasons,
    }


def compute_proxy_metrics(
    series: pd.Series, asset_class: str, ndigits: int = 2
) -> Dict[str, Any]:
    latest = float(series.iloc[-1])
    prev = float(series.iloc[-2]) if len(series) >= 2 else latest
    change_1d_pct = ((latest / prev) - 1.0) * 100.0 if prev > 0 else 0.0

    win_52w = series.iloc[-min(len(series), config.HISTORY_1Y_DAYS) :]
    high_52w = float(win_52w.max())
    low_52w = float(win_52w.min())
    mdd_52w_pct = ((latest / high_52w) - 1.0) * 100.0 if high_52w > 0 else 0.0
    pos_52w_pct = (
        max(0.0, min(100.0, ((latest - low_52w) / (high_52w - low_52w)) * 100.0))
        if (high_52w - low_52w) > 0
        else 50.0
    )

    sma_60 = float(series.iloc[-60:].mean()) if len(series) >= 60 else None
    sma_200 = float(series.iloc[-200:].mean()) if len(series) >= 200 else None
    disparity_60_pct = (
        ((latest / sma_60) - 1.0) * 100.0 if (sma_60 and sma_60 > 0) else None
    )
    disparity_200_pct = (
        ((latest / sma_200) - 1.0) * 100.0 if (sma_200 and sma_200 > 0) else None
    )

    rsi_series = compute_rsi_14(series, period=14)
    rsi_14 = _clean_float(rsi_series.iloc[-1], 2) if len(rsi_series) >= 14 else None
    rsi_5d_ago = (
        _clean_float(rsi_series.iloc[-6], 2) if len(rsi_series) >= 20 else None
    )

    ret_5d_pct = (
        ((latest / float(series.iloc[-6])) - 1.0) * 100.0 if len(series) >= 6 else None
    )

    daily_ret = series.pct_change().dropna()
    vol_20d = (
        float(daily_ret.iloc[-20:].std(ddof=1) * math.sqrt(252) * 100.0)
        if len(daily_ret) >= 20
        else None
    )
    vol_60d = (
        float(daily_ret.iloc[-60:].std(ddof=1) * math.sqrt(252) * 100.0)
        if len(daily_ret) >= 60
        else None
    )
    vol_expanding = (
        (vol_20d > vol_60d * 1.15)
        if (vol_20d is not None and vol_60d is not None and vol_60d > 0)
        else None
    )

    momentum = compute_13612w(series)
    macd = compute_macd(series)
    signal = _evaluate_four_stage_signal(
        asset_class=asset_class,
        latest=latest,
        sma_200=sma_200,
        mdd_52w_pct=mdd_52w_pct,
        rsi_14=rsi_14,
        rsi_5d_ago=rsi_5d_ago,
        ret_5d_pct=ret_5d_pct,
        vol_expanding=vol_expanding,
        momentum_score=momentum["score"],
        macd_turning_up=macd.get("turning_up"),
    )

    return {
        "as_of_date": pd.Timestamp(series.index[-1]).strftime("%Y-%m-%d"),
        "close": _clean_float(latest, ndigits),
        "change_1d_pct": _clean_float(change_1d_pct, 2),
        "high_52w": _clean_float(high_52w, ndigits),
        "low_52w": _clean_float(low_52w, ndigits),
        "pos_52w_pct": _clean_float(pos_52w_pct, 1),
        "mdd_52w_pct": _clean_float(mdd_52w_pct, 2),
        "rsi_14": rsi_14,
        "macd": macd,
        "sma_60": _clean_float(sma_60, ndigits),
        "sma_200": _clean_float(sma_200, ndigits),
        "disparity_60_pct": _clean_float(disparity_60_pct, 2),
        "disparity_200_pct": _clean_float(disparity_200_pct, 2),
        "ret_5d_pct": _clean_float(ret_5d_pct, 2),
        "vol_20d_ann_pct": _clean_float(vol_20d, 2),
        "vol_60d_ann_pct": _clean_float(vol_60d, 2),
        "momentum_13612w": momentum,
        "signal": signal,
        "history_1y": _series_to_history(series, days=config.HISTORY_1Y_DAYS, ndigits=ndigits),
    }


def compute_domestic_metrics(
    series: pd.Series, ohlc_df: Optional[pd.DataFrame] = None
) -> Dict[str, Any]:
    latest = float(series.iloc[-1])
    prev = float(series.iloc[-2]) if len(series) >= 2 else latest
    change_1d_pct = ((latest / prev) - 1.0) * 100.0 if prev > 0 else 0.0
    win_52w = series.iloc[-min(len(series), config.HISTORY_1Y_DAYS) :]
    high_52w = float(win_52w.max())
    low_52w = float(win_52w.min())
    mdd_52w_pct = ((latest / high_52w) - 1.0) * 100.0 if high_52w > 0 else 0.0
    pos_52w_pct = (
        max(0.0, min(100.0, ((latest - low_52w) / (high_52w - low_52w)) * 100.0))
        if (high_52w - low_52w) > 0
        else 50.0
    )

    buy_guide: Optional[Dict[str, Any]] = None
    if ohlc_df is not None and not ohlc_df.empty:
        atr_info = compute_atr_14(ohlc_df)
        pivots = compute_monthly_pivots(ohlc_df)
        buy_guide = {**atr_info, **pivots}

    return {
        "as_of_date": pd.Timestamp(series.index[-1]).strftime("%Y-%m-%d"),
        "close": _clean_int_or_float(latest, 0),
        "prev_close": _clean_int_or_float(prev, 0),
        "change_1d_pct": _clean_float(change_1d_pct, 2),
        "high_52w": _clean_int_or_float(high_52w, 0),
        "low_52w": _clean_int_or_float(low_52w, 0),
        "pos_52w_pct": _clean_float(pos_52w_pct, 1),
        "mdd_52w_pct": _clean_float(mdd_52w_pct, 2),
        "trading_days_available": int(len(series)),
        "buy_guide": buy_guide,
        "history_1y": _series_to_history(series, days=config.HISTORY_1Y_DAYS, ndigits=0),
    }


# ---------------------------------------------------------------------------
# KRX Gold Spot Premium (Kimchi Premium)
# ---------------------------------------------------------------------------
def compute_krx_gold_premium(
    krx_gold_series: pd.Series, gc_series: pd.Series, krw_series: pd.Series
) -> Dict[str, Any]:
    """Compute international KRW gold price per gram and KRX ETF relative premium."""
    union_idx = krx_gold_series.index.union(gc_series.index).union(krw_series.index).sort_values()
    gc_aligned = gc_series.reindex(union_idx).ffill().reindex(krx_gold_series.index).ffill()
    krw_aligned = krw_series.reindex(union_idx).ffill().reindex(krx_gold_series.index).ffill()

    df = pd.DataFrame(
        {
            "krx_etf": krx_gold_series,
            "gc_usd_oz": gc_aligned,
            "krw_x": krw_aligned,
        }
    ).dropna()

    if df.empty or len(df) < 25:
        raise RuntimeError("Insufficient aligned data to compute KRX gold premium")

    df["intl_krw_g"] = (df["gc_usd_oz"] / config.TROY_OZ_TO_GRAM) * df["krw_x"]
    df["ratio"] = df["krx_etf"] / df["intl_krw_g"]

    win = int(config.KRX_GOLD_PREMIUM_THRESHOLDS["rolling_window"])
    min_p = int(config.KRX_GOLD_PREMIUM_THRESHOLDS["min_periods"])

    rolling_med = df["ratio"].rolling(win, min_periods=min_p).median()
    rolling_mean = df["ratio"].rolling(win, min_periods=min_p).mean()
    rolling_std = df["ratio"].rolling(win, min_periods=min_p).std(ddof=1)

    df["premium_pct"] = (df["ratio"] / rolling_med - 1.0) * 100.0
    df["zscore"] = (df["ratio"] - rolling_mean) / rolling_std.replace(0.0, np.nan)

    latest_row = df.iloc[-1]
    est_premium_pct = _clean_float(latest_row["premium_pct"], 2)
    zscore = _clean_float(latest_row["zscore"], 2)

    ret_20d_krx = (df["krx_etf"].iloc[-1] / df["krx_etf"].iloc[-21]) - 1.0
    ret_20d_intl = (df["intl_krw_g"].iloc[-1] / df["intl_krw_g"].iloc[-21]) - 1.0
    spread_20d_pct = _clean_float((ret_20d_krx - ret_20d_intl) * 100.0, 2)

    th = config.KRX_GOLD_PREMIUM_THRESHOLDS
    overheated = bool(
        (est_premium_pct is not None and est_premium_pct >= th["overheat_pct"])
        or (
            est_premium_pct is not None
            and zscore is not None
            and est_premium_pct >= th["overheat_combo_pct"]
            and zscore >= th["overheat_zscore"]
        )
        or (spread_20d_pct is not None and spread_20d_pct >= th["overheat_spread_20d_pct"])
    )

    if overheated:
        status = "OVERHEAT"
        badge = "금 괴리율 과열(추매 보류)"
        message = (
            f"국제 금 시세 대비 KRX 금현물 상대 괴리율 {est_premium_pct:+.2f}% "
            f"(20일 괴리 {spread_20d_pct:+.2f}%)로 단기 김치프리미엄 과열 구간"
        )
    elif est_premium_pct is not None and est_premium_pct <= -2.0:
        status = "DISCOUNT"
        badge = "금 괴리율 할인"
        message = f"국제 금 시세 대비 KRX 금현물 상대 괴리율 {est_premium_pct:+.2f}% (저평가 구간)"
    else:
        status = "NORMAL"
        badge = "괴리율 정상"
        message = f"국제 금 시세 대비 KRX 금현물 상대 괴리율 {est_premium_pct:+.2f}% (정상 범위)"

    prem_hist = _series_to_history(
        df["premium_pct"].dropna(), days=config.HISTORY_1Y_DAYS, ndigits=2
    )

    return {
        "as_of_date": pd.Timestamp(df.index[-1]).strftime("%Y-%m-%d"),
        "krx_as_of_date": pd.Timestamp(krx_gold_series.index[-1]).strftime("%Y-%m-%d"),
        "intl_as_of_date": pd.Timestamp(gc_series.index[-1]).strftime("%Y-%m-%d"),
        "krw_as_of_date": pd.Timestamp(krw_series.index[-1]).strftime("%Y-%m-%d"),
        "gc_usd_per_oz": _clean_float(latest_row["gc_usd_oz"], 2),
        "krw_per_usd": _clean_float(latest_row["krw_x"], 2),
        "intl_gold_krw_per_gram": _clean_float(latest_row["intl_krw_g"], 0),
        "krx_etf_close": _clean_float(latest_row["krx_etf"], 0),
        "estimated_premium_pct": est_premium_pct,
        "spread_20d_pct": spread_20d_pct,
        "zscore": zscore,
        "overheated": overheated,
        "status": status,
        "badge": badge,
        "message": message,
        "history_1y": prem_hist,
    }


# ---------------------------------------------------------------------------
# Basic Macro & 4 Leading Indicators (DESIGN_SPEC Section 2.2 (2))
# ---------------------------------------------------------------------------
def _align_pair(s1: pd.Series, s2: pd.Series) -> pd.DataFrame:
    union_idx = s1.index.union(s2.index).sort_values()
    df = pd.DataFrame(
        {
            "a": s1.reindex(union_idx).ffill(),
            "b": s2.reindex(union_idx).ffill(),
        }
    ).dropna()
    return df


def compute_macro_summary(macro_series: Dict[str, pd.Series]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for ticker, meta in config.MACRO_TICKERS.items():
        s = macro_series[ticker]
        latest = float(s.iloc[-1])
        prev = float(s.iloc[-2]) if len(s) >= 2 else latest
        change_1d_pct = ((latest / prev) - 1.0) * 100.0 if prev > 0 else 0.0
        sma_60 = float(s.iloc[-60:].mean()) if len(s) >= 60 else None
        sma_200 = float(s.iloc[-200:].mean()) if len(s) >= 200 else None
        below_200d = (latest <= sma_200) if sma_200 is not None else None
        out[ticker] = {
            "ticker": ticker,
            "name": meta["name"],
            "unit": meta["unit"],
            "as_of_date": pd.Timestamp(s.index[-1]).strftime("%Y-%m-%d"),
            "value": _clean_float(latest, 2),
            "change_1d_pct": _clean_float(change_1d_pct, 2),
            "sma_60": _clean_float(sma_60, 2),
            "sma_200": _clean_float(sma_200, 2),
            "below_200d": bool(below_200d) if below_200d is not None else None,
            "history_1y": _series_to_history(s, days=config.HISTORY_1Y_DAYS, ndigits=2),
        }
    return out


def compute_leading_indicators(series_map: Dict[str, pd.Series]) -> Dict[str, Any]:
    th = config.LEADING_THRESHOLDS

    # 1. Credit Risk Ratio (HYG / IEF)
    hyg_ief_df = _align_pair(series_map["HYG"], series_map["IEF"])
    credit_ratio = hyg_ief_df["a"] / hyg_ief_df["b"]
    credit_sma_60 = credit_ratio.rolling(int(th["credit_sma_days"])).mean()
    credit_ret_20d = credit_ratio.pct_change(int(th["credit_ret_days"]))
    roll_win = int(th["credit_zscore_window"])
    credit_ret_mean = credit_ret_20d.rolling(roll_win, min_periods=60).mean()
    credit_ret_std = credit_ret_20d.rolling(roll_win, min_periods=60).std(ddof=1)
    credit_zscore_series = (credit_ret_20d - credit_ret_mean) / credit_ret_std.replace(0.0, np.nan)

    c_latest = float(credit_ratio.iloc[-1])
    c_sma60 = _clean_float(credit_sma_60.iloc[-1], 4)
    c_below_60 = bool(c_sma60 is not None and c_latest < c_sma60)
    c_ret20_pct = _clean_float(credit_ret_20d.iloc[-1] * 100.0, 2)
    c_z = _clean_float(credit_zscore_series.iloc[-1], 2)
    c_alert = bool(
        c_below_60 and c_z is not None and c_z <= float(th["credit_zscore_alert"])
    )

    credit_risk = {
        "id": "credit_risk",
        "name": "신용위험 비율 (HYG/IEF)",
        "pair": "HYG / IEF",
        "as_of_date": pd.Timestamp(credit_ratio.index[-1]).strftime("%Y-%m-%d"),
        "component_dates": {
            "HYG": pd.Timestamp(series_map["HYG"].index[-1]).strftime("%Y-%m-%d"),
            "IEF": pd.Timestamp(series_map["IEF"].index[-1]).strftime("%Y-%m-%d"),
        },
        "value": _clean_float(c_latest, 4),
        "sma_60": c_sma60,
        "below_60d": c_below_60,
        "ret_20d_pct": c_ret20_pct,
        "zscore_20d": c_z,
        "alert": c_alert,
        "status": "ALERT" if c_alert else ("WATCH" if c_below_60 else "NORMAL"),
        "badge": "신용경색 경보" if c_alert else ("신용 약세 관찰" if c_below_60 else "신용 안정"),
        "defensive_tilt": c_alert,
        "history_1y": _series_to_history(credit_ratio, days=config.HISTORY_1Y_DAYS, ndigits=4),
    }

    # 2. Yield Curve Spread (^TNX - ^IRX)
    yield_df = _align_pair(series_map["^TNX"], series_map["^IRX"])
    spread_series = yield_df["a"] - yield_df["b"]
    y_latest = float(spread_series.iloc[-1])
    y_is_inverted = bool(y_latest < 0.0)
    recent_inv_win = int(th["yield_recent_inversion_days"])
    was_inverted_recently = bool((spread_series.iloc[-recent_inv_win:] < 0.0).any())
    spread_change_60d = (
        float(y_latest - float(spread_series.iloc[-61]))
        if len(spread_series) > 61
        else 0.0
    )
    un_inversion_steepening = bool(
        (not y_is_inverted)
        and was_inverted_recently
        and spread_change_60d >= float(th["yield_uninversion_steepening_60d"] if "yield_uninversion_steepening_60d" in th else th["yield_uninversion_steepen_60d"])
    )
    y_caution = bool(y_is_inverted or un_inversion_steepening)

    if un_inversion_steepening:
        y_badge = "침체 변동성 주의(역전 해소 급등)"
        y_status = "CAUTION"
    elif y_is_inverted:
        y_badge = "침체 변동성 주의(장단기 역전)"
        y_status = "CAUTION"
    else:
        y_badge = "장단기 금리차 정상"
        y_status = "NORMAL"

    yield_spread = {
        "id": "yield_spread",
        "name": "장단기 금리차 (10Y-3M)",
        "pair": "^TNX - ^IRX",
        "unit": "%p",
        "as_of_date": pd.Timestamp(spread_series.index[-1]).strftime("%Y-%m-%d"),
        "component_dates": {
            "^TNX": pd.Timestamp(series_map["^TNX"].index[-1]).strftime("%Y-%m-%d"),
            "^IRX": pd.Timestamp(series_map["^IRX"].index[-1]).strftime("%Y-%m-%d"),
        },
        "value": _clean_float(y_latest, 3),
        "tnx_10y": _clean_float(yield_df["a"].iloc[-1], 3),
        "irx_3m": _clean_float(yield_df["b"].iloc[-1], 3),
        "spread_change_60d": _clean_float(spread_change_60d, 3),
        "is_inverted": y_is_inverted,
        "was_inverted_recently": was_inverted_recently,
        "un_inversion_steepening": un_inversion_steepening,
        "alert": y_caution,
        "status": y_status,
        "badge": y_badge,
        "history_1y": _series_to_history(spread_series, days=config.HISTORY_1Y_DAYS, ndigits=3),
    }

    # 3. Market Breadth (RSP / SPY)
    breadth_df = _align_pair(series_map["RSP"], series_map["SPY"])
    breadth_ratio = breadth_df["a"] / breadth_df["b"]
    spy_series = breadth_df["b"]
    b_sma_60 = breadth_ratio.rolling(int(th["breadth_sma_days"])).mean()

    ret_days = int(th["breadth_ret_days"])
    spy_ret_60d_pct = (
        ((float(spy_series.iloc[-1]) / float(spy_series.iloc[-1 - ret_days])) - 1.0) * 100.0
        if len(spy_series) > ret_days
        else None
    )
    breadth_ret_60d_pct = (
        ((float(breadth_ratio.iloc[-1]) / float(breadth_ratio.iloc[-1 - ret_days])) - 1.0) * 100.0
        if len(breadth_ratio) > ret_days
        else None
    )
    b_latest = float(breadth_ratio.iloc[-1])
    b_sma60_val = _clean_float(b_sma_60.iloc[-1], 4)
    b_below_60 = bool(b_sma60_val is not None and b_latest < b_sma60_val)
    narrow_leadership = bool(
        spy_ret_60d_pct is not None
        and spy_ret_60d_pct > 0.0
        and (
            (breadth_ret_60d_pct is not None and breadth_ret_60d_pct <= float(th["breadth_decline_pct"]))
            or b_below_60
        )
    )

    market_breadth = {
        "id": "market_breadth",
        "name": "시장 폭 지표 (RSP/SPY)",
        "pair": "RSP / SPY",
        "as_of_date": pd.Timestamp(breadth_ratio.index[-1]).strftime("%Y-%m-%d"),
        "component_dates": {
            "RSP": pd.Timestamp(series_map["RSP"].index[-1]).strftime("%Y-%m-%d"),
            "SPY": pd.Timestamp(series_map["SPY"].index[-1]).strftime("%Y-%m-%d"),
        },
        "value": _clean_float(b_latest, 4),
        "sma_60": b_sma60_val,
        "below_60d": b_below_60,
        "spy_ret_60d_pct": _clean_float(spy_ret_60d_pct, 2),
        "breadth_ret_60d_pct": _clean_float(breadth_ret_60d_pct, 2),
        "alert": narrow_leadership,
        "status": "CAUTION" if narrow_leadership else "NORMAL",
        "badge": "빅테크 쏠림 주의" if narrow_leadership else "시장 폭 양호",
        "history_1y": _series_to_history(breadth_ratio, days=config.HISTORY_1Y_DAYS, ndigits=4),
    }

    # 4. Copper / Gold Ratio (HG=F / GC=F)
    cg_df = _align_pair(series_map["HG=F"], series_map["GC=F"])
    cg_ratio = cg_df["a"] / cg_df["b"]
    cg_ratio_x1000 = cg_ratio * 1000.0
    cg_sma_60 = cg_ratio.rolling(int(th["copper_gold_sma_days"])).mean()
    cg_latest = float(cg_ratio.iloc[-1])
    cg_sma60_val = float(cg_sma_60.iloc[-1]) if pd.notna(cg_sma_60.iloc[-1]) else None
    cg_disp_pct = (
        ((cg_latest / cg_sma60_val) - 1.0) * 100.0
        if (cg_sma60_val is not None and cg_sma60_val > 0)
        else None
    )
    risk_on = bool(cg_sma60_val is not None and cg_latest >= cg_sma60_val)

    copper_gold_ratio = {
        "id": "copper_gold_ratio",
        "name": "구리/금 비율 (HG=F/GC=F)",
        "pair": "HG=F / GC=F",
        "as_of_date": pd.Timestamp(cg_ratio.index[-1]).strftime("%Y-%m-%d"),
        "component_dates": {
            "HG=F": pd.Timestamp(series_map["HG=F"].index[-1]).strftime("%Y-%m-%d"),
            "GC=F": pd.Timestamp(series_map["GC=F"].index[-1]).strftime("%Y-%m-%d"),
        },
        "value": _clean_float(cg_latest, 6),
        "value_x1000": _clean_float(cg_latest * 1000.0, 4),
        "sma_60": _clean_float(cg_sma60_val, 6),
        "sma_60_x1000": _clean_float(cg_sma60_val * 1000.0, 4) if cg_sma60_val is not None else None,
        "disparity_60_pct": _clean_float(cg_disp_pct, 2),
        "regime": "RISK_ON" if risk_on else "RISK_OFF",
        "defensive_tilt": not risk_on,
        "status": "NORMAL" if risk_on else "DEFENSIVE",
        "badge": "경기 확장·위험선호" if risk_on else "경기 둔화·방어선호",
        "history_1y": _series_to_history(cg_ratio_x1000, days=config.HISTORY_1Y_DAYS, ndigits=4),
    }

    return {
        "credit_risk": credit_risk,
        "yield_spread": yield_spread,
        "market_breadth": market_breadth,
        "copper_gold_ratio": copper_gold_ratio,
    }


# ---------------------------------------------------------------------------
# FRED Official Public CSV Macro Cross-Validation (No API Key Required)
# ---------------------------------------------------------------------------
FRED_CSV_BASE = "https://fred.stlouisfed.org/graph/fredgraph.csv"


def fetch_fred_csv_series(series_id: str, timeout: int = 18) -> pd.Series:
    """Fetch a public FRED CSV series using default requests with retry."""
    url = f"{FRED_CSV_BASE}?id={series_id}"
    last_err: Optional[Exception] = None
    for attempt in range(3):
        try:
            resp = requests.get(url, timeout=timeout)
            if resp.status_code == 200 and resp.text and "," in resp.text:
                df = pd.read_csv(io.StringIO(resp.text))
                if df.shape[1] < 2:
                    raise RuntimeError(f"Unexpected FRED CSV shape for {series_id}")
                date_col, val_col = df.columns[0], df.columns[1]
                df[date_col] = pd.to_datetime(df[date_col], errors="coerce")
                df[val_col] = pd.to_numeric(df[val_col], errors="coerce")
                df = df.dropna(subset=[date_col, val_col]).sort_values(date_col)
                if df.empty:
                    raise RuntimeError(f"Empty FRED series for {series_id}")
                s = pd.Series(df[val_col].values, index=df[date_col].values, dtype=float)
                s = s[~s.index.duplicated(keep="last")].sort_index()
                return s
            last_err = RuntimeError(f"FRED HTTP {resp.status_code} for {series_id}")
            if resp.status_code in (403, 429, 500, 502, 503, 504) and attempt < 2:
                time.sleep(2.0 * (attempt + 1))
                continue
            break
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(2.0 * (attempt + 1))
                continue
            break
    raise last_err if last_err else RuntimeError(f"FRED fetch failed for {series_id}")


def compute_fred_macro(
    leading_data: Dict[str, Any], cache: Dict[str, Any]
) -> Dict[str, Any]:
    """Fetch BAMLH0A0HYM2 (HY Spread) & T10Y2Y (10Y-2Y) and cross-check HYG/IEF."""
    cached_fred = cache.get("fred_macro") if isinstance(cache.get("fred_macro"), dict) else {}
    out: Dict[str, Any] = {}

    # 1. ICE BofA US High Yield Index Option-Adjusted Spread (%)
    hy_id = "BAMLH0A0HYM2"
    try:
        hy_s = fetch_fred_csv_series(hy_id)
        hy_val = float(hy_s.iloc[-1])
        hy_sma60 = float(hy_s.iloc[-60:].mean()) if len(hy_s) >= 60 else hy_val
        hy_chg20 = float(hy_val - float(hy_s.iloc[-21])) if len(hy_s) > 21 else 0.0
        hy_alert = hy_val >= 5.0
        hy_watch = hy_val >= 4.0
        if hy_alert:
            hy_status, hy_badge = "ALERT", "신용 스프레드 경보"
        elif hy_watch:
            hy_status, hy_badge = "WATCH", "스프레드 확대 관찰"
        else:
            hy_status, hy_badge = "NORMAL", "신용 스프레드 안정"
        out[hy_id] = {
            "id": hy_id,
            "name": "FRED 하이일드 신용스프레드 (ICE BofA)",
            "unit": "%",
            "as_of_date": pd.Timestamp(hy_s.index[-1]).strftime("%Y-%m-%d"),
            "value": _clean_float(hy_val, 2),
            "sma_60": _clean_float(hy_sma60, 2),
            "change_20d": _clean_float(hy_chg20, 2),
            "alert": bool(hy_alert),
            "status": hy_status,
            "badge": hy_badge,
            "stale": False,
            "history_1y": _series_to_history(hy_s, days=config.HISTORY_1Y_DAYS, ndigits=2),
        }
    except Exception as exc:
        print(f"[WARN] FRED {hy_id} fetch failed: {exc}", file=sys.stderr)
        if isinstance(cached_fred.get(hy_id), dict):
            fallback = dict(cached_fred[hy_id])
            fallback["stale"] = True
            out[hy_id] = fallback

    time.sleep(1.5)

    # 2. 10-Year Treasury Constant Maturity Minus 2-Year (%p)
    y2_id = "T10Y2Y"
    try:
        y2_s = fetch_fred_csv_series(y2_id)
        y2_val = float(y2_s.iloc[-1])
        y2_chg60 = float(y2_val - float(y2_s.iloc[-61])) if len(y2_s) > 61 else 0.0
        y2_inv = y2_val < 0.0
        out[y2_id] = {
            "id": y2_id,
            "name": "FRED 미국 10Y-2Y 장단기 금리차",
            "unit": "%p",
            "as_of_date": pd.Timestamp(y2_s.index[-1]).strftime("%Y-%m-%d"),
            "value": _clean_float(y2_val, 2),
            "change_60d": _clean_float(y2_chg60, 2),
            "is_inverted": bool(y2_inv),
            "alert": bool(y2_inv),
            "status": "CAUTION" if y2_inv else "NORMAL",
            "badge": "10Y-2Y 역전 주의" if y2_inv else "10Y-2Y 정상",
            "stale": False,
            "history_1y": _series_to_history(y2_s, days=config.HISTORY_1Y_DAYS, ndigits=2),
        }
    except Exception as exc:
        print(f"[WARN] FRED {y2_id} fetch failed: {exc}", file=sys.stderr)
        if isinstance(cached_fred.get(y2_id), dict):
            fallback = dict(cached_fred[y2_id])
            fallback["stale"] = True
            out[y2_id] = fallback

    # 3. Cross-check: HYG/IEF ratio vs FRED official HY OAS
    hyg_status = str((leading_data.get("credit_risk") or {}).get("status", "NORMAL"))
    hy_entry = out.get(hy_id)
    if isinstance(hy_entry, dict):
        fred_status = str(hy_entry.get("status", "NORMAL"))
        hy_val_disp = hy_entry.get("value")
        if hyg_status == "ALERT" and fred_status == "ALERT":
            cc_code, cc_status, cc_badge = "CONFIRMED_STRESS", "ALERT", "이중 경보 일치"
            cc_summary = f"HYG/IEF 경보 + FRED 하이일드 {hy_val_disp}%(≥5%) 동시 확인 — 방어 우선 구간"
        elif hyg_status in ("ALERT", "WATCH") or fred_status in ("ALERT", "WATCH"):
            cc_code, cc_status, cc_badge = "MIXED_WATCH", "WATCH", "부분 경계 관찰"
            cc_summary = (
                f"HYG/IEF({leading_data.get('credit_risk', {}).get('badge', '-')}) vs "
                f"FRED HY({hy_val_disp}%, {hy_entry.get('badge', '-')}) — 추세 혼조, 관찰 유지"
            )
        else:
            cc_code, cc_status, cc_badge = "BOTH_CALM", "NORMAL", "이중 검증 안정"
            cc_summary = f"HYG/IEF 안정 + FRED 하이일드 {hy_val_disp}% (<4%) 모두 평온"
    else:
        cc_code, cc_status, cc_badge = "UNAVAILABLE", "WATCH", "FRED 수신 대기"
        cc_summary = "FRED 공식 신용스프레드 데이터를 수신하지 못해 HYG/IEF 단독 판정 중"

    out["cross_check"] = {
        "code": cc_code,
        "status": cc_status,
        "badge": cc_badge,
        "summary_ko": cc_summary,
    }
    return out


# ---------------------------------------------------------------------------
# Main Orchestration
# ---------------------------------------------------------------------------
def build_core_market() -> Dict[str, Any]:
    now_kst = datetime.now(KST)
    end_date = date.today() + timedelta(days=1)
    start_date = date.today() - timedelta(days=config.FETCH_CALENDAR_DAYS)
    start_str = start_date.strftime("%Y-%m-%d")
    end_str = end_date.strftime("%Y-%m-%d")

    cache = _load_existing_cache(config.CORE_MARKET_JSON)
    cached_etfs = {
        item.get("ticker"): item
        for item in cache.get("core_etfs", [])
        if isinstance(item, dict) and item.get("ticker")
    }

    # 1. Fetch all required yfinance symbols (proxies + macro + leading indicators)
    yf_series_map: Dict[str, pd.Series] = {}
    yf_source_map: Dict[str, str] = {}

    yf_targets: List[Tuple[str, Optional[str]]] = []
    seen_symbols = set()
    for etf in config.CORE_ETFS:
        sym = etf["proxy"]
        if sym not in seen_symbols:
            yf_targets.append((sym, etf.get("alt_proxy")))
            seen_symbols.add(sym)
    for sym in list(config.MACRO_TICKERS.keys()) + list(config.LEADING_TICKERS.keys()):
        if sym not in seen_symbols:
            yf_targets.append((sym, None))
            seen_symbols.add(sym)

    for sym, alt_sym in yf_targets:
        series, used_sym = fetch_yf_series(sym, start_str, end_str, alt_symbol=alt_sym)
        yf_series_map[sym] = series
        yf_source_map[sym] = used_sym

    # 2. Macro & 4 Leading Indicators
    macro_data = compute_macro_summary(yf_series_map)
    leading_data = compute_leading_indicators(yf_series_map)

    krw_below_200d = bool(macro_data["KRW=X"].get("below_200d"))

    # 3. Core 5 Domestic ETFs + Proxy Metrics + KRX Gold Premium
    core_etfs_out: List[Dict[str, Any]] = []
    krx_gold_series: Optional[pd.Series] = None

    for etf in config.CORE_ETFS:
        ticker = etf["ticker"]
        proxy_sym = etf["proxy"]
        stale = False

        try:
            dom_ohlc, dom_source = fetch_kr_etf_ohlc(ticker, start_str, end_str)
            dom_series = dom_ohlc["Close"]
            dom_metrics = compute_domestic_metrics(dom_series, ohlc_df=dom_ohlc)
            if ticker == "411060":
                krx_gold_series = dom_series
        except Exception as exc:
            if ticker in cached_etfs and cached_etfs[ticker].get("domestic"):
                print(
                    f"[WARN] Using cached domestic data for {ticker}: {exc}",
                    file=sys.stderr,
                )
                dom_metrics = dict(cached_etfs[ticker]["domestic"])
                dom_source = f"CACHE({cached_etfs[ticker].get('data_source', 'UNKNOWN')})"
                stale = True
            else:
                raise

        proxy_metrics = compute_proxy_metrics(
            yf_series_map[proxy_sym],
            asset_class=etf["asset_class"],
            ndigits=2,
        )

        fx_double_discount = bool(
            etf["fx_discount_applicable"] and krw_below_200d
        )

        badges: List[str] = [proxy_metrics["signal"]["label"]]
        if fx_double_discount:
            badges.append("환율 이중할인")

        entry: Dict[str, Any] = {
            "ticker": ticker,
            "name": etf["name"],
            "short_name": etf["short_name"],
            "role": etf["role"],
            "asset_class": etf["asset_class"],
            "irp_asset_class": etf["irp_asset_class"],
            "currency_hedged": etf["currency_hedged"],
            "fx_discount_applicable": etf["fx_discount_applicable"],
            "fx_double_discount": fx_double_discount,
            "default_weight": etf["default_weight"],
            "proxy_ticker": proxy_sym,
            "proxy_name": etf["proxy_name"],
            "proxy_source": yf_source_map.get(proxy_sym, proxy_sym),
            "data_source": dom_source,
            "stale": stale,
            "domestic": dom_metrics,
            "proxy": proxy_metrics,
            "signal_level": proxy_metrics["signal"]["level"],
            "signal_label": proxy_metrics["signal"]["label"],
            "badges": badges,
        }
        core_etfs_out.append(entry)

    # 4. KRX Gold Spot Premium (411060 vs GC=F * KRW=X)
    if krx_gold_series is not None:
        krx_gold_premium = compute_krx_gold_premium(
            krx_gold_series, yf_series_map["GC=F"], yf_series_map["KRW=X"]
        )
    elif cache.get("krx_gold_premium"):
        krx_gold_premium = dict(cache["krx_gold_premium"])
        krx_gold_premium["stale"] = True
    else:
        raise RuntimeError("KRX gold series unavailable to compute premium")

    for entry in core_etfs_out:
        if entry["ticker"] == "411060":
            entry["krx_gold_premium_overheated"] = bool(krx_gold_premium["overheated"])
            entry["krx_gold_premium_pct"] = krx_gold_premium["estimated_premium_pct"]
            if krx_gold_premium["overheated"]:
                entry["badges"].append(krx_gold_premium["badge"])

    # 5. Optional Parking ETF (best effort, non-blocking)
    parking_out: Optional[Dict[str, Any]] = None
    try:
        park_series, park_source = fetch_kr_etf_series(
            config.PARKING_ETF["ticker"], start_str, end_str
        )
        park_metrics = compute_domestic_metrics(park_series)
        parking_out = {
            **config.PARKING_ETF,
            "data_source": park_source,
            "close": park_metrics["close"],
            "change_1d_pct": park_metrics["change_1d_pct"],
            "as_of_date": park_metrics["as_of_date"],
        }
    except Exception as exc:
        print(f"[WARN] Optional parking ETF fetch skipped: {exc}", file=sys.stderr)

    # 5b. FRED Official Public Macro Cross-Validation (no API key)
    fred_macro = compute_fred_macro(leading_data, cache)
    fred_hy_alert = bool((fred_macro.get("BAMLH0A0HYM2") or {}).get("alert", False))

    # 6. Regime / Tilt Flags Summary for Phase 1 & Rebalancing Engine
    regime_flags = {
        "krw_below_200d": krw_below_200d,
        "credit_crunch_alert": bool(leading_data["credit_risk"]["alert"]),
        "fred_hy_alert": fred_hy_alert,
        "yield_curve_caution": bool(leading_data["yield_spread"]["alert"]),
        "narrow_market_breadth": bool(leading_data["market_breadth"]["alert"]),
        "copper_gold_defensive": bool(leading_data["copper_gold_ratio"]["defensive_tilt"]),
        "krx_gold_overheated": bool(krx_gold_premium["overheated"]),
        "defensive_core_boost": bool(
            leading_data["credit_risk"]["alert"]
            or leading_data["copper_gold_ratio"]["defensive_tilt"]
        ),
    }

    payload = {
        "schema_version": "1.0",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "core_etfs": core_etfs_out,
        "parking_etf": parking_out,
        "krx_gold_premium": krx_gold_premium,
        "macro": macro_data,
        "leading_indicators": leading_data,
        "fred_macro": fred_macro,
        "regime_flags": regime_flags,
    }
    return _sanitize_for_json(payload)


def main() -> int:
    config.DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
    payload = build_core_market()

    with config.CORE_MARKET_JSON.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, allow_nan=False)

    size_kb = config.CORE_MARKET_JSON.stat().st_size / 1024.0
    print(f"[OK] Wrote {config.CORE_MARKET_JSON} ({size_kb:.1f} KB)")
    print(f"Generated at (KST): {payload['generated_at_kst']}")
    print("-" * 78)
    for etf in payload["core_etfs"]:
        dom = etf["domestic"]
        prx = etf["proxy"]
        mom = prx["momentum_13612w"]["score_pct"]
        print(
            f"{etf['ticker']} {etf['name']:<22} | "
            f"Close: {dom['close']:>8} KRW ({dom['as_of_date']}, {etf['data_source']}) | "
            f"Proxy({etf['proxy_ticker']}): {prx['close']} MDD {prx['mdd_52w_pct']}% | "
            f"13612W: {mom}% | Sig {etf['signal_level']}({etf['signal_label']}) | "
            f"Badges: {', '.join(etf['badges'])}"
        )
    print("-" * 78)
    gold = payload["krx_gold_premium"]
    print(
        f"KRX Gold Premium: {gold['estimated_premium_pct']}% "
        f"(20D spread: {gold['spread_20d_pct']}%, intl: {gold['intl_gold_krw_per_gram']} KRW/g, "
        f"status: {gold['status']})"
    )
    for key, ind in payload["leading_indicators"].items():
        print(
            f"Leading [{key}]: {ind['value']} | {ind['badge']} (as_of: {ind['as_of_date']})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
