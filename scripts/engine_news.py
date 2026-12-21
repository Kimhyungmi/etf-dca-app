"""Engine 4: Portfolio-Tailored Market News & Big News Spotlight (Daily Batch).

Collects zero-cost, API-key-free news with REAL ARTICLE BODY EXCERPTS so summaries
contain concrete numbers, causes, and impacts instead of rephrased headlines:
  1. Direct Official RSS Feeds (with extractable full article text):
     - Yonhap News (market, economy, international)
     - Maeil Business Newspaper (stock, economy, international)
     - CNBC (markets, economy)
  2. Yahoo Finance (`yfinance`) news for top US stock Radar picks
  3. Google News Korean RSS (`hl=ko&gl=KR`) fallback & domestic KR Radar ETFs

Outputs `docs/data/market_news.json`.
"""

from __future__ import annotations

import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests
import yfinance as yf
from bs4 import BeautifulSoup

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

KST = timezone(timedelta(hours=9))
GOOGLE_NEWS_RSS_BASE = "https://news.google.com/rss/search"
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

BROWSER_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
}

DIRECT_RSS_FEEDS: List[Dict[str, str]] = [
    {"source": "연합뉴스", "lang": "ko", "url": "https://www.yna.co.kr/rss/market.xml"},
    {"source": "연합뉴스", "lang": "ko", "url": "https://www.yna.co.kr/rss/economy.xml"},
    {"source": "연합뉴스", "lang": "ko", "url": "https://www.yna.co.kr/rss/international.xml"},
    {"source": "매일경제", "lang": "ko", "url": "https://www.mk.co.kr/rss/50200011/"},
    {"source": "매일경제", "lang": "ko", "url": "https://www.mk.co.kr/rss/30100041/"},
    {"source": "매일경제", "lang": "ko", "url": "https://www.mk.co.kr/rss/30300018/"},
    {
        "source": "CNBC",
        "lang": "en",
        "url": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
    },
    {
        "source": "CNBC",
        "lang": "en",
        "url": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664",
    },
]

CATEGORY_META: Dict[str, Dict[str, str]] = {
    "US_EQUITY": {
        "label": "미국 증시",
        "query": "(미국 증시 OR S&P500 OR 나스닥 OR 뉴욕증시) when:3d",
    },
    "MACRO_FX": {
        "label": "거시 · 금리 · 환율",
        "query": "(연준 OR FOMC OR 미국 금리 OR 원달러 환율 OR CPI) when:3d",
    },
    "GOLD_BOND_DIV": {
        "label": "금 · 채권 · 배당",
        "query": "(국제 금 시세 OR KRX 금현물 OR 미국 국채 금리 OR 미국 배당 ETF) when:3d",
    },
    "RADAR_PICKS": {
        "label": "레이더 종목",
        "query": "",
    },
}

# Relevance classification keyword sets
GOLD_BOND_DIV_KW = (
    "금 시세", "금값", "금현물", "금 선물", "gold", "국채", "채권", "treasury", "bond", "yield",
    "배당", "dividend", "etf", "연금", "isa", "원자재", "구리", "copper", "유가", "wti", "oil",
    "리츠", "reit", "안전자산", "상장지수펀드",
)
MACRO_FX_KW = (
    "연준", "fed", "fomc", "파월", "powell", "기준금리", "금리 인하", "금리 인상", "금리동결",
    "금리 동결", "rate cut", "rate hike", "interest rate", "boj", "일본은행", "ecb",
    "환율", "달러", "원달러", "엔화", "yen", "dollar", "forex", "cpi", "pce", "물가",
    "인플레", "inflation", "고용", "실업", "payroll", "gdp", "경기침체", "리세션", "recession",
    "관세", "tariff", "무역", "수출통제", "수출 통제",
)
US_EQUITY_KW = (
    "미국 증시", "뉴욕증시", "월가", "wall street", "s&p", "나스닥", "nasdaq", "다우", "dow",
    "빅테크", "엔비디아", "nvidia", "애플", "apple", "마이크로소프트", "microsoft", "구글", "google",
    "아마존", "amazon", "메타", "meta", "테슬라", "tesla", "반도체", "semiconductor", "tsmc",
    "ai ", "인공지능", "실적", "earnings", "guidance", "stocks", "stock market", "rally", "selloff",
    "세일즈포스", "salesforce", "오라클", "oracle", "브로드컴", "broadcom", "amd", "asml",
    "코스피", "증시", "주가", "주식시장",
)
NOISE_KW = (
    "여행", "관광", "날씨", "야구", "축구", "올림픽", "연예", "배우", "가수", "드라마", "맛집",
    "살인", "폭행", "화재", "교통사고", "부고", "인사]", "[인사]", "포토", "화보", "운세",
    "서울병", "분양", "아파트 청약", "수원=", "부산=", "제주=", "광주=", "대구=",
    "지역개발채권", "하이브리드차", "배기량", "검찰청", "10대 뉴스", "조례", "지자체",
)

HIGH_IMPACT_KEYWORDS: List[Tuple[str, int]] = [
    ("FOMC", 22),
    ("기준금리", 22),
    ("금리 인하", 20),
    ("금리 인상", 20),
    ("금리동결", 16),
    ("금리 동결", 16),
    ("raises rates", 22),
    ("cuts rates", 22),
    ("rate hike", 20),
    ("rate cut", 20),
    ("BOJ", 18),
    ("일본은행", 18),
    ("CPI", 20),
    ("PCE", 18),
    ("물가", 14),
    ("inflation", 16),
    ("고용", 14),
    ("관세", 18),
    ("수출통제", 16),
    ("전쟁", 20),
    ("급락", 18),
    ("급등", 16),
    ("폭락", 22),
    ("사상 최고", 16),
    ("record high", 16),
    ("31-year high", 20),
    ("실적", 12),
    ("가이던스", 14),
    ("파월", 18),
    ("연준", 14),
    ("Fed", 16),
    ("경기침체", 20),
    ("리세션", 20),
    ("긴급", 20),
    ("쇼크", 18),
    ("서프라이즈", 15),
    ("엔비디아", 14),
    ("NVIDIA", 14),
    ("디폴트", 22),
    ("환율 급등", 20),
    ("환율 급락", 20),
    ("tariff", 18),
    ("recession", 20),
    ("plunge", 18),
    ("surge", 14),
]

BEARISH_HINTS = (
    "급락", "폭락", "하락", "우려", "쇼크", "침체", "리세션", "전쟁", "관세", "경고", "약세",
    "반발", "규제", "통제", "인상", "plunge", "drop", "warning", "downgrade", "tumble", "fall", "risk",
)
BULLISH_HINTS = (
    "급등", "상승", "훈풍", "사상 최고", "회복", "인하", "기대", "호조", "서프라이즈", "돌파",
    "선호", "확대", "surge", "rally", "beat", "upgrade", "gain", "climb", "boost",
)
STOP_TOKENS = {
    "미국", "증시", "한국", "시장", "오늘", "내년", "올해", "전망", "상승", "하락", "뉴스",
    "종합", "속보", "단독", "특징주", "etf", "the", "and", "for", "with", "from", "that", "this",
    "said", "after", "over", "into", "more", "new", "year", "years", "high",
}


def _load_json_safe(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _clean_kr_etf_keyword(name: str, category: str = "") -> str:
    cleaned = re.sub(r"\([^)]*\)", "", str(name or ""))
    cleaned = re.sub(
        r"\b(KODEX|TIGER|ACE|RISE|SOL|KBSTAR|HANARO|ARIRANG|PLUS|WON|TIMEFOLIO|TIME|KIWOOM|KoAct)\b",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"\b(액티브|합성|TR|PR|H|S&P|선물|인버스|레버리지)\b", "", cleaned, flags=re.IGNORECASE
    )
    cleaned = " ".join(cleaned.split()).strip()
    if len(cleaned) >= 2:
        return f"{cleaned} 증시" if category and "ETF" not in cleaned else cleaned
    return f"{category} ETF".strip() or "글로벌 ETF"


def _strip_html(text: str) -> str:
    return " ".join(re.sub(r"<[^>]+>", " ", str(text or "")).split()).strip()


def _clean_article_text(text: str) -> str:
    """Remove news agency datelines, reporter bylines, emails, and copyright boilerplate."""
    t = _strip_html(text)
    t = re.sub(r"\([^)]{1,20}=[^)]{1,20}\)\s*[가-힣a-zA-Z·\s]{1,20}(?:기자|특파원)\s*=\s*", " ", t)
    t = re.sub(r"Google\s*검색에서\s*[^.。]+볼\s*수\s*있습니다\.?", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\[[^\]]{1,24}(?:뉴스|경제|일보|연합|매경|한경|특파원)[^\]]*\]", " ", t)
    t = re.sub(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", " ", t)
    t = re.sub(r"20\d{2}\.\d{1,2}\.\d{1,2}", " ", t)
    t = re.sub(r"(?:저작권자|무단\s*전재|재배포\s*금지|Copyright|All rights reserved)[^.。]*", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"^(?:서울|뉴욕|워싱턴|베이징|도쿄|수원|부산)\s*=\s*", " ", t)
    t = " ".join(t.split()).strip()
    return t


def _strip_source_suffix(title: str, source: str) -> str:
    t = " ".join(str(title or "").split()).strip()
    s = str(source or "").strip()
    if s and t.endswith(f" - {s}"):
        t = t[: -len(f" - {s}")].strip()
    elif " - " in t:
        parts = t.rsplit(" - ", 1)
        if len(parts[1]) <= 24:
            t = parts[0].strip()
    return t


def _normalize_title_key(title: str) -> str:
    return re.sub(r"[^0-9a-z가-힣]", "", str(title or "").lower())


def _title_tokens(title: str) -> set:
    toks = re.findall(r"[가-힣]{2,}|[A-Za-z]{3,}|[0-9]+(?:\.[0-9]+)?%?", str(title or ""))
    return {t.lower() for t in toks if t.lower() not in STOP_TOKENS}


def _parse_pub_date(pub_raw: str) -> Tuple[float, str]:
    if not pub_raw:
        return 0.0, ""
    try:
        dt = parsedate_to_datetime(pub_raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt_kst = dt.astimezone(KST)
        return dt_kst.timestamp(), dt_kst.isoformat(timespec="seconds")
    except Exception:
        return 0.0, ""


def classify_direct_article(title: str, desc: str) -> Optional[str]:
    """Filter out non-investing noise and map relevant finance articles to a portfolio category."""
    combined = f"{title} {desc}".lower()
    if any(n.lower() in combined for n in NOISE_KW):
        return None
    if any(k in combined for k in GOLD_BOND_DIV_KW):
        return "GOLD_BOND_DIV"
    if any(k in combined for k in MACRO_FX_KW):
        return "MACRO_FX"
    if any(k in combined for k in US_EQUITY_KW):
        return "US_EQUITY"
    return None


def fetch_google_news_rss(
    query: str, max_items: int = 8, hl: str = "ko", gl: str = "KR", timeout: int = 15
) -> List[Dict[str, Any]]:
    """Fetch public Google News RSS search results (reused by engine_radar.py for KR ETFs)."""
    if not query or not str(query).strip():
        return []
    url = f"{GOOGLE_NEWS_RSS_BASE}?q={quote(str(query).strip())}&hl={hl}&gl={gl}&ceid={gl}:{hl}"
    items_out: List[Dict[str, Any]] = []
    try:
        resp = requests.get(url, timeout=timeout)
        if resp.status_code != 200 or not resp.content:
            print(f"[WARN] Google News RSS HTTP {resp.status_code} for {query}", file=sys.stderr)
            return []
        root = ET.fromstring(resp.content)
        for node in root.findall(".//item"):
            raw_title = node.findtext("title") or ""
            source = (node.findtext("source") or "").strip() or "Google News"
            link = (node.findtext("link") or "").strip()
            pub_raw = (node.findtext("pubDate") or "").strip()
            title = _strip_source_suffix(raw_title, source)
            if not title or not link:
                continue
            pub_ts, pub_kst = _parse_pub_date(pub_raw)
            items_out.append(
                {
                    "title": title,
                    "source": source,
                    "link": link,
                    "published_at_kst": pub_kst,
                    "published_ts": pub_ts,
                    "lang": hl,
                    "is_direct": False,
                    "raw_summary": "",
                }
            )
            if len(items_out) >= max_items:
                break
    except Exception as exc:
        print(f"[WARN] Google News RSS failed for {query}: {type(exc).__name__}", file=sys.stderr)
    return items_out


def fetch_direct_rss_articles() -> List[Dict[str, Any]]:
    """Fetch official Yonhap / Maeil Business / CNBC RSS feeds with descriptions & direct links."""
    out: List[Dict[str, Any]] = []
    for feed in DIRECT_RSS_FEEDS:
        try:
            resp = requests.get(feed["url"], headers=BROWSER_HEADERS, timeout=12)
            if resp.status_code != 200 or not resp.content:
                print(f"[WARN] Direct RSS HTTP {resp.status_code} for {feed['source']}", file=sys.stderr)
                continue
            root = ET.fromstring(resp.content)
            for node in root.findall(".//item")[:25]:
                title = _strip_html(node.findtext("title") or "")
                link = (node.findtext("link") or "").strip()
                desc = _clean_article_text(node.findtext("description") or "")
                pub_ts, pub_kst = _parse_pub_date((node.findtext("pubDate") or "").strip())
                if not title or not link:
                    continue
                cat = classify_direct_article(title, desc)
                if not cat:
                    continue
                out.append(
                    {
                        "title": title,
                        "source": feed["source"],
                        "link": link,
                        "published_at_kst": pub_kst,
                        "published_ts": pub_ts,
                        "lang": feed["lang"],
                        "category": cat,
                        "category_label": CATEGORY_META[cat]["label"],
                        "is_direct": True,
                        "raw_summary": desc[:320],
                    }
                )
        except Exception as exc:
            print(f"[WARN] Direct RSS failed for {feed['source']}: {type(exc).__name__}", file=sys.stderr)
    return out


def fetch_yf_news_items(ticker: str, max_items: int = 4) -> List[Dict[str, Any]]:
    """Fetch recent US stock articles from yfinance with normalized fields & raw summary."""
    out: List[Dict[str, Any]] = []
    try:
        raw_news = yf.Ticker(ticker).news or []
        for item in raw_news:
            if not isinstance(item, dict):
                continue
            content = item.get("content") if isinstance(item.get("content"), dict) else {}
            title = item.get("title") or content.get("title") or ""
            title = " ".join(str(title).split()).strip()
            if not title:
                continue

            link = item.get("link") or ""
            if not link:
                canon = content.get("canonicalUrl")
                click = content.get("clickThroughUrl")
                if isinstance(canon, dict):
                    link = canon.get("url") or ""
                if not link and isinstance(click, dict):
                    link = click.get("url") or ""
            if not link:
                continue

            source = item.get("publisher") or ""
            if not source and isinstance(content.get("provider"), dict):
                source = content["provider"].get("displayName") or ""
            source = str(source or "Yahoo Finance").strip()

            pub_ts = 0.0
            pub_kst = ""
            raw_ts = item.get("providerPublishTime")
            raw_iso = content.get("pubDate")
            if isinstance(raw_ts, (int, float)) and raw_ts > 0:
                dt_kst = datetime.fromtimestamp(float(raw_ts), tz=KST)
                pub_ts = dt_kst.timestamp()
                pub_kst = dt_kst.isoformat(timespec="seconds")
            elif isinstance(raw_iso, str) and raw_iso:
                try:
                    dt = datetime.fromisoformat(raw_iso.replace("Z", "+00:00"))
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    dt_kst = dt.astimezone(KST)
                    pub_ts = dt_kst.timestamp()
                    pub_kst = dt_kst.isoformat(timespec="seconds")
                except Exception:
                    pass

            raw_summary = (
                item.get("summary")
                or content.get("summary")
                or content.get("description")
                or ""
            )
            raw_summary = _clean_article_text(raw_summary)[:320]

            out.append(
                {
                    "title": title,
                    "source": source,
                    "link": link,
                    "published_at_kst": pub_kst,
                    "published_ts": pub_ts,
                    "lang": "en",
                    "related_ticker": ticker,
                    "is_direct": True,
                    "raw_summary": raw_summary,
                }
            )
            if len(out) >= max_items:
                break
    except Exception as exc:
        print(f"[WARN] yfinance news failed for {ticker}: {type(exc).__name__}", file=sys.stderr)
    return out


def fetch_article_body_excerpt(url: str, fallback_desc: str = "", max_chars: int = 750) -> Tuple[str, bool]:
    """Extract clean article body paragraphs from direct publisher URLs."""
    if not url or "news.google.com/rss/articles" in url:
        fb = _clean_article_text(fallback_desc)
        return fb[:max_chars], len(fb) >= 70
    try:
        resp = requests.get(url, headers=BROWSER_HEADERS, timeout=8)
        if resp.status_code == 200 and resp.text:
            soup = BeautifulSoup(resp.text, "lxml")
            for bad in soup.select("script, style, nav, header, footer, figcaption, .caption, .ad"):
                bad.decompose()
            paras = soup.select(
                "article p, .story-news p, .news_cnt_detail_wrap p, .ArticleBody-articleBody p, .caas-body p"
            )
            if not paras:
                paras = soup.select("p")
            chunks: List[str] = []
            total_len = 0
            for p in paras:
                txt = _clean_article_text(p.get_text(" ", strip=True))
                if len(txt) < 35:
                    continue
                # Skip duplicate photo captions often containing '간담회에서 발언하고 있다' / '제공'
                if any(cap in txt for cap in ("발언하고 있다.", "사진=", "연합뉴스 자료사진", "제공=")):
                    continue
                chunks.append(txt)
                total_len += len(txt)
                if total_len >= max_chars:
                    break
            body = " ".join(chunks).strip()
            if len(body) >= 90:
                return body[:max_chars].strip(), True
    except Exception:
        pass
    fb = _clean_article_text(fallback_desc)
    return fb[:max_chars].strip(), len(fb) >= 70


def deduplicate_articles(raw_articles: List[Dict[str, Any]], now_ts: float) -> List[Dict[str, Any]]:
    """Prefer direct RSS articles (body-extractable) and drop duplicate topics across outlets."""
    ordered = sorted(
        raw_articles,
        key=lambda a: (1 if a.get("is_direct") else 0, float(a.get("published_ts") or 0.0)),
        reverse=True,
    )
    kept: List[Dict[str, Any]] = []
    seen_exact = set()
    seen_links = set()
    kept_tokens: List[set] = []

    for art in ordered:
        title = str(art.get("title") or "")
        norm = _normalize_title_key(title)[:36]
        link = str(art.get("link") or "")
        if not norm or norm in seen_exact or (link and link in seen_links):
            continue
        pub_ts = float(art.get("published_ts") or 0.0)
        if pub_ts > 0 and art.get("category") != "RADAR_PICKS" and (now_ts - pub_ts) > 84 * 3600:
            continue

        toks = _title_tokens(title)
        is_dup_topic = False
        if toks:
            for prev_toks in kept_tokens:
                overlap = toks & prev_toks
                min_len = min(len(toks), len(prev_toks))
                if len(overlap) >= 3 or (min_len >= 2 and (len(overlap) / min_len) >= 0.55):
                    is_dup_topic = True
                    break
        if is_dup_topic:
            continue

        seen_exact.add(norm)
        if link:
            seen_links.add(link)
        kept_tokens.append(toks)
        kept.append(art)
    return kept


def compute_impact_score(
    article: Dict[str, Any], all_articles: List[Dict[str, Any]], now_ts: float
) -> int:
    text = f"{article.get('title', '')} {article.get('raw_summary', '')[:120]}"
    low = text.lower()
    score = 0
    for kw, weight in HIGH_IMPACT_KEYWORDS:
        if kw.lower() in low:
            score += weight

    pub_ts = float(article.get("published_ts") or 0.0)
    if pub_ts > 0 and now_ts > pub_ts:
        age_hours = (now_ts - pub_ts) / 3600.0
        if age_hours <= 12.0:
            score += 20
        elif age_hours <= 24.0:
            score += 10

    if article.get("category") == "RADAR_PICKS":
        score += 8
    if article.get("is_direct"):
        score += 6
    return min(100, score)


def _infer_direction(title: str) -> str:
    low = str(title or "").lower()
    bear = sum(1 for k in BEARISH_HINTS if k.lower() in low)
    bull = sum(1 for k in BULLISH_HINTS if k.lower() in low)
    if bear > bull:
        return "BEARISH"
    if bull > bear:
        return "BULLISH"
    return "MIXED"


def _rule_why_it_matters(article: Dict[str, Any]) -> str:
    cat = article.get("category")
    if cat == "MACRO_FX":
        return "금리·환율 변동은 환노출 미국 ETF(S&P500·나스닥·배당다우)와 국채(0085N0) 단가 및 B안 틸팅에 직접 영향을 줍니다."
    if cat == "GOLD_BOND_DIV":
        return "금·국채·배당 관련 이슈는 포트폴리오의 방어 코어(411060·0085N0·458730) 비중과 지정가 전략 점검 포인트입니다."
    if cat == "RADAR_PICKS":
        tkr = article.get("related_ticker") or ""
        return f"레이더 포착 종목({tkr}) 관련 핵심 이슈입니다. C안 분할 진입 전 펀더멘털 훼손 여부를 확인하세요."
    return "미국 대표 지수(S&P500·나스닥100) 흐름에 영향을 줄 수 있는 주요 헤드라인입니다. 장기 분할매수 원칙을 유지하세요."


def _trim_sentences(text: str, max_len: int = 240) -> str:
    clean = " ".join(str(text or "").split()).strip()
    if len(clean) <= max_len:
        return clean
    cut = clean[:max_len]
    for sep in (". ", "다. ", "했다. "):
        pos = cut.rfind(sep)
        if pos >= 80:
            return cut[: pos + len(sep)].strip()
    return cut.rstrip() + "…"


def _build_fallback_summary(article: Dict[str, Any]) -> Tuple[str, str]:
    """Use real body excerpt whenever available; only fall back to rule checkpoint if empty."""
    body = str(article.get("body_excerpt") or article.get("raw_summary") or "").strip()
    if len(body) >= 70:
        return _trim_sentences(body, max_len=260), "BODY_EXCERPT"
    return _rule_why_it_matters(article), "RULE"


def _parse_gemini_news_json(text: str) -> Optional[Dict[str, Any]]:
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
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def enrich_news_with_gemini(
    articles: List[Dict[str, Any]],
    core_market: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    api_key: str,
    model: str,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """Single-call Gemini synthesis grounded in real article body excerpts."""
    subset = articles[:12]
    blocks = []
    for idx, a in enumerate(subset):
        cat_lbl = CATEGORY_META.get(a.get("category", ""), {}).get("label", a.get("category", ""))
        rel = f" [{a['related_ticker']}]" if a.get("related_ticker") else ""
        body_snippet = str(a.get("body_excerpt") or a.get("raw_summary") or "").strip()[:360]
        body_line = f"  본문: {body_snippet}" if body_snippet else "  본문: (발췌 없음)"
        blocks.append(
            f"[{idx}] ({cat_lbl}{rel}, {a.get('source', '')}) 제목: {a.get('title', '')}\n{body_line}"
        )

    li = core_market.get("leading_indicators") or {}
    macro = core_market.get("macro") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    prompt = (
        "당신은 한국 개인 장기 ETF 분할매수 투자자(코어 5종: 미국S&P500·미국나스닥100·미국배당다우·KRX금현물·미국10년국채(H))를 "
        "돕는 금융 뉴스 에디터입니다.\n"
        "아래 기사의 **제목과 실제 본문 발췌**를 읽고, 반드시 지정된 JSON 스키마로만 응답하세요.\n\n"
        "[절대 규칙]\n"
        "1. article_summaries 작성 시 **절대 제목을 말만 바꿔 그대로 반복하지 마세요.**\n"
        "2. 반드시 **본문 발췌에 나온 구체적 수치(%, bp, 금액, 시점), 배경/원인, 핵심 발언**을 담아 2~3문장으로 알차게 요약하세요.\n"
        "3. 본문 발췌가 영문인 경우 자연스러운 한국어로 번역·요약하고, 본문이 없는 기사만 '내 ETF 투자 체크포인트'를 덧붙이세요.\n"
        "4. 모든 영문 기사(CNBC·Yahoo 등) 제목은 translated_titles에 자연스러운 한국어 제목으로 번역하세요.\n\n"
        f"[현재 거시 국면]\n"
        f"- 신용(HYG/IEF): {li.get('credit_risk', {}).get('badge', '-')}\n"
        f"- HMM 국면: {hmm.get('dominant_label', '-')} (위기 확률 {hmm.get('crisis_prob_pct', '-')}%)\n"
        f"- 원/달러(KRW=X): {macro.get('KRW=X', {}).get('value', '-')}\n\n"
        "[기사 목록 + 본문 발췌]\n" + "\n".join(blocks) + "\n\n"
        "응답 JSON 스키마:\n"
        "{\n"
        '  "market_lines": [\n'
        '    "미국 증시 핵심 요약 1줄 (구체적 수치·이슈 포함)",\n'
        '    "금리·환율·거시 핵심 요약 1줄 (구체적 수치·이슈 포함)",\n'
        '    "금·채권·코어/레이더 흐름 요약 1줄"\n'
        "  ],\n"
        '  "core5_impact": "내 코어 5종 장기 분할매수 관점 한 줄 코멘트",\n'
        '  "big_news": [\n'
        "    {\n"
        '      "index": 0,\n'
        '      "impact_level": "CRITICAL 또는 HIGH",\n'
        '      "direction": "BULLISH 또는 BEARISH 또는 MIXED",\n'
        '      "headline_ko": "간결한 한글 제목 (35자 내외)",\n'
        '      "why_it_matters": "내 ETF 포트폴리오에 미치는 영향 1문장 (구체적 자산 언급)"\n'
        "    }\n"
        "  ],\n"
        '  "translated_titles": { "영문기사인덱스문자열": "자연스러운 한글 제목" },\n'
        '  "article_summaries": { "0": "본문 수치·배경이 담긴 2~3문장 한국어 요약", "1": "..." }\n'
        "}\n"
        "big_news는 서로 다른 주제의 가장 파급력이 큰 기사 2~3개를 선정하세요."
    )

    candidates_models = [model]
    for fb in ("gemini-helium", "gemini-4-hydrogen", "gemini-flash-lite-latest", "gemini-3.5-flash-lite"):
        if fb not in candidates_models:
            candidates_models.append(fb)

    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.25,
            "maxOutputTokens": 4096,
        },
    }

    for active_model in candidates_models:
        url = f"{GEMINI_API_BASE}/{active_model}:generateContent"
        try:
            resp = requests.post(url, headers=headers, json=body, timeout=45)
            if resp.status_code in (404, 429, 500, 502, 503, 504):
                print(f"[WARN] News Gemini {active_model} HTTP {resp.status_code}; trying fallback", file=sys.stderr)
                continue
            if resp.status_code != 200:
                print(f"[WARN] News Gemini HTTP {resp.status_code} ({active_model})", file=sys.stderr)
                return None, active_model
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
            parsed = _parse_gemini_news_json(raw_text)
            if parsed and isinstance(parsed.get("market_lines"), list):
                return parsed, active_model
            print(f"[WARN] News Gemini JSON parse failed ({active_model})", file=sys.stderr)
        except requests.exceptions.RequestException as exc:
            print(f"[WARN] News Gemini error ({active_model}): {type(exc).__name__}", file=sys.stderr)
            continue
        except Exception as exc:
            print(f"[WARN] News Gemini unexpected ({active_model}): {type(exc).__name__}", file=sys.stderr)
            return None, active_model
    return None, model


def build_market_news() -> Dict[str, Any]:
    now_kst = datetime.now(KST)
    now_ts = now_kst.timestamp()
    core_market = _load_json_safe(config.CORE_MARKET_JSON)
    radar_signals = _load_json_safe(config.RADAR_SIGNALS_JSON)
    longterm_ts = _load_json_safe(config.LONGTERM_TS_JSON)

    raw_articles: List[Dict[str, Any]] = []

    # 1. Direct rich RSS feeds (Yonhap, Maeil Business, CNBC)
    raw_articles.extend(fetch_direct_rss_articles())

    # 2. Dynamic Radar Picks news (top 3 strong opportunities >= 75)
    strong_ops = (radar_signals.get("strong_opportunities") or [])[:3]
    for op in strong_ops:
        if not isinstance(op, dict) or not op.get("ticker"):
            continue
        tkr = str(op["ticker"])
        if str(op.get("asset_type") or "") == "US_STOCK":
            for item in fetch_yf_news_items(tkr, max_items=3):
                raw_articles.append(
                    {**item, "category": "RADAR_PICKS", "category_label": CATEGORY_META["RADAR_PICKS"]["label"]}
                )
        else:
            kw = _clean_kr_etf_keyword(str(op.get("name") or ""), str(op.get("category") or ""))
            for item in fetch_google_news_rss(f"{kw} when:7d", max_items=3):
                raw_articles.append(
                    {
                        **item,
                        "related_ticker": tkr,
                        "category": "RADAR_PICKS",
                        "category_label": CATEGORY_META["RADAR_PICKS"]["label"],
                    }
                )

    # 3. Google News Korean RSS fallback ONLY if a core category has < 3 direct articles
    prelim_dedup = deduplicate_articles(raw_articles, now_ts)
    for cat_key in ("US_EQUITY", "MACRO_FX", "GOLD_BOND_DIV"):
        cat_count = sum(1 for a in prelim_dedup if a.get("category") == cat_key)
        if cat_count < 3:
            meta = CATEGORY_META[cat_key]
            for item in fetch_google_news_rss(meta["query"], max_items=5):
                raw_articles.append({**item, "category": cat_key, "category_label": meta["label"]})

    # 4. Final topic deduplication & cap per category (max 7 each -> clean ~24 total)
    all_deduped = deduplicate_articles(raw_articles, now_ts)
    for art in all_deduped:
        art["impact_score"] = compute_impact_score(art, all_deduped, now_ts)
        art["is_big_news"] = False
        art["impact_level"] = "NORMAL"
        art["direction"] = _infer_direction(art.get("title", ""))
        art["why_it_matters"] = ""
        art["title_ko"] = ""
        art["summary_ko"] = ""
        art["summary_source"] = "RULE"
        art["body_excerpt"] = ""
        art["has_real_body"] = False

    selected: List[Dict[str, Any]] = []
    for cat_key in ("MACRO_FX", "US_EQUITY", "GOLD_BOND_DIV", "RADAR_PICKS"):
        cat_items = [a for a in all_deduped if a.get("category") == cat_key]
        cat_items.sort(key=lambda a: (a.get("impact_score", 0), float(a.get("published_ts") or 0.0)), reverse=True)
        selected.extend(cat_items[:6])

    # Sort selected for Gemini body priority
    selected.sort(key=lambda a: (1 if a.get("is_direct") else 0, a.get("impact_score", 0)), reverse=True)

    # 5. Extract real article body excerpts concurrently for direct publisher URLs
    with ThreadPoolExecutor(max_workers=6) as pool:
        future_map = {
            pool.submit(
                fetch_article_body_excerpt,
                str(art.get("link") or ""),
                str(art.get("raw_summary") or ""),
                750,
            ): art
            for art in selected
        }
        for fut in as_completed(future_map):
            art = future_map[fut]
            try:
                excerpt, has_body = fut.result()
                art["body_excerpt"] = excerpt[:360]
                art["has_real_body"] = bool(has_body)
            except Exception:
                pass

    # Re-sort so body-rich high-impact articles come first for Gemini
    selected.sort(
        key=lambda a: (1 if a.get("has_real_body") else 0, a.get("impact_score", 0), float(a.get("published_ts") or 0.0)),
        reverse=True,
    )

    # 6. Optional single-call Gemini body-grounded synthesis
    gemini_api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    gemini_model = os.environ.get("GEMINI_MODEL", "gemini-helium").strip() or "gemini-helium"
    ai_data: Optional[Dict[str, Any]] = None
    active_model = gemini_model
    if gemini_api_key and selected:
        ai_data, active_model = enrich_news_with_gemini(
            selected, core_market, longterm_ts, gemini_api_key, gemini_model
        )

    daily_briefing: Dict[str, Any] = {
        "market_lines": [],
        "core5_impact": "",
        "ai_generated": False,
    }
    big_news_out: List[Dict[str, Any]] = []

    if ai_data:
        m_lines = [str(x).strip() for x in (ai_data.get("market_lines") or []) if str(x).strip()][:3]
        daily_briefing = {
            "market_lines": m_lines,
            "core5_impact": str(ai_data.get("core5_impact") or "").strip(),
            "ai_generated": bool(m_lines),
        }
        trans = ai_data.get("translated_titles") or {}
        if isinstance(trans, dict):
            for k, v in trans.items():
                try:
                    idx = int(k)
                    if 0 <= idx < len(selected) and isinstance(v, str) and v.strip():
                        selected[idx]["title_ko"] = v.strip()
                except (TypeError, ValueError):
                    continue

        art_sums = ai_data.get("article_summaries") or {}
        if isinstance(art_sums, dict):
            for k, v in art_sums.items():
                try:
                    idx = int(k)
                    if 0 <= idx < len(selected) and isinstance(v, str) and len(v.strip()) >= 20:
                        selected[idx]["summary_ko"] = v.strip()
                        selected[idx]["summary_source"] = "AI_BODY" if selected[idx].get("has_real_body") else "AI"
                except (TypeError, ValueError):
                    continue

        used_indices = set()
        for b in (ai_data.get("big_news") or [])[:3]:
            if not isinstance(b, dict):
                continue
            try:
                idx = int(b.get("index"))
            except (TypeError, ValueError):
                continue
            if not (0 <= idx < len(selected)) or idx in used_indices:
                continue
            used_indices.add(idx)
            art = selected[idx]
            level = str(b.get("impact_level") or "HIGH").upper()
            level = level if level in ("CRITICAL", "HIGH") else "HIGH"
            direction = str(b.get("direction") or "MIXED").upper()
            direction = direction if direction in ("BULLISH", "BEARISH", "MIXED") else "MIXED"
            headline_ko = str(b.get("headline_ko") or "").strip()
            why = str(b.get("why_it_matters") or "").strip() or _rule_why_it_matters(art)

            art["is_big_news"] = True
            art["impact_level"] = level
            art["direction"] = direction
            art["why_it_matters"] = why
            if headline_ko:
                art["title_ko"] = headline_ko
            big_news_out.append(dict(art))

    # Body-first fallback for any article without an AI summary
    for art in selected:
        if not str(art.get("summary_ko") or "").strip():
            fb_sum, fb_src = _build_fallback_summary(art)
            art["summary_ko"] = fb_sum
            art["summary_source"] = fb_src

    # Keep big_news_out synced with finalized summary_ko/summary_source
    for idx_b, bn in enumerate(big_news_out):
        match = next((a for a in selected if a.get("link") == bn.get("link")), None)
        if match:
            big_news_out[idx_b] = dict(match)

    # Rule-based Big News fallback if AI didn't pick any
    if not big_news_out and selected:
        candidates = [a for a in selected if a.get("impact_score", 0) >= 30][:2] or [selected[0]]
        for art in candidates:
            level = "CRITICAL" if int(art.get("impact_score", 0)) >= 55 else "HIGH"
            art["is_big_news"] = True
            art["impact_level"] = level
            art["why_it_matters"] = _rule_why_it_matters(art)
            big_news_out.append(dict(art))

    # Final ordering: Big News first, body-backed next, newest first
    selected.sort(
        key=lambda a: (
            1 if a.get("is_big_news") else 0,
            1 if a.get("impact_level") == "CRITICAL" else 0,
            1 if a.get("has_real_body") else 0,
            float(a.get("published_ts") or 0.0),
        ),
        reverse=True,
    )

    body_count = sum(1 for a in selected if a.get("has_real_body"))
    category_counts: Dict[str, int] = {
        "ALL": len(selected),
        "BIG": len(big_news_out),
    }
    for cat_key in CATEGORY_META:
        category_counts[cat_key] = sum(1 for a in selected if a.get("category") == cat_key)

    return {
        "schema_version": "1.1",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "ai_context": {
            "enabled": bool(gemini_api_key),
            "model": active_model,
            "briefing_generated": bool(daily_briefing.get("ai_generated")),
            "real_body_count": body_count,
        },
        "daily_briefing": daily_briefing,
        "big_news": big_news_out,
        "category_counts": category_counts,
        "articles": selected,
    }


def main() -> int:
    config.DOCS_DATA_DIR.mkdir(parents=True, exist_ok=True)
    payload = build_market_news()
    with config.MARKET_NEWS_JSON.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)

    size_kb = config.MARKET_NEWS_JSON.stat().st_size / 1024.0
    cc = payload["category_counts"]
    print(f"[OK] Wrote {config.MARKET_NEWS_JSON} ({size_kb:.1f} KB)")
    print(
        f"Total: {cc.get('ALL', 0)} (Real body: {payload['ai_context']['real_body_count']}) | "
        f"Big News: {cc.get('BIG', 0)} | US: {cc.get('US_EQUITY', 0)} | "
        f"Macro: {cc.get('MACRO_FX', 0)} | Gold/Bond/Div: {cc.get('GOLD_BOND_DIV', 0)} | "
        f"Radar: {cc.get('RADAR_PICKS', 0)}"
    )
    print(f"AI Briefing: {payload['ai_context']}")
    for bn in payload["big_news"]:
        print(
            f"  [BIG:{bn['impact_level']}/{bn['direction']}] "
            f"{bn.get('title_ko') or bn.get('title')} ({bn.get('source')})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
