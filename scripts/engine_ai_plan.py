"""Engine 5: Daily Gemini AI Allocation Plan -> docs/data/ai_allocation.json.

Synthesizes Core 5 signals, leading indicators, FRED macro cross-validation,
HMM regime, Opportunity Radar top picks, and daily news briefing into a
normalized allocation proposal for Plan C (Gemini AI).

Safety policy:
- Anti-all-in cap ONLY: each Core 5 ticker <= 45.0%, optional radar_pick <= 25.0%,
  total strictly normalized to 100.0%.
- NO crisis/credit-crunch hard-block (UI displays a crimson warning banner
  recommending Plan A while still showing Plan C orders).
- Never leaks GEMINI_API_KEY into URLs, logs, or JSON outputs.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import config

KST = timezone(timedelta(hours=9))
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_GEMINI_MODEL = "gemini-helium"
GEMINI_FALLBACK_CHAIN: Tuple[str, ...] = (
    "gemini-helium",
    "gemini-4-hydrogen",
    "gemini-flash-lite-latest",
    "gemini-3.5-flash-lite",
)

CORE_MAX_WEIGHT = 45.0
RADAR_MAX_WEIGHT = 25.0
CORE_TICKERS: List[str] = [item["ticker"] for item in config.CORE_ETFS]
VALID_STANCES = {"DEFENSIVE", "BALANCED", "OPPORTUNISTIC"}


def _load_json_safe(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)


def _normalize_weights(
    raw_core: Dict[str, Any],
    raw_radar: Optional[Dict[str, Any]],
    strong_by_ticker: Dict[str, Dict[str, Any]],
) -> Tuple[Dict[str, float], Optional[Dict[str, Any]]]:
    """Enforce anti-all-in caps (core <= 45%, radar <= 25%) and normalize sum to 100.0%."""
    core_w: Dict[str, float] = {}
    for etf in config.CORE_ETFS:
        t = etf["ticker"]
        val = raw_core.get(t) if isinstance(raw_core, dict) else None
        try:
            num = float(val) if val is not None else etf["default_weight"] * 100.0
        except (TypeError, ValueError):
            num = etf["default_weight"] * 100.0
        if num < 0 or num != num:  # NaN guard
            num = 0.0
        core_w[t] = min(CORE_MAX_WEIGHT, max(0.0, num))

    radar_pick: Optional[Dict[str, Any]] = None
    if isinstance(raw_radar, dict):
        rt = str(raw_radar.get("ticker", "")).strip()
        if rt and rt in strong_by_ticker:
            try:
                rw = float(raw_radar.get("weight_pct", 0.0))
            except (TypeError, ValueError):
                rw = 0.0
            if rw > 0 and rw == rw:
                rw = min(RADAR_MAX_WEIGHT, max(0.0, rw))
                meta = strong_by_ticker[rt]
                reason = str(raw_radar.get("reason", "")).strip()
                if not reason:
                    reason = str(meta.get("summary_reason", "")).strip() or "레이더 75점 이상 상위 종목"
                radar_pick = {
                    "ticker": rt,
                    "name": meta.get("name", rt),
                    "asset_type": meta.get("asset_type", ""),
                    "currency": meta.get("currency", "KRW"),
                    "total_score": meta.get("total_score"),
                    "weight_pct": round(rw, 2),
                    "reason": reason[:180],
                }

    # Ensure there is positive core mass if all zeros
    if sum(core_w.values()) <= 0:
        for etf in config.CORE_ETFS:
            core_w[etf["ticker"]] = min(CORE_MAX_WEIGHT, etf["default_weight"] * 100.0)

    # Iteratively normalize (core + radar) to 100.0 while respecting caps
    caps: Dict[str, float] = {t: CORE_MAX_WEIGHT for t in CORE_TICKERS}
    weights: Dict[str, float] = dict(core_w)
    radar_key = "__RADAR__"
    if radar_pick is not None:
        caps[radar_key] = RADAR_MAX_WEIGHT
        weights[radar_key] = float(radar_pick["weight_pct"])

    # If sum exceeds 100, scale down proportionally first
    total = sum(weights.values())
    if total > 0:
        scale = 100.0 / total
        for k in list(weights.keys()):
            weights[k] = min(caps[k], weights[k] * scale)

    # Water-filling redistribution so total reaches 100.0 without exceeding any cap
    for _ in range(12):
        total = sum(weights.values())
        diff = 100.0 - total
        if abs(diff) < 1e-4:
            break
        if diff > 0:
            room = {k: max(0.0, caps[k] - weights[k]) for k in weights}
            total_room = sum(room.values())
            if total_room <= 1e-6:
                break
            # Distribute proportional to current positive weights (or room if zero)
            base_mass = {
                k: (weights[k] if weights[k] > 0 else 1.0)
                for k in weights
                if room[k] > 1e-6
            }
            sum_base = sum(base_mass.values()) or 1.0
            for k, bm in base_mass.items():
                add = min(room[k], diff * (bm / sum_base))
                weights[k] += add
        else:
            excess = -diff
            reducible = {k: weights[k] for k in weights if weights[k] > 1e-6}
            total_red = sum(reducible.values())
            if total_red <= 1e-6:
                break
            for k, rv in reducible.items():
                sub = min(rv, excess * (rv / total_red))
                weights[k] -= sub

    # Round to 1 decimal place and fix residual on largest uncapped core ticker
    rounded_core: Dict[str, float] = {}
    for t in CORE_TICKERS:
        rounded_core[t] = round(min(CORE_MAX_WEIGHT, max(0.0, weights[t])), 1)

    if radar_pick is not None:
        rw_final = round(min(RADAR_MAX_WEIGHT, max(0.0, weights[radar_key])), 1)
        if rw_final <= 0:
            radar_pick = None
        else:
            radar_pick["weight_pct"] = rw_final

    radar_sum = float(radar_pick["weight_pct"]) if radar_pick else 0.0
    residual = round(100.0 - (sum(rounded_core.values()) + radar_sum), 1)
    if abs(residual) >= 0.1:
        candidates = sorted(
            CORE_TICKERS,
            key=lambda t: rounded_core[t],
            reverse=True,
        )
        for t in candidates:
            new_val = round(rounded_core[t] + residual, 1)
            if 0.0 <= new_val <= CORE_MAX_WEIGHT:
                rounded_core[t] = new_val
                break
        else:
            # Spread residual across any eligible core tickers
            step = 0.1 if residual > 0 else -0.1
            steps_left = int(round(abs(residual) * 10))
            for _ in range(steps_left):
                for t in candidates:
                    cand = round(rounded_core[t] + step, 1)
                    if 0.0 <= cand <= CORE_MAX_WEIGHT:
                        rounded_core[t] = cand
                        break

    return rounded_core, radar_pick


def _build_deterministic_fallback(
    core_market: Dict[str, Any],
    radar_signals: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    strong_ops: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Safe rule-based fallback if Gemini API is unavailable."""
    flags = core_market.get("regime_flags") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    credit_alert = bool(flags.get("credit_crunch_alert"))
    hmm_alert = bool(hmm.get("crisis_alert") or float(hmm.get("crisis_prob_pct") or 0.0) >= 60.0)
    gold_overheat = bool(flags.get("krx_gold_overheated"))

    if credit_alert or hmm_alert:
        stance = "DEFENSIVE"
        raw_core = {
            "379800": 28.0,
            "379810": 17.0,
            "458730": 20.0,
            "411060": 10.0 if gold_overheat else 15.0,
            "0085N0": 25.0 if gold_overheat else 20.0,
        }
        headline = "변동성·리스크 경계 국면: 방어 코어 비중 상향(정량 폴백)"
        rationale = [
            "거시 리스크 지표가 높아 미국배당다우·미국10년국채(H) 등 방어 코어 비중을 높였습니다.",
            "단일 종목 45% 상한 가드레일을 적용해 극단적 쏠림을 방지했습니다.",
            "Gemini API 응답 불가로 정량 규칙 기반 폴백 배분안을 표시합니다.",
        ]
        raw_radar = None
    elif flags.get("defensive_core_boost"):
        stance = "BALANCED"
        raw_core = {
            "379800": 32.0,
            "379810": 20.0,
            "458730": 18.0,
            "411060": 10.0 if gold_overheat else 15.0,
            "0085N0": 20.0 if gold_overheat else 15.0,
        }
        headline = "경기 둔화 관찰 국면: 성장·방어 균형 배분(정량 폴백)"
        rationale = [
            "선행지표의 방어 선호 신호를 반영해 주식과 방어 자산의 균형을 유지합니다.",
            "KRX 금현물 괴리율 과열 시 금 비중을 줄여 채권으로 완충했습니다.",
            "Gemini API 응답 불가로 정량 규칙 기반 폴백 배분안을 표시합니다.",
        ]
        raw_radar = None
    else:
        stance = "OPPORTUNISTIC"
        raw_core = {
            "379800": 30.0,
            "379810": 25.0,
            "458730": 15.0,
            "411060": 10.0 if gold_overheat else 15.0,
            "0085N0": 10.0 if gold_overheat else 5.0,
        }
        headline = "안정 국면: 코어 성장 + 기회포착 병행(정량 폴백)"
        rationale = [
            "미국 지수 코어 중심(S&P500·나스닥100)으로 장기 복리 성장을 추구합니다.",
            "단일 종목 45%·레이더 25% 상한 가드레일을 적용했습니다.",
            "Gemini API 응답 불가로 정량 규칙 기반 폴백 배분안을 표시합니다.",
        ]
        raw_radar = None
        if strong_ops:
            top = strong_ops[0]
            raw_radar = {
                "ticker": top["ticker"],
                "weight_pct": 10.0,
                "reason": str(top.get("summary_reason", "")) or "레이더 75점 이상 최상위 후보",
            }

    strong_by_ticker = {item["ticker"]: item for item in strong_ops if item.get("ticker")}
    core_w, radar_pick = _normalize_weights(raw_core, raw_radar, strong_by_ticker)

    return {
        "ai_generated": False,
        "model": "rule-fallback",
        "headline": headline,
        "market_stance": stance,
        "core_weights_pct": core_w,
        "radar_pick": radar_pick,
        "rationale": rationale,
    }


def _parse_gemini_plan_json(raw_text: str) -> Optional[Dict[str, Any]]:
    text = (raw_text or "").strip()
    if not text:
        return None
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None
    try:
        parsed = json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    if not isinstance(parsed.get("core_weights_pct"), dict):
        return None
    return parsed


def _build_prompt(
    core_market: Dict[str, Any],
    strong_ops: List[Dict[str, Any]],
    longterm_ts: Dict[str, Any],
    market_news: Dict[str, Any],
) -> str:
    core_lines = []
    for etf in config.CORE_ETFS:
        t = etf["ticker"]
        matched = next(
            (e for e in (core_market.get("core_etfs") or []) if e.get("ticker") == t),
            {},
        )
        prx = matched.get("proxy") or {}
        mom = (prx.get("momentum_13612w") or {}).get("score_pct")
        core_lines.append(
            f"- {t} ({etf['short_name']}, {etf['role']}): "
            f"신호={matched.get('signal_level', 0)}단계({matched.get('signal_label', '평시')}), "
            f"본토MDD={prx.get('mdd_52w_pct')}%, RSI={prx.get('rsi_14')}, "
            f"200일이격={prx.get('disparity_200_pct')}%, 13612W={mom}, "
            f"환율이중할인={matched.get('fx_double_discount', False)}"
        )

    leading = core_market.get("leading_indicators") or {}
    lead_lines = [
        f"- 신용(HYG/IEF): {(leading.get('credit_risk') or {}).get('badge')} ({(leading.get('credit_risk') or {}).get('value')})",
        f"- 금리차(10Y-3M): {(leading.get('yield_spread') or {}).get('badge')} ({(leading.get('yield_spread') or {}).get('value')}%p)",
        f"- 시장폭(RSP/SPY): {(leading.get('market_breadth') or {}).get('badge')} ({(leading.get('market_breadth') or {}).get('value')})",
        f"- 구리/금(×1000): {(leading.get('copper_gold_ratio') or {}).get('badge')} ({(leading.get('copper_gold_ratio') or {}).get('value_x1000')})",
    ]

    fred = core_market.get("fred_macro") or {}
    fred_lines = []
    for sid in ("BAMLH0A0HYM2", "T10Y2Y"):
        fobj = fred.get(sid)
        if isinstance(fobj, dict):
            fred_lines.append(f"- FRED {sid}: {fobj.get('value')}{fobj.get('unit', '')} ({fobj.get('badge')})")

    flags = core_market.get("regime_flags") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    gold_prem = core_market.get("krx_gold_premium") or {}

    radar_lines = []
    for item in strong_ops[:6]:
        radar_lines.append(
            f"- {item.get('ticker')} ({item.get('name')}, {item.get('asset_type')}, {item.get('currency')}): "
            f"총점={item.get('total_score')}, MDD={item.get('mdd_52w_pct')}%, RSI={item.get('rsi_14')}, "
            f"요약={str(item.get('summary_reason', ''))[:80]}"
        )
    if not radar_lines:
        radar_lines.append("- 현재 75점 이상 강력 기회 종목 없음 (radar_pick은 반드시 null)")

    briefing = market_news.get("daily_briefing") or {}
    news_lines = briefing.get("market_lines") or []
    news_str = "\n".join(f"- {ln}" for ln in news_lines[:3]) or "- 최신 뉴스 요약 없음"

    return f"""당신은 한국 개인 투자자의 장기 적립식 ETF 포트폴리오(코어 5종) 정량 배분을 돕는 AI 리서치 어시스턴트입니다.
아래 오늘의 시장 데이터·거시지표·기회포착 레이더·뉴스 브리핑을 종합해 **오늘 투입할 신규 자금 100%의 추천 배분 비율**을 JSON으로만 응답하세요.

[절대 준수 가드레일]
1. 코어 5종 각 종목 비중은 0~45% 사이여야 합니다(극단적 몰빵 금지: 단일 종목 45% 초과 금지).
2. radar_pick은 아래 [레이더 75점+ 후보]에 있는 ticker만 최대 1개 선택할 수 있으며, 비중은 0~25% 사이입니다. 필요 없거나 리스크가 크면 null로 두세요.
3. core_weights_pct 합계 + (radar_pick.weight_pct 또는 0) = 정확히 100이 되게 작성하세요.
4. 거시 위기/변동성 경보 중이더라도 추천 배분을 거부하지 말고, 방어 비중(배당다우/금/국채)을 적절히 조절해 실제 100% 배분안을 제시하세요.
5. 과장된 수익 약속 없이 객관적 한국어로 작성하고, 투자 권유가 아닌 참고용 분석 톤을 유지하세요.

[코어 5종 현황]
{chr(10).join(core_lines)}

[선행지표 4종 & FRED 교차검증]
{chr(10).join(lead_lines)}
{chr(10).join(fred_lines)}
- KRX 금현물 괴리율: {gold_prem.get('estimated_premium_pct')}% ({gold_prem.get('badge')})
- 신용경색 경보: {flags.get('credit_crunch_alert')} / 방어 코어 상향 신호: {flags.get('defensive_core_boost')}
- HMM 3국면 판정: {hmm.get('dominant_label', '데이터 없음')} (고변동 위기 확률 {hmm.get('crisis_prob_pct', 0)}%)

[레이더 75점+ 후보]
{chr(10).join(radar_lines)}

[오늘의 뉴스 3줄 요약]
{news_str}

[응답 JSON 스키마 - 반드시 JSON 객체만 출력]
{{
  "headline": "오늘의 AI 배분 전략 한 줄 요약 (40자 이내 한국어)",
  "market_stance": "DEFENSIVE 또는 BALANCED 또는 OPPORTUNISTIC",
  "core_weights_pct": {{
    "379800": 30,
    "379810": 20,
    "458730": 20,
    "411060": 15,
    "0085N0": 15
  }},
  "radar_pick": null,
  "rationale": [
    "근거 1 (구체적 지표 수치 언급, 한국어 1문장)",
    "근거 2 (코어 비중 조절 이유, 한국어 1문장)",
    "근거 3 (레이더 선택 또는 미선택 이유 및 리스크 관리, 한국어 1문장)"
  ]
}}
"""


def call_gemini_allocation(
    core_market: Dict[str, Any],
    strong_ops: List[Dict[str, Any]],
    longterm_ts: Dict[str, Any],
    market_news: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        print("[INFO] GEMINI_API_KEY not set; using rule-based fallback for ai_allocation.json")
        return None

    env_model = os.getenv("GEMINI_MODEL", "").strip() or DEFAULT_GEMINI_MODEL
    candidates_models = list(
        dict.fromkeys([env_model, *GEMINI_FALLBACK_CHAIN])
    )
    prompt = _build_prompt(core_market, strong_ops, longterm_ts, market_news)
    strong_by_ticker = {item["ticker"]: item for item in strong_ops if item.get("ticker")}

    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
    }
    body = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {
            "responseMimeType": "application/json",
            "temperature": 0.25,
            "maxOutputTokens": 2048,
        },
    }

    for active_model in candidates_models:
        url = f"{GEMINI_API_BASE}/{active_model}:generateContent"
        try:
            resp = requests.post(url, headers=headers, json=body, timeout=40)
            if resp.status_code in (404, 429, 500, 502, 503, 504):
                print(
                    f"[WARN] Gemini model {active_model} returned HTTP {resp.status_code}; trying fallback",
                    file=sys.stderr,
                )
                continue
            if resp.status_code != 200:
                print(
                    f"[WARN] Gemini AI plan HTTP {resp.status_code} ({active_model})",
                    file=sys.stderr,
                )
                return None

            data = resp.json()
            cands = data.get("candidates") or []
            if not cands:
                continue
            parts = cands[0].get("content", {}).get("parts") or []
            raw_text = "".join(
                str(p.get("text", ""))
                for p in parts
                if isinstance(p, dict) and not p.get("thought")
            )
            parsed = _parse_gemini_plan_json(raw_text)
            if not parsed:
                print(
                    f"[WARN] Gemini AI plan JSON parse failed ({active_model}); trying fallback",
                    file=sys.stderr,
                )
                continue

            stance = str(parsed.get("market_stance", "BALANCED")).strip().upper()
            if stance not in VALID_STANCES:
                stance = "BALANCED"

            headline = str(parsed.get("headline", "")).strip() or "Gemini AI 맞춤 분할 배분안"
            raw_rationale = parsed.get("rationale")
            rationale = (
                [str(r).strip() for r in raw_rationale if str(r).strip()][:4]
                if isinstance(raw_rationale, list)
                else []
            )
            if not rationale:
                rationale = ["오늘의 거시 지표와 코어 5종 정량 신호를 종합해 배분했습니다."]

            core_w, radar_pick = _normalize_weights(
                parsed.get("core_weights_pct") or {},
                parsed.get("radar_pick"),
                strong_by_ticker,
            )

            return {
                "ai_generated": True,
                "model": active_model,
                "headline": headline[:120],
                "market_stance": stance,
                "core_weights_pct": core_w,
                "radar_pick": radar_pick,
                "rationale": rationale,
            }
        except requests.exceptions.RequestException as exc:
            print(
                f"[WARN] Gemini AI plan request error ({active_model}): {type(exc).__name__}; trying fallback",
                file=sys.stderr,
            )
            continue
        except Exception as exc:
            print(
                f"[WARN] Gemini AI plan unexpected error ({active_model}): {type(exc).__name__}",
                file=sys.stderr,
            )
            return None

    return None


def build_ai_allocation() -> Dict[str, Any]:
    now_kst = datetime.now(KST)
    core_market = _load_json_safe(config.CORE_MARKET_JSON)
    radar_signals = _load_json_safe(config.RADAR_SIGNALS_JSON)
    longterm_ts = _load_json_safe(config.LONGTERM_TS_JSON)
    market_news = _load_json_safe(config.MARKET_NEWS_JSON)

    strong_ops = [
        item
        for item in (radar_signals.get("strong_opportunities") or [])
        if item.get("passed_fundamental", True) is not False
        and float(item.get("total_score") or 0.0) >= 75.0
    ]

    result = call_gemini_allocation(core_market, strong_ops, longterm_ts, market_news)
    if result is None:
        result = _build_deterministic_fallback(
            core_market, radar_signals, longterm_ts, strong_ops
        )

    flags = core_market.get("regime_flags") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    total_pct = round(
        sum(result["core_weights_pct"].values())
        + (float(result["radar_pick"]["weight_pct"]) if result.get("radar_pick") else 0.0),
        1,
    )

    payload: Dict[str, Any] = {
        "schema_version": "1.0",
        "generated_at_kst": now_kst.isoformat(timespec="seconds"),
        "generated_date": now_kst.strftime("%Y-%m-%d"),
        "ai_generated": bool(result["ai_generated"]),
        "model": result["model"],
        "headline": result["headline"],
        "market_stance": result["market_stance"],
        "core_weights_pct": result["core_weights_pct"],
        "radar_pick": result.get("radar_pick"),
        "rationale": result["rationale"],
        "total_weight_pct": total_pct,
        "guardrails": {
            "max_single_core_pct": CORE_MAX_WEIGHT,
            "max_radar_pct": RADAR_MAX_WEIGHT,
            "crisis_hard_block": False,
        },
        "risk_context": {
            "credit_crunch_alert": bool(flags.get("credit_crunch_alert", False)),
            "hmm_crisis_alert": bool(
                hmm.get("crisis_alert") or float(hmm.get("crisis_prob_pct") or 0.0) >= 60.0
            ),
            "hmm_crisis_prob_pct": float(hmm.get("crisis_prob_pct") or 0.0),
        },
        "disclaimer": "참고용 AI 분석 배분안이며 투자 권유가 아닙니다.",
    }
    return payload


def main() -> None:
    payload = build_ai_allocation()
    _write_json(config.AI_ALLOCATION_JSON, payload)
    radar_info = payload["radar_pick"]["ticker"] if payload.get("radar_pick") else "none"
    print(
        f"[OK] ai_allocation.json written | model={payload['model']} "
        f"| ai_generated={payload['ai_generated']} | stance={payload['market_stance']} "
        f"| sum={payload['total_weight_pct']}% | radar={radar_info}"
    )


if __name__ == "__main__":
    main()
