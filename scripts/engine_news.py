"""Engine 4: Portfolio-Tailored Market News & Big News Spotlight (Daily Batch).

Collects zero-cost, API-key-free news tailored to Core 5 ETFs, macro leading
indicators, and top Radar picks:
  - Google News Korean RSS (`hl=ko&gl=KR`) for US equity, macro/FX, gold/bond/div,
    and domestic KR Radar ETFs.
  - Yahoo Finance (`yfinance`) news for top US stock Radar picks.

Outputs `docs/data/market_news.json` with:
  - `big_news`: 1-3 highest-impact stories (animated Spotlight in UI + Home ticker)
  - `daily_briefing`: Optional single-call Gemini 3-line summary + Core 5 impact
  - `articles`: Deduped, recency-filtered articles with category & impact metadata
"""

from __future__ import annotations

import json
import os
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests
import yfinance as yf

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

HIGH_IMPACT_KEYWORDS: List[Tuple[str, int]] = [
    ("FOMC", 22),
    ("기준금리", 22),
    ("금리 인하", 20),
    ("금리 인상", 20),
    ("금리동결", 16),
    ("금리 동결", 16),
    ("CPI", 20),
    ("물가", 14),
    ("고용", 14),
    ("관세", 18),
    ("전쟁", 20),
    ("급락", 18),
    ("급등", 16),
    ("폭락", 22),
    ("사상 최고", 16),
    ("실적", 12),
    ("가이던스", 14),
    ("파월", 18),
    ("연준", 14),
    ("경기침체", 20),
    ("리세션", 20),
    ("긴급", 20),
    ("쇼크", 18),
    ("서프라이즈", 15),
    ("엔비디아", 12),
    ("디폴트", 22),
    ("환율 급등", 20),
    ("환율 급락", 20),
    ("Fed", 16),
    ("rate cut", 18),
    ("rate hike", 18),
    ("guidance", 14),
    ("earnings", 12),
    ("tariff", 18),
    ("recession", 20),
    ("plunge", 18),
    ("surge", 14),
]

BEARISH_HINTS = ("급락", "폭락", "하락", "우려", "쇼크", "침체", "리세션", "전쟁", "관세", "경고", "약세", "plunge", "drop", "warning", "downgrade")
BULLISH_HINTS = ("급등", "상승", "훈풍", "사상 최고", "회복", "인하", "기대", "호조", "서프라이즈", "돌파", "surge", "rally", "beat", "upgrade")
STOP_TOKENS = {"미국", "증시", "한국", "시장", "오늘", "내년", "올해", "전망", "상승", "하락", "뉴스", "etf", "the", "and", "for", "with"}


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
    """Turn e.g. 'ACE 베트남VN30(합성)' into a clean Korean search phrase."""
    cleaned = re.sub(r"\([^)]*\)", "", str(name or ""))
    cleaned = re.sub(
        r"\b(KODEX|TIGER|ACE|RISE|SOL|KBSTAR|HANARO|ARIRANG|PLUS|WON|TIMEFOLIO|KoAct)\b",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"\b(액티브|합성|TR|PR|H|S&P|선물|인버스|레버리지)\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = " ".join(cleaned.split()).strip()
    if len(cleaned) >= 2:
        return f"{cleaned} 증시" if category and "ETF" not in cleaned else cleaned
    return f"{category} ETF".strip() or "글로벌 ETF"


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


def fetch_google_news_rss(
    query: str, max_items: int = 8, hl: str = "ko", gl: str = "KR", timeout: int = 15
) -> List[Dict[str, Any]]:
    """Fetch public Google News RSS search results with zero API keys."""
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

            pub_ts = 0.0
            pub_kst = ""
            if pub_raw:
                try:
                    dt = parsedate_to_datetime(pub_raw)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    dt_kst = dt.astimezone(KST)
                    pub_ts = dt_kst.timestamp()
                    pub_kst = dt_kst.isoformat(timespec="seconds")
                except Exception:
                    pub_ts = 0.0
                    pub_kst = ""

            items_out.append(
                {
                    "title": title,
                    "source": source,
                    "link": link,
                    "published_at_kst": pub_kst,
                    "published_ts": pub_ts,
                    "lang": hl,
                }
            )
            if len(items_out) >= max_items:
                break
    except Exception as exc:
        print(f"[WARN] Google News RSS failed for {query}: {type(exc).__name__}", file=sys.stderr)
    return items_out


def fetch_yf_news_items(ticker: str, max_items: int = 4) -> List[Dict[str, Any]]:
    """Fetch recent US stock articles from yfinance with normalized fields."""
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
            raw_summary = " ".join(re.sub(r"<[^>]+>", " ", str(raw_summary)).split()).strip()[:240]

            out.append(
                {
                    "title": title,
                    "source": source,
                    "link": link,
                    "published_at_kst": pub_kst,
                    "published_ts": pub_ts,
                    "lang": "en",
                    "related_ticker": ticker,
                    "raw_summary": raw_summary,
                }
            )
            if len(out) >= max_items:
                break
    except Exception as exc:
        print(f"[WARN] yfinance news failed for {ticker}: {type(exc).__name__}", file=sys.stderr)
    return out


def _title_tokens(title: str) -> set:
    toks = re.findall(r"[가-힣]{2,}|[A-Za-z]{3,}|[0-9]+(?:\.[0-9]+)?%?", str(title or ""))
    return {t.lower() for t in toks if t.lower() not in STOP_TOKENS}


def compute_impact_score(
    article: Dict[str, Any], all_articles: List[Dict[str, Any]], now_ts: float
) -> int:
    title = str(article.get("title") or "")
    title_lower = title.lower()
    score = 0

    for kw, weight in HIGH_IMPACT_KEYWORDS:
        if kw.lower() in title_lower:
            score += weight

    pub_ts = float(article.get("published_ts") or 0.0)
    if pub_ts > 0 and now_ts > pub_ts:
        age_hours = (now_ts - pub_ts) / 3600.0
        if age_hours <= 12.0:
            score += 20
        elif age_hours <= 24.0:
            score += 10

    my_tokens = _title_tokens(title)
    my_source = str(article.get("source") or "")
    corroborated = False
    if my_tokens:
        for other in all_articles:
            if other is article:
                continue
            if str(other.get("source") or "") == my_source:
                continue
            overlap = my_tokens & _title_tokens(str(other.get("title") or ""))
            if len(overlap) >= 2:
                corroborated = True
                break
    if corroborated:
        score += 12

    if article.get("category") == "RADAR_PICKS":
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


def _build_rule_summary_ko(article: Dict[str, Any]) -> str:
    """Clean 2-sentence Korean fallback summary when Gemini API is unavailable."""
    src = str(article.get("source") or "언론사")
    cat_lbl = str(article.get("category_label") or "시장")
    d = str(article.get("direction") or "MIXED").upper()
    dir_txt = "긍정적(호재) 흐름" if d == "BULLISH" else ("부담(악재) 요인" if d == "BEARISH" else "양면성·관찰 이슈")
    t_disp = str(article.get("title_ko") or article.get("title") or "").strip()
    lead = f"{src} 보도({cat_lbl} · {dir_txt})로, \"{t_disp}\" 관련 소식입니다."
    if article.get("raw_summary"):
        lead += f" (원문 요약: {article['raw_summary']})"
    checkpoint = _rule_why_it_matters(article)
    return f"{lead} {checkpoint}"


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
    """Single lightweight Gemini call returning 3-line summary, Big News picks, and EN->KO titles."""
    subset = articles[:24]
    lines = []
    for idx, a in enumerate(subset):
        cat_lbl = CATEGORY_META.get(a.get("category", ""), {}).get("label", a.get("category", ""))
        rel = f" [{a['related_ticker']}]" if a.get("related_ticker") else ""
        lines.append(
            f"[{idx}] ({cat_lbl}{rel}, {a.get('source', '')}, 영향점수 {a.get('impact_score', 0)}) {a.get('title', '')}"
        )

    li = core_market.get("leading_indicators") or {}
    macro = core_market.get("macro") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    prompt = (
        "당신은 한국 개인 장기 ETF 분할매수 투자자(코어 5종: 미국S&P500·미국나스닥100·미국배당다우·KRX금현물·미국10년국채(H))를 "
        "돕는 금융 뉴스 에디터입니다.\n"
        "아래 최신 기사 목록과 현재 시장 국면을 읽고, 반드시 지정된 JSON 스키마로만 응답하세요.\n"
        "과장된 매매 권유나 확정적 수익 표현은 절대 금지합니다.\n\n"
        f"[현재 거시 국면]\n"
        f"- 신용(HYG/IEF): {li.get('credit_risk', {}).get('badge', '-')}\n"
        f"- HMM 국면: {hmm.get('dominant_label', '-')} (위기 확률 {hmm.get('crisis_prob_pct', '-')}%)\n"
        f"- 원/달러(KRW=X): {macro.get('KRW=X', {}).get('value', '-')}\n\n"
        f"[수집 기사 목록]\n" + "\n".join(lines) + "\n\n"
        "응답 JSON 스키마:\n"
        "{\n"
        '  "market_lines": [\n'
        '    "미국 증시 흐름 요약 1줄 (한국어)",\n'
        '    "금리·환율·거시 핵심 요약 1줄 (한국어)",\n'
        '    "금·채권·코어/레이더 흐름 요약 1줄 (한국어)"\n'
        "  ],\n"
        '  "core5_impact": "내 코어 5종 장기 분할매수 관점 한 줄 코멘트",\n'
        '  "big_news": [\n'
        "    {\n"
        '      "index": 0,\n'
        '      "impact_level": "CRITICAL 또는 HIGH 중 하나",\n'
        '      "direction": "BULLISH 또는 BEARISH 또는 MIXED 중 하나",\n'
        '      "headline_ko": "눈에 확 띄게 다듬은 짧은 한글 제목 (35자 내외)",\n'
        '      "why_it_matters": "내 ETF 포트폴리오에 미치는 영향 1문장"\n'
        "    }\n"
        "  ],\n"
        '  "translated_titles": { "영문기사인덱스문자열": "자연스러운 한글 제목" },\n'
        '  "article_summaries": { "0": "기사 핵심 쟁점과 투자자 체크포인트 1~2문장 한국어 요약", "1": "..." }\n'
        "}\n"
        "규칙: big_news는 가장 파급력이 큰 서로 다른 주제의 기사 2~3개만 선정하세요. "
        "article_summaries는 목록에 있는 최대한 많은 기사(최대 24개)를 각 1~2문장으로 간결히 요약하세요."
    )

    candidates_models = [model]
    for fb in ("gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-flash-latest"):
        if fb not in candidates_models:
            candidates_models.append(fb)

    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.25,
            "maxOutputTokens": 2400,
        },
    }

    for active_model in candidates_models:
        url = f"{GEMINI_API_BASE}/{active_model}:generateContent"
        try:
            resp = requests.post(url, headers=headers, json=body, timeout=25)
            if resp.status_code in (404, 429, 500, 502, 503, 504):
                print(
                    f"[WARN] News Gemini {active_model} HTTP {resp.status_code}; trying fallback",
                    file=sys.stderr,
                )
                continue
            if resp.status_code != 200:
                print(f"[WARN] News Gemini HTTP {resp.status_code} ({active_model})", file=sys.stderr)
                return None, active_model
            data = resp.json()
            candidates = data.get("candidates") or []
            if not candidates:
                continue
            parts = candidates[0].get("content", {}).get("parts") or []
            raw_text = "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict))
            parsed = _parse_gemini_news_json(raw_text)
            if parsed and isinstance(parsed.get("market_lines"), list):
                return parsed, active_model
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
    # 1. Google News Korean RSS for 3 core macro/market categories
    for cat_key in ("US_EQUITY", "MACRO_FX", "GOLD_BOND_DIV"):
        meta = CATEGORY_META[cat_key]
        items = fetch_google_news_rss(meta["query"], max_items=8)
        for item in items:
            raw_articles.append(
                {
                    **item,
                    "category": cat_key,
                    "category_label": meta["label"],
                }
            )

    # 2. Dynamic Radar Picks news (top 3 strong opportunities >= 75)
    strong_ops = (radar_signals.get("strong_opportunities") or [])[:3]
    for op in strong_ops:
        if not isinstance(op, dict) or not op.get("ticker"):
            continue
        tkr = str(op["ticker"])
        asset_type = str(op.get("asset_type") or "")
        if asset_type == "US_STOCK":
            yf_items = fetch_yf_news_items(tkr, max_items=4)
            for item in yf_items:
                raw_articles.append(
                    {
                        **item,
                        "category": "RADAR_PICKS",
                        "category_label": CATEGORY_META["RADAR_PICKS"]["label"],
                    }
                )
        else:
            kw = _clean_kr_etf_keyword(str(op.get("name") or ""), str(op.get("category") or ""))
            rss_items = fetch_google_news_rss(f"{kw} when:7d", max_items=4)
            for item in rss_items:
                raw_articles.append(
                    {
                        **item,
                        "related_ticker": tkr,
                        "category": "RADAR_PICKS",
                        "category_label": CATEGORY_META["RADAR_PICKS"]["label"],
                    }
                )

    # 3. Deduplicate & drop articles older than 72h (unless radar pick)
    deduped: List[Dict[str, Any]] = []
    seen_keys = set()
    seen_links = set()
    for art in raw_articles:
        norm_key = _normalize_title_key(art.get("title", ""))[:36]
        link = str(art.get("link") or "")
        if not norm_key or norm_key in seen_keys or (link and link in seen_links):
            continue
        pub_ts = float(art.get("published_ts") or 0.0)
        if pub_ts > 0 and art.get("category") != "RADAR_PICKS":
            if (now_ts - pub_ts) > 84 * 3600:
                continue
        seen_keys.add(norm_key)
        if link:
            seen_links.add(link)
        deduped.append(art)

    # 4. Rule-based impact scoring & initial ordering
    for art in deduped:
        art["impact_score"] = compute_impact_score(art, deduped, now_ts)
        art["is_big_news"] = False
        art["impact_level"] = "NORMAL"
        art["direction"] = _infer_direction(art.get("title", ""))
        art["why_it_matters"] = ""
        art["title_ko"] = ""
        art["summary_ko"] = ""

    # Prioritize high-impact & recent items for Gemini context window
    deduped.sort(key=lambda a: (a.get("impact_score", 0), a.get("published_ts", 0.0)), reverse=True)

    # 5. Optional single-call Gemini AI briefing + Big News curator
    gemini_api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    gemini_model = os.environ.get("GEMINI_MODEL", "gemini-flash-lite-latest").strip() or "gemini-flash-lite-latest"
    ai_data: Optional[Dict[str, Any]] = None
    active_model = gemini_model
    if gemini_api_key and deduped:
        ai_data, active_model = enrich_news_with_gemini(
            deduped, core_market, longterm_ts, gemini_api_key, gemini_model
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
                    if 0 <= idx < len(deduped) and isinstance(v, str) and v.strip():
                        deduped[idx]["title_ko"] = v.strip()
                except (TypeError, ValueError):
                    continue

        art_sums = ai_data.get("article_summaries") or {}
        if isinstance(art_sums, dict):
            for k, v in art_sums.items():
                try:
                    idx = int(k)
                    if 0 <= idx < len(deduped) and isinstance(v, str) and v.strip():
                        deduped[idx]["summary_ko"] = v.strip()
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
            if not (0 <= idx < len(deduped)) or idx in used_indices:
                continue
            used_indices.add(idx)
            art = deduped[idx]
            level = str(b.get("impact_level") or "HIGH").upper()
            if level not in ("CRITICAL", "HIGH"):
                level = "HIGH"
            direction = str(b.get("direction") or "MIXED").upper()
            if direction not in ("BULLISH", "BEARISH", "MIXED"):
                direction = "MIXED"
            headline_ko = str(b.get("headline_ko") or "").strip()
            why = str(b.get("why_it_matters") or "").strip() or _rule_why_it_matters(art)

            art["is_big_news"] = True
            art["impact_level"] = level
            art["direction"] = direction
            art["why_it_matters"] = why
            if headline_ko:
                art["title_ko"] = headline_ko
            big_news_out.append(dict(art))

    # Rule-based fallback so Big News Spotlight ALWAYS works even with zero API key
    if not big_news_out and deduped:
        candidates = [a for a in deduped if a.get("impact_score", 0) >= 30][:2] or [deduped[0]]
        for art in candidates:
            level = "CRITICAL" if int(art.get("impact_score", 0)) >= 55 else "HIGH"
            art["is_big_news"] = True
            art["impact_level"] = level
            art["why_it_matters"] = _rule_why_it_matters(art)
            big_news_out.append(dict(art))

    # Ensure EVERY article (and big_news item) has a non-empty summary_ko for accordion expand UX
    for art in deduped:
        if not str(art.get("summary_ko") or "").strip():
            art["summary_ko"] = _build_rule_summary_ko(art)
    for bn in big_news_out:
        if not str(bn.get("summary_ko") or "").strip():
            bn["summary_ko"] = _build_rule_summary_ko(bn)

    # Final article ordering: Big News first, then newest first
    deduped.sort(
        key=lambda a: (
            1 if a.get("is_big_news") else 0,
            1 if a.get("impact_level") == "CRITICAL" else 0,
            float(a.get("published_ts") or 0.0),
        ),
        reverse=True,
    )

    category_counts: Dict[str, int] = {
        "ALL": len(deduped),
        "BIG": len(big_news_out),
    }
    for cat_key in CATEGORY_META:
        category_counts[cat_key] = sum(1 for a in deduped if a.get("category") == cat_key)

    return {
        "schema_version": "1.0",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "ai_context": {
            "enabled": bool(gemini_api_key),
            "model": active_model,
            "briefing_generated": bool(daily_briefing.get("ai_generated")),
        },
        "daily_briefing": daily_briefing,
        "big_news": big_news_out,
        "category_counts": category_counts,
        "articles": deduped,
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
        f"Total: {cc.get('ALL', 0)} | Big News: {cc.get('BIG', 0)} | "
        f"US: {cc.get('US_EQUITY', 0)} | Macro: {cc.get('MACRO_FX', 0)} | "
        f"Gold/Bond/Div: {cc.get('GOLD_BOND_DIV', 0)} | Radar: {cc.get('RADAR_PICKS', 0)}"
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
