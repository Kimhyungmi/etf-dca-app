"""Project-wide configuration for the ETF DCA PWA quantitative pipelines."""

from pathlib import Path
from typing import Any, Dict, List

# ---------------------------------------------------------------------------
# Directory & Output Paths
# ---------------------------------------------------------------------------
SCRIPTS_DIR: Path = Path(__file__).resolve().parent
ROOT_DIR: Path = SCRIPTS_DIR.parent
DOCS_DIR: Path = ROOT_DIR / "docs"
DOCS_DATA_DIR: Path = DOCS_DIR / "data"

CORE_MARKET_JSON: Path = DOCS_DATA_DIR / "core_market.json"
RADAR_SIGNALS_JSON: Path = DOCS_DATA_DIR / "radar_signals.json"
LONGTERM_TS_JSON: Path = DOCS_DATA_DIR / "longterm_ts.json"
MARKET_NEWS_JSON: Path = DOCS_DATA_DIR / "market_news.json"
AI_ALLOCATION_JSON: Path = DOCS_DATA_DIR / "ai_allocation.json"
TAX_RULES_JSON: Path = DOCS_DATA_DIR / "tax_rules.json"

# ---------------------------------------------------------------------------
# Core 5 Domestic ETFs & Original US/Global Proxies (DESIGN_SPEC Section 2.2)
# ---------------------------------------------------------------------------
CORE_ETFS: List[Dict[str, Any]] = [
    {
        "ticker": "379800",
        "name": "KODEX 미국S&P500",
        "short_name": "미국S&P500",
        "role": "미국 시장 핵심",
        "currency_hedged": False,
        "fx_discount_applicable": True,
        "proxy": "^GSPC",
        "alt_proxy": "SPY",
        "proxy_name": "S&P 500",
        "asset_class": "EQUITY",
        "irp_asset_class": "RISKY",
        "special_check": None,
        "default_weight": 0.35,
    },
    {
        "ticker": "379810",
        "name": "KODEX 미국나스닥100",
        "short_name": "미국나스닥100",
        "role": "기술주 성장 엔진",
        "currency_hedged": False,
        "fx_discount_applicable": True,
        "proxy": "^NDX",
        "alt_proxy": "QQQ",
        "proxy_name": "NASDAQ 100",
        "asset_class": "EQUITY",
        "irp_asset_class": "RISKY",
        "special_check": None,
        "default_weight": 0.25,
    },
    {
        "ticker": "458730",
        "name": "TIGER 미국배당다우존스",
        "short_name": "미국배당다우존스",
        "role": "가치·배당 방어",
        "currency_hedged": False,
        "fx_discount_applicable": True,
        "proxy": "SCHD",
        "alt_proxy": None,
        "proxy_name": "Schwab US Dividend Equity (SCHD)",
        "asset_class": "EQUITY",
        "irp_asset_class": "RISKY",
        "special_check": None,
        "default_weight": 0.15,
    },
    {
        "ticker": "411060",
        "name": "ACE KRX금현물",
        "short_name": "KRX금현물",
        "role": "인플레·위기 헤지",
        "currency_hedged": False,
        "fx_discount_applicable": False,
        "proxy": "GLD",
        "alt_proxy": "GC=F",
        "proxy_name": "SPDR Gold Shares (GLD)",
        "asset_class": "GOLD",
        "irp_asset_class": "RISKY",
        "special_check": "KRX_GOLD_PREMIUM",
        "default_weight": 0.15,
    },
    {
        "ticker": "0085N0",
        "name": "ACE 미국10년국채액티브(H)",
        "short_name": "미국10년국채(H)",
        "role": "침체·환율 방어",
        "currency_hedged": True,
        "fx_discount_applicable": False,
        "proxy": "IEF",
        "alt_proxy": None,
        "proxy_name": "iShares 7-10Y Treasury Bond (IEF)",
        "asset_class": "BOND",
        "irp_asset_class": "SAFE",
        "special_check": None,
        "default_weight": 0.10,
    },
]

CORE_ETF_BY_TICKER: Dict[str, Dict[str, Any]] = {
    item["ticker"]: item for item in CORE_ETFS
}

# Optional cash-parking ETF (not part of the 5 core rebalancing assets)
PARKING_ETF: Dict[str, Any] = {
    "ticker": "357870",
    "name": "TIGER CD금리투자KIS(합성)",
    "role": "대기자금 파킹(선택 보조)",
    "asset_class": "CASH",
    "irp_asset_class": "SAFE",
}

# ---------------------------------------------------------------------------
# Basic Macro & 4 Leading Indicators (DESIGN_SPEC Section 2.2 (2))
# ---------------------------------------------------------------------------
MACRO_TICKERS: Dict[str, Dict[str, str]] = {
    "KRW=X": {"name": "원/달러 환율", "unit": "KRW"},
    "^TNX": {"name": "미국 10년물 국채금리", "unit": "%"},
    "^IRX": {"name": "미국 3개월물 국채금리", "unit": "%"},
    "^VIX": {"name": "VIX 공포지수", "unit": "pt"},
}

LEADING_TICKERS: Dict[str, str] = {
    "HYG": "iShares iBoxx High Yield Corporate Bond ETF",
    "IEF": "iShares 7-10 Year Treasury Bond ETF",
    "^TNX": "CBOE Interest Rate 10 Year T Note",
    "^IRX": "13 Week Treasury Bill",
    "RSP": "Invesco S&P 500 Equal Weight ETF",
    "SPY": "SPDR S&P 500 ETF Trust",
    "HG=F": "Copper Futures",
    "GC=F": "Gold Futures",
}

# ---------------------------------------------------------------------------
# Phase 2 Opportunity Radar Universe (DESIGN_SPEC Section 2.3)
# ---------------------------------------------------------------------------
RADAR_UNIVERSE: Dict[str, Any] = {
    "US_BLUECHIPS": [
        {"ticker": "AAPL", "name": "Apple", "sector": "빅테크"},
        {"ticker": "MSFT", "name": "Microsoft", "sector": "빅테크"},
        {"ticker": "NVDA", "name": "NVIDIA", "sector": "반도체"},
        {"ticker": "GOOGL", "name": "Alphabet", "sector": "빅테크"},
        {"ticker": "AMZN", "name": "Amazon", "sector": "빅테크"},
        {"ticker": "META", "name": "Meta Platforms", "sector": "빅테크"},
        {"ticker": "AVGO", "name": "Broadcom", "sector": "반도체"},
        {"ticker": "TSM", "name": "TSMC", "sector": "반도체"},
        {"ticker": "AMD", "name": "AMD", "sector": "반도체"},
        {"ticker": "ASML", "name": "ASML", "sector": "반도체"},
        {"ticker": "LLY", "name": "Eli Lilly", "sector": "헬스케어"},
        {"ticker": "UNH", "name": "UnitedHealth", "sector": "헬스케어"},
        {"ticker": "JNJ", "name": "Johnson & Johnson", "sector": "헬스케어"},
        {"ticker": "JPM", "name": "JPMorgan Chase", "sector": "금융"},
        {"ticker": "BRK-B", "name": "Berkshire Hathaway", "sector": "금융"},
        {"ticker": "V", "name": "Visa", "sector": "금융"},
        {"ticker": "MA", "name": "Mastercard", "sector": "금융"},
        {"ticker": "COST", "name": "Costco", "sector": "필수소비재"},
        {"ticker": "WMT", "name": "Walmart", "sector": "필수소비재"},
        {"ticker": "PG", "name": "Procter & Gamble", "sector": "필수소비재"},
        # Expanded +20 US mega-cap bluechips (total 40)
        {"ticker": "ORCL", "name": "Oracle", "sector": "빅테크"},
        {"ticker": "CRM", "name": "Salesforce", "sector": "빅테크"},
        {"ticker": "NFLX", "name": "Netflix", "sector": "빅테크"},
        {"ticker": "NOW", "name": "ServiceNow", "sector": "빅테크"},
        {"ticker": "PANW", "name": "Palo Alto Networks", "sector": "사이버보안"},
        {"ticker": "AMAT", "name": "Applied Materials", "sector": "반도체"},
        {"ticker": "QCOM", "name": "Qualcomm", "sector": "반도체"},
        {"ticker": "TXN", "name": "Texas Instruments", "sector": "반도체"},
        {"ticker": "ABBV", "name": "AbbVie", "sector": "헬스케어"},
        {"ticker": "TMO", "name": "Thermo Fisher", "sector": "헬스케어"},
        {"ticker": "ISRG", "name": "Intuitive Surgical", "sector": "헬스케어"},
        {"ticker": "BLK", "name": "BlackRock", "sector": "금융"},
        {"ticker": "GS", "name": "Goldman Sachs", "sector": "금융"},
        {"ticker": "ETN", "name": "Eaton", "sector": "전력인프라"},
        {"ticker": "GE", "name": "GE Aerospace", "sector": "산업·방산"},
        {"ticker": "CAT", "name": "Caterpillar", "sector": "산업재"},
        {"ticker": "RTX", "name": "RTX", "sector": "산업·방산"},
        {"ticker": "XOM", "name": "ExxonMobil", "sector": "에너지"},
        {"ticker": "KO", "name": "Coca-Cola", "sector": "필수소비재"},
        {"ticker": "PEP", "name": "PepsiCo", "sector": "필수소비재"},
    ],
    "KR_GLOBAL_SECTOR_ETFS": [
        {"ticker": "381180", "name": "TIGER 미국필라델피아반도체나스닥", "category": "미국반도체"},
        {"ticker": "453870", "name": "TIGER 인도니프티50", "category": "인도"},
        {"ticker": "241180", "name": "TIGER 일본니케이225", "category": "일본"},
        {"ticker": "195930", "name": "TIGER 유로스탁스50(합성 H)", "category": "유럽"},
        {"ticker": "069500", "name": "KODEX 200", "category": "한국"},
        {"ticker": "229200", "name": "KODEX 코스닥150", "category": "한국중소형"},
        {"ticker": "192090", "name": "TIGER 차이나CSI300", "category": "중국"},
        {"ticker": "371460", "name": "TIGER 차이나전기차SOLACTIVE", "category": "중국테마"},
        {"ticker": "381170", "name": "TIGER 미국테크TOP10 INDXX", "category": "미국테크"},
        {"ticker": "390390", "name": "KODEX 미국반도체MV", "category": "미국반도체"},
        {"ticker": "465580", "name": "ACE 미국빅테크TOP7 Plus", "category": "미국테크"},
        {"ticker": "245710", "name": "ACE 베트남VN30(합성)", "category": "베트남"},
        {"ticker": "329200", "name": "TIGER 리츠부동산인프라", "category": "리츠"},
        {"ticker": "261220", "name": "KODEX WTI원유선물(H)", "category": "원자재"},
        {"ticker": "466920", "name": "SOL 조선TOP3플러스", "category": "한국산업"},
        # Expanded +15 KRX-verified domestic global/sector ETFs (total 30)
        {"ticker": "487230", "name": "KODEX 미국AI전력핵심인프라", "category": "미국전력AI"},
        {"ticker": "248270", "name": "TIGER S&P글로벌헬스케어(합성)", "category": "글로벌헬스케어"},
        {"ticker": "456600", "name": "TIME 글로벌AI인공지능액티브", "category": "글로벌AI"},
        {"ticker": "473490", "name": "KIWOOM 글로벌AI반도체", "category": "글로벌반도체"},
        {"ticker": "445290", "name": "KODEX 로봇액티브", "category": "로봇"},
        {"ticker": "371160", "name": "TIGER 차이나항셍테크", "category": "홍콩테크"},
        {"ticker": "091160", "name": "KODEX 반도체", "category": "한국반도체"},
        {"ticker": "449450", "name": "PLUS K방산", "category": "한국방산"},
        {"ticker": "487240", "name": "KODEX AI전력핵심설비", "category": "한국전력"},
        {"ticker": "434730", "name": "HANARO 원자력iSelect", "category": "원자력"},
        {"ticker": "161510", "name": "PLUS 고배당주", "category": "한국고배당"},
        {"ticker": "466940", "name": "TIGER 은행고배당플러스TOP10", "category": "한국금융배당"},
        {"ticker": "305720", "name": "KODEX 2차전지산업", "category": "2차전지"},
        {"ticker": "453850", "name": "ACE 미국30년국채액티브(H)", "category": "미국장기채"},
        {"ticker": "160580", "name": "TIGER 구리실물", "category": "원자재"},
    ],
    "GLOBAL_EX_US_BENCHMARK": {
        "ticker": "ACWX",
        "name": "iShares MSCI ACWI ex U.S. ETF",
    },
}

# ---------------------------------------------------------------------------
# Quantitative Calculation Parameters
# ---------------------------------------------------------------------------
TROY_OZ_TO_GRAM: float = 31.1034768
FETCH_CALENDAR_DAYS: int = 550
HISTORY_1Y_DAYS: int = 252
TRADING_DAYS_PER_YEAR: int = 252

MOMENTUM_LOOKBACK_DAYS: Dict[str, int] = {
    "1m": 21,
    "3m": 63,
    "6m": 126,
    "12m": 252,
}

MOMENTUM_13612W_WEIGHTS: Dict[str, int] = {
    "1m": 12,
    "3m": 4,
    "6m": 2,
    "12m": 1,
}

# Asset-class specific 52W MDD thresholds (%)
MDD_THRESHOLDS_BY_CLASS: Dict[str, Dict[str, float]] = {
    "EQUITY": {"watch": -5.0, "opportunity": -10.0, "strong": -15.0},
    "GOLD": {"watch": -3.0, "opportunity": -6.0, "strong": -10.0},
    "BOND": {"watch": -3.0, "opportunity": -6.0, "strong": -10.0},
}

SIGNAL_LABELS: Dict[int, str] = {
    0: "평시",
    1: "관심",
    2: "기회",
    3: "강력",
}

# KRX Gold Spot Premium (Kimchi Premium) Detection
KRX_GOLD_PREMIUM_THRESHOLDS: Dict[str, float] = {
    "overheat_pct": 3.0,
    "overheat_combo_pct": 2.0,
    "overheat_zscore": 2.0,
    "overheat_spread_20d_pct": 3.5,
    "rolling_window": 120,
    "min_periods": 30,
}

# 4 Leading Indicator Thresholds
LEADING_THRESHOLDS: Dict[str, float] = {
    "credit_sma_days": 60,
    "credit_ret_days": 20,
    "credit_zscore_window": 252,
    "credit_zscore_alert": -1.5,
    "yield_recent_inversion_days": 126,
    "yield_uninversion_steepen_60d": 0.30,
    "breadth_sma_days": 60,
    "breadth_ret_days": 60,
    "breadth_decline_pct": -1.5,
    "copper_gold_sma_days": 60,
}

# ---------------------------------------------------------------------------
# Phase 3 Long-Term Time-Series & Optimization (DESIGN_SPEC Section 2.4)
# ---------------------------------------------------------------------------
LONGTERM_TS_ASSETS: List[Dict[str, Any]] = [
    {
        "symbol": "^GSPC",
        "kr_ticker": "379800",
        "name": "미국 S&P 500",
        "short_name": "S&P500",
        "unit": "pt",
        "asset_class": "EQUITY",
    },
    {
        "symbol": "^NDX",
        "kr_ticker": "379810",
        "name": "미국 나스닥 100",
        "short_name": "나스닥100",
        "unit": "pt",
        "asset_class": "EQUITY",
    },
    {
        "symbol": "SCHD",
        "kr_ticker": "458730",
        "name": "미국 배당다우존스 (SCHD)",
        "short_name": "배당다우(SCHD)",
        "unit": "USD",
        "asset_class": "EQUITY",
    },
    {
        "symbol": "GLD",
        "kr_ticker": "411060",
        "name": "금 (GLD)",
        "short_name": "금(GLD)",
        "unit": "USD",
        "asset_class": "GOLD",
    },
    {
        "symbol": "IEF",
        "kr_ticker": "0085N0",
        "name": "미국 10년 국채 (IEF)",
        "short_name": "미국10년국채(IEF)",
        "unit": "USD",
        "asset_class": "BOND",
    },
    {
        "symbol": "KRW=X",
        "kr_ticker": None,
        "name": "원/달러 환율",
        "short_name": "원/달러 환율",
        "unit": "KRW",
        "asset_class": "FX",
    },
]

CORE_5_PROXIES: List[str] = ["^GSPC", "^NDX", "SCHD", "GLD", "IEF"]
CORE_3_EQUITY_PROXIES: List[str] = ["^GSPC", "^NDX", "SCHD"]

LONGTERM_LOOKBACK_YEARS: int = 20
BOOTSTRAP_ITERATIONS: int = 2000
BOOTSTRAP_BLOCK_MONTHS: int = 6
BOOTSTRAP_SEED: int = 42
BOOTSTRAP_HORIZON_YEARS: int = 10
HMM_CRISIS_THRESHOLD_PCT: float = 60.0
BACKTEST_MONTHLY_DCA_KRW: int = 500000
