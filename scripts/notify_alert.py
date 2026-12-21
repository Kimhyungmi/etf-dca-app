"""Zero-server multi-channel alert notifier (Gmail HTML report + optional Discord webhook).

Reads locally generated JSON outputs:
  - docs/data/core_market.json
  - docs/data/radar_signals.json
  - docs/data/longterm_ts.json
  - docs/data/alert_state.json (anti-spam transition tracking; stores zero secrets)

Triggers (anti-spam):
  1. REGULAR_DCA_DAY   : KST regular buy day (default 9th, Sat->Fri / Sun->Mon), once per month
  2. NEW_STRONG_RADAR  : Strong Radar picks (>=75, F-Score pass) not present in previous state
  3. MACRO_ALERT_NEW   : Credit crunch, HMM crisis (>=60%), or KRX Gold overheat flipped False->True
  4. FORCE_TEST        : --force CLI flag or FORCE_NOTIFY=true env var
"""

from __future__ import annotations

import argparse
import html
import json
import os
import smtplib
import sys
from datetime import date, datetime, timedelta, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import config  # noqa: E402

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

KST = timezone(timedelta(hours=9))
ALERT_STATE_JSON = config.DOCS_DATA_DIR / "alert_state.json"
DEFAULT_SITE_URL = "https://kimhyungmi.github.io/etf-dca-app/"


def _load_json(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        with path.open("r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        print(f"[WARN] Failed to read {path}: {exc}", file=sys.stderr)
        return {}


def _save_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


def get_effective_regular_buy_day(year: int, month: int, configured_day: int = 9) -> int:
    day = min(28, max(1, int(configured_day)))
    target = date(year, month, day)
    dow = target.weekday()  # Mon=0 .. Sat=5, Sun=6
    if dow == 5:
        return max(1, day - 1)
    if dow == 6:
        return min(28, day + 1)
    return day


def extract_current_macro_flags(
    core_market: Dict[str, Any], longterm_ts: Dict[str, Any]
) -> Dict[str, bool]:
    flags = core_market.get("regime_flags") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    hmm_prob = float(hmm.get("crisis_prob_pct") or 0.0)
    hmm_thresh = float(hmm.get("crisis_threshold_pct") or 60.0)
    return {
        "credit_crunch_alert": bool(flags.get("credit_crunch_alert", False)),
        "hmm_crisis_alert": bool(hmm.get("crisis_alert") or hmm_prob >= hmm_thresh),
        "krx_gold_overheated": bool(
            flags.get("krx_gold_overheated")
            or (core_market.get("krx_gold_premium") or {}).get("overheated", False)
        ),
    }


def extract_strong_radar(radar_signals: Dict[str, Any]) -> List[Dict[str, Any]]:
    strong = radar_signals.get("strong_opportunities") or []
    return [
        item
        for item in strong
        if isinstance(item, dict)
        and item.get("ticker")
        and item.get("passed_fundamental") is not False
        and float(item.get("total_score") or 0.0) >= 75.0
    ]


def evaluate_triggers(
    today_kst: date,
    configured_buy_day: int,
    core_market: Dict[str, Any],
    radar_signals: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    prev_state: Dict[str, Any],
    force: bool = False,
) -> Dict[str, Any]:
    """Return trigger reasons and snapshots without side effects."""
    reasons: List[str] = []
    reason_labels: List[str] = []

    current_ym = today_kst.strftime("%Y-%m")
    effective_day = get_effective_regular_buy_day(
        today_kst.year, today_kst.month, configured_buy_day
    )
    is_regular_day = (
        today_kst.day == effective_day
        and prev_state.get("last_regular_month") != current_ym
    )
    if is_regular_day:
        reasons.append("REGULAR_DCA_DAY")
        reason_labels.append(f"정기 매수일({effective_day}일)")

    strong_items = extract_strong_radar(radar_signals)
    strong_tickers = [str(i["ticker"]) for i in strong_items]
    prev_strong = set(str(t) for t in (prev_state.get("last_strong_tickers") or []))
    new_strong_tickers = [t for t in strong_tickers if t not in prev_strong]
    if new_strong_tickers:
        reasons.append("NEW_STRONG_RADAR")
        reason_labels.append(f"레이더 75점+ 신규({', '.join(new_strong_tickers[:3])})")

    current_macro = extract_current_macro_flags(core_market, longterm_ts)
    prev_macro = prev_state.get("last_macro_flags") or {}
    macro_labels_map = {
        "credit_crunch_alert": "신용경색 경보(HYG/IEF)",
        "hmm_crisis_alert": "HMM 고변동 위기 경보",
        "krx_gold_overheated": "KRX 금현물 과열",
    }
    newly_triggered_macro = [
        key
        for key, active in current_macro.items()
        if active and not bool(prev_macro.get(key, False))
    ]
    if newly_triggered_macro:
        reasons.append("MACRO_ALERT_NEW")
        for key in newly_triggered_macro:
            reason_labels.append(macro_labels_map.get(key, key))

    if force:
        reasons.append("FORCE_TEST")
        reason_labels.append("수동 테스트 발송")

    return {
        "should_send": len(reasons) > 0,
        "reasons": reasons,
        "reason_labels": reason_labels,
        "is_regular_day": is_regular_day,
        "current_ym": current_ym,
        "effective_buy_day": effective_day,
        "strong_tickers": strong_tickers,
        "new_strong_tickers": new_strong_tickers,
        "macro_flags": current_macro,
        "newly_triggered_macro": newly_triggered_macro,
    }


def _fmt_krw(val: Any) -> str:
    try:
        return f"₩{round(float(val)):,}"
    except (TypeError, ValueError):
        return "-"


def _fmt_pct(val: Any, signed: bool = True) -> str:
    try:
        fv = float(val)
        return f"{fv:+.2f}%" if signed else f"{fv:.2f}%"
    except (TypeError, ValueError):
        return "-"


def _esc(val: Any) -> str:
    return html.escape(str(val if val is not None else ""))


def _signal_color(level: int) -> Tuple[str, str]:
    if level >= 3:
        return "#f87171", "rgba(248,113,113,0.16)"
    if level == 2:
        return "#fbbf24", "rgba(251,191,36,0.16)"
    if level == 1:
        return "#38bdf8", "rgba(56,189,248,0.16)"
    return "#94a3b8", "rgba(148,163,184,0.14)"


def build_subject(trigger_info: Dict[str, Any], today_str: str) -> str:
    labels = trigger_info.get("reason_labels") or ["시장 리포트"]
    head = " · ".join(labels[:2])
    if len(labels) > 2:
        head += f" 외 {len(labels) - 2}건"
    return f"[ETF 퀀트] {head} ({today_str})"


def build_plain_text(
    core_market: Dict[str, Any],
    radar_signals: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    trigger_info: Dict[str, Any],
    site_url: str,
    now_kst: datetime,
) -> str:
    li = core_market.get("leading_indicators") or {}
    macro = core_market.get("macro") or {}
    gold = core_market.get("krx_gold_premium") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    strong_items = extract_strong_radar(radar_signals)

    lines = [
        f"ETF 분할매수 퀀트 데일리 리포트 ({now_kst.strftime('%Y-%m-%d %H:%M')} KST)",
        f"발송 사유: {' · '.join(trigger_info.get('reason_labels') or ['리포트'])}",
        "",
        "[거시 & 레짐 요약]",
        f"- 신용(HYG/IEF): {li.get('credit_risk', {}).get('badge', '-')} ({li.get('credit_risk', {}).get('value', '-')})",
        f"- 금리차(10Y-3M): {li.get('yield_spread', {}).get('badge', '-')} ({li.get('yield_spread', {}).get('value', '-')} %p)",
        f"- 시장폭(RSP/SPY): {li.get('market_breadth', {}).get('badge', '-')} ({li.get('market_breadth', {}).get('value', '-')})",
        f"- 경기(구리/금): {li.get('copper_gold_ratio', {}).get('badge', '-')} ({li.get('copper_gold_ratio', {}).get('value', '-')})",
        f"- 원/달러(KRW=X): {macro.get('KRW=X', {}).get('value', '-')}",
        f"- KRX 금현물 괴리율: {gold.get('estimated_premium_pct', '-')}% ({gold.get('badge', '-')})",
        f"- HMM 국면: {hmm.get('dominant_label', '-')} (위기 확률 {hmm.get('crisis_prob_pct', '-')}%)",
        "",
        "[코어 5종 ETF]",
    ]
    for etf in core_market.get("core_etfs") or []:
        dom = etf.get("domestic") or {}
        bg = dom.get("buy_guide") or {}
        lines.append(
            f"- {etf.get('short_name')} ({etf.get('ticker')}): {_fmt_krw(dom.get('close'))} "
            f"({_fmt_pct(dom.get('change_1d_pct'))}) | {etf.get('signal_label', '정상')} | "
            f"-1ATR {_fmt_krw(bg.get('limit_1atr'))} / S1 {_fmt_krw(bg.get('s1'))}"
        )

    lines.append("")
    lines.append(f"[기회포착 레이더 75점+ ({len(strong_items)}종)]")
    if strong_items:
        for item in strong_items[:5]:
            price_str = (
                f"${float(item.get('close') or 0):.2f}"
                if item.get("currency") == "USD"
                else _fmt_krw(item.get("close"))
            )
            f_str = (
                "ETF면제"
                if item.get("f_score_exempt")
                else f"F:{item.get('f_score')}/{item.get('f_score_max', 6)}"
            )
            lines.append(
                f"- {item.get('name')} ({item.get('ticker')}) | {item.get('total_score')}점 | "
                f"{f_str} | {price_str} | {item.get('summary_reason', '')}"
            )
            ab = item.get("ai_briefing")
            if isinstance(ab, dict) and ab.get("news_summary"):
                lines.append(f"  AI 요약: {ab['news_summary']}")
                for b in ab.get("bull_points") or []:
                    lines.append(f"  + Bull: {b}")
                for r in ab.get("bear_points") or []:
                    lines.append(f"  - Bear: {r}")
    else:
        lines.append("- 현재 75점 이상 강력 기회 종목 없음 (B안 권장)")

    lines.append("")
    lines.append(f"대시보드 바로가기: {site_url}")
    lines.append("※ 본 메일은 개인 정량 규칙 모니터링용이며 투자 권유가 아닙니다.")
    return "\n".join(lines)


def build_html_email(
    core_market: Dict[str, Any],
    radar_signals: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    trigger_info: Dict[str, Any],
    site_url: str,
    now_kst: datetime,
) -> str:
    li = core_market.get("leading_indicators") or {}
    macro = core_market.get("macro") or {}
    gold = core_market.get("krx_gold_premium") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    strong_items = extract_strong_radar(radar_signals)
    new_set = set(trigger_info.get("new_strong_tickers") or [])

    trigger_badges_html = "".join(
        f'<span style="display:inline-block;padding:4px 10px;margin:2px 4px 2px 0;'
        f'border-radius:999px;background:rgba(56,189,248,0.16);color:#38bdf8;'
        f'border:1px solid rgba(56,189,248,0.35);font-size:12px;font-weight:700;">'
        f"{_esc(lbl)}</span>"
        for lbl in (trigger_info.get("reason_labels") or ["시장 리포트"])
    )

    hmm_prob = hmm.get("crisis_prob_pct")
    hmm_alert = bool(hmm.get("crisis_alert") or (float(hmm_prob or 0) >= 60.0))
    hmm_color = "#f87171" if hmm_alert else "#4ade80"

    def _macro_cell(label: str, value: str, badge: str, warn: bool = False) -> str:
        b_col = "#fbbf24" if warn else "#cbd5e1"
        b_bg = "rgba(251,191,36,0.14)" if warn else "rgba(148,163,184,0.14)"
        return (
            '<td style="width:50%;padding:8px;vertical-align:top;">'
            '<div style="background:#0f172a;border:1px solid #334155;border-radius:10px;padding:10px 12px;">'
            f'<div style="font-size:11px;color:#94a3b8;margin-bottom:3px;">{_esc(label)}</div>'
            f'<div style="font-size:15px;font-weight:700;color:#f8fafc;margin-bottom:4px;">{_esc(value)}</div>'
            f'<span style="display:inline-block;font-size:11px;font-weight:600;color:{b_col};'
            f'background:{b_bg};padding:2px 8px;border-radius:6px;">{_esc(badge)}</span>'
            "</div></td>"
        )

    flags = core_market.get("regime_flags") or {}
    krw_val = macro.get("KRW=X", {}).get("value")
    krw_str = f"{float(krw_val):,.1f}원" if isinstance(krw_val, (int, float)) else "-"
    gold_prem = gold.get("estimated_premium_pct")
    gold_str = f"{float(gold_prem):+.2f}%" if isinstance(gold_prem, (int, float)) else "-"
    ys_val = li.get("yield_spread", {}).get("value")
    ys_str = f"{float(ys_val):+.3f}%p" if isinstance(ys_val, (int, float)) else "-"

    core_rows_html = []
    for etf in core_market.get("core_etfs") or []:
        dom = etf.get("domestic") or {}
        bg = dom.get("buy_guide") or {}
        chg = float(dom.get("change_1d_pct") or 0.0)
        chg_color = "#4ade80" if chg >= 0 else "#f87171"
        sig_col, sig_bg = _signal_color(int(etf.get("signal_level") or 0))
        guide_str = (
            f"{_fmt_krw(bg.get('limit_1atr'))} / {_fmt_krw(bg.get('s1'))}"
            if bg.get("limit_1atr")
            else "-"
        )
        core_rows_html.append(
            "<tr>"
            f'<td style="padding:10px 8px;border-bottom:1px solid #334155;color:#f8fafc;font-size:13px;">'
            f'<strong>{_esc(etf.get("short_name"))}</strong>'
            f'<div style="font-size:11px;color:#94a3b8;">{_esc(etf.get("ticker"))}</div></td>'
            f'<td style="padding:10px 8px;border-bottom:1px solid #334155;text-align:right;font-size:13px;color:#f8fafc;">'
            f'{_fmt_krw(dom.get("close"))}'
            f'<div style="font-size:11px;color:{chg_color};">{_fmt_pct(chg)}</div></td>'
            f'<td style="padding:10px 8px;border-bottom:1px solid #334155;text-align:center;">'
            f'<span style="display:inline-block;padding:3px 8px;border-radius:999px;'
            f'font-size:11px;font-weight:700;color:{sig_col};background:{sig_bg};">'
            f'{_esc(etf.get("signal_label", "정상"))}</span></td>'
            f'<td style="padding:10px 8px;border-bottom:1px solid #334155;text-align:right;font-size:12px;color:#cbd5e1;">'
            f"{_esc(guide_str)}</td>"
            "</tr>"
        )

    radar_cards_html = []
    if strong_items:
        for item in strong_items[:4]:
            tkr = str(item.get("ticker", ""))
            price_str = (
                f"${float(item.get('close') or 0):.2f}"
                if item.get("currency") == "USD"
                else _fmt_krw(item.get("close"))
            )
            f_badge = (
                "ETF 면제"
                if item.get("f_score_exempt")
                else f"F-Score {item.get('f_score')}/{item.get('f_score_max', 6)}"
            )
            new_tag = (
                '<span style="display:inline-block;margin-left:6px;padding:1px 6px;border-radius:4px;'
                'background:rgba(52,211,153,0.2);color:#34d399;font-size:10px;font-weight:700;">NEW</span>'
                if tkr in new_set
                else ""
            )

            ai_html = ""
            ab = item.get("ai_briefing")
            if isinstance(ab, dict) and ab.get("news_summary"):
                bulls = "".join(
                    f'<div style="margin-top:2px;">• {_esc(p)}</div>'
                    for p in (ab.get("bull_points") or [])
                )
                bears = "".join(
                    f'<div style="margin-top:2px;">• {_esc(p)}</div>'
                    for p in (ab.get("bear_points") or [])
                )
                ai_html = (
                    '<div style="margin-top:10px;padding:10px;border-radius:8px;'
                    'background:rgba(139,92,246,0.10);border:1px solid rgba(167,139,250,0.35);">'
                    f'<div style="font-size:11px;font-weight:700;color:#c4b5fd;margin-bottom:4px;">'
                    f'Gemini AI 브리핑 ({_esc(ab.get("model", "gemini-flash-latest"))})</div>'
                    f'<div style="font-size:12px;color:#f1f5f9;line-height:1.5;margin-bottom:6px;">'
                    f'{_esc(ab.get("news_summary"))}</div>'
                    f'<div style="font-size:11px;color:#86efac;margin-bottom:4px;"><strong>Bull:</strong>{bulls}</div>'
                    f'<div style="font-size:11px;color:#fca5a5;"><strong>Bear:</strong>{bears}</div>'
                    "</div>"
                )

            radar_cards_html.append(
                '<div style="background:#0f172a;border:1px solid #334155;border-radius:10px;padding:12px;margin-bottom:10px;">'
                '<div style="display:flex;justify-content:space-between;align-items:center;">'
                f'<div style="font-size:14px;font-weight:700;color:#f8fafc;">{_esc(item.get("name"))} '
                f'<span style="color:#94a3b8;font-size:12px;">({_esc(tkr)})</span>{new_tag}</div>'
                f'<div style="font-size:14px;font-weight:800;color:#38bdf8;">{_esc(item.get("total_score"))}점</div>'
                "</div>"
                f'<div style="font-size:12px;color:#94a3b8;margin-top:3px;">{_esc(item.get("category"))} · {price_str} · '
                f'MDD {_esc(item.get("mdd_52w_pct"))}% · RSI {_esc(item.get("rsi_14"))} · {_esc(f_badge)}</div>'
                f'<div style="font-size:12px;color:#cbd5e1;margin-top:6px;line-height:1.5;">'
                f'{_esc(item.get("summary_reason", ""))}</div>'
                f"{ai_html}"
                "</div>"
            )
    else:
        radar_cards_html.append(
            '<div style="background:#0f172a;border:1px dashed #334155;border-radius:10px;'
            'padding:14px;color:#94a3b8;font-size:13px;">'
            "현재 F-Score 통과 및 75점 이상 강력 기회 종목이 없습니다. 억지 진입 없이 B안(정량 틸팅)을 권장합니다."
            "</div>"
        )

    c_plan_notice = ""
    if flags.get("credit_crunch_alert") or hmm_alert:
        c_plan_notice = (
            '<div style="background:rgba(248,113,113,0.14);border:1px solid rgba(248,113,113,0.4);'
            'border-radius:10px;padding:10px 12px;color:#fecaca;font-size:12px;margin-bottom:14px;">'
            "<strong>거시 리스크 경보 발동 중:</strong> 개별주·섹터 공격 진입(C안)을 차단하고 B안(정량 틸팅)을 권장합니다."
            "</div>"
        )

    return f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ETF 분할매수 퀀트 리포트</title>
</head>
<body style="margin:0;padding:0;background:#0b1220;font-family:'Apple SD Gothic Neo','Malgun Gothic',-apple-system,Segoe UI,sans-serif;color:#f8fafc;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0b1220;padding:20px 10px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#1e293b;border:1px solid #334155;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:20px 22px;background:#162033;border-bottom:1px solid #334155;">
              <div style="font-size:18px;font-weight:800;color:#f8fafc;letter-spacing:-0.01em;">ETF 분할매수 퀀트 리포트</div>
              <div style="font-size:12px;color:#94a3b8;margin-top:4px;">기준 시각: {_esc(now_kst.strftime('%Y-%m-%d %H:%M'))} KST</div>
              <div style="margin-top:10px;">{trigger_badges_html}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 22px;">
              {c_plan_notice}

              <div style="font-size:14px;font-weight:700;color:#f8fafc;margin-bottom:8px;">1. 거시 선행지표 &amp; HMM 레짐</div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 -8px 16px -8px;">
                <tr>
                  {_macro_cell("신용 (HYG/IEF)", str(li.get("credit_risk", {}).get("value", "-")), str(li.get("credit_risk", {}).get("badge", "-")), bool(flags.get("credit_crunch_alert")))}
                  {_macro_cell("장단기 금리차 (10Y-3M)", ys_str, str(li.get("yield_spread", {}).get("badge", "-")), bool(flags.get("yield_curve_caution")))}
                </tr>
                <tr>
                  {_macro_cell("시장폭 (RSP/SPY)", str(li.get("market_breadth", {}).get("value", "-")), str(li.get("market_breadth", {}).get("badge", "-")), bool(flags.get("narrow_market_breadth")))}
                  {_macro_cell("경기 (구리/금)", str(li.get("copper_gold_ratio", {}).get("value", "-")), str(li.get("copper_gold_ratio", {}).get("badge", "-")), bool(flags.get("copper_gold_defensive")))}
                </tr>
                <tr>
                  {_macro_cell("원/달러 환율 · KRX 금 괴리", f"{krw_str} / {gold_str}", str(gold.get("badge", "정상")), bool(flags.get("krx_gold_overheated")))}
                  <td style="width:50%;padding:8px;vertical-align:top;">
                    <div style="background:#0f172a;border:1px solid #334155;border-radius:10px;padding:10px 12px;">
                      <div style="font-size:11px;color:#94a3b8;margin-bottom:3px;">HMM 3국면 판정</div>
                      <div style="font-size:15px;font-weight:700;color:{hmm_color};margin-bottom:4px;">{_esc(hmm.get("dominant_label", "-"))} ({_esc(hmm_prob)}%)</div>
                      <span style="display:inline-block;font-size:11px;font-weight:600;color:{hmm_color};background:rgba(148,163,184,0.12);padding:2px 8px;border-radius:6px;">{'위기 경보 (C안 차단)' if hmm_alert else '안정 국면'}</span>
                    </div>
                  </td>
                </tr>
              </table>

              <div style="font-size:14px;font-weight:700;color:#f8fafc;margin-bottom:8px;">2. 코어 5종 신호 &amp; 지정가 가이드</div>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#0f172a;border:1px solid #334155;border-radius:10px;overflow:hidden;margin-bottom:18px;">
                <thead>
                  <tr style="background:#162033;">
                    <th style="padding:8px;text-align:left;font-size:11px;color:#94a3b8;border-bottom:1px solid #334155;">종목</th>
                    <th style="padding:8px;text-align:right;font-size:11px;color:#94a3b8;border-bottom:1px solid #334155;">현재가</th>
                    <th style="padding:8px;text-align:center;font-size:11px;color:#94a3b8;border-bottom:1px solid #334155;">신호</th>
                    <th style="padding:8px;text-align:right;font-size:11px;color:#94a3b8;border-bottom:1px solid #334155;">-1ATR / S1</th>
                  </tr>
                </thead>
                <tbody>
                  {''.join(core_rows_html)}
                </tbody>
              </table>

              <div style="font-size:14px;font-weight:700;color:#f8fafc;margin-bottom:8px;">3. 기회포착 레이더 75점+ ({len(strong_items)}종)</div>
              {''.join(radar_cards_html)}

              <div style="text-align:center;margin:20px 0 6px;">
                <a href="{_esc(site_url)}" style="display:inline-block;padding:11px 22px;background:#38bdf8;color:#0f172a;font-size:13px;font-weight:800;text-decoration:none;border-radius:10px;">
                  대시보드 열어 리밸런싱 계산하기 →
                </a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:14px 22px;background:#162033;border-top:1px solid #334155;font-size:11px;color:#94a3b8;line-height:1.5;">
              ※ 본 리포트는 GitHub Actions가 사전 정의된 정량 지표 변화를 감지해 자동 발송하는 개인 기록용 알림이며, 투자 권유가 아닙니다.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""


def send_gmail_smtp(
    gmail_user: str,
    gmail_app_password: str,
    to_email: str,
    subject: str,
    plain_text: str,
    html_body: str,
) -> bool:
    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = f"ETF Quant Alert <{gmail_user}>"
    msg["To"] = to_email
    msg.attach(MIMEText(plain_text, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    # Strip spaces Google displays in 16-char app passwords ("abcd efgh ...")
    clean_pw = gmail_app_password.replace(" ", "").strip()
    try:
        with smtplib.SMTP("smtp.gmail.com", 587, timeout=25) as server:
            server.ehlo()
            server.starttls()
            server.ehlo()
            server.login(gmail_user, clean_pw)
            server.sendmail(gmail_user, [to_email], msg.as_string())
        print(f"[OK] Gmail report sent to {to_email}")
        return True
    except Exception as exc:
        print(f"[WARN] Gmail send failed: {type(exc).__name__}", file=sys.stderr)
        return False


def send_discord_webhook(
    webhook_url: str,
    subject: str,
    core_market: Dict[str, Any],
    radar_signals: Dict[str, Any],
    longterm_ts: Dict[str, Any],
    trigger_info: Dict[str, Any],
    site_url: str,
) -> bool:
    li = core_market.get("leading_indicators") or {}
    hmm = longterm_ts.get("hmm_regime") or {}
    strong_items = extract_strong_radar(radar_signals)

    core_summary = "\n".join(
        f"• **{e.get('short_name')}**: {_fmt_krw((e.get('domestic') or {}).get('close'))} "
        f"({e.get('signal_label', '정상')})"
        for e in (core_market.get("core_etfs") or [])[:5]
    )
    radar_summary = (
        "\n".join(
            f"• **{i.get('name')} ({i.get('ticker')})** — {i.get('total_score')}점"
            for i in strong_items[:3]
        )
        if strong_items
        else "없음 (B안 권장)"
    )

    color = 0xF87171 if trigger_info.get("newly_triggered_macro") else 0x38BDF8
    payload = {
        "embeds": [
            {
                "title": subject,
                "url": site_url,
                "color": color,
                "description": f"발송 사유: {' · '.join(trigger_info.get('reason_labels') or ['리포트'])}",
                "fields": [
                    {
                        "name": "거시 & HMM",
                        "value": (
                            f"신용: {li.get('credit_risk', {}).get('badge', '-')}\n"
                            f"금리차: {li.get('yield_spread', {}).get('badge', '-')}\n"
                            f"HMM: {hmm.get('dominant_label', '-')} ({hmm.get('crisis_prob_pct', '-')}%)"
                        ),
                        "inline": True,
                    },
                    {
                        "name": "레이더 75점+",
                        "value": radar_summary,
                        "inline": True,
                    },
                    {
                        "name": "코어 5종 요약",
                        "value": core_summary or "-",
                        "inline": False,
                    },
                ],
                "footer": {"text": "ETF 분할매수 퀀트 자동 알림 (투자 권유 아님)"},
            }
        ]
    }
    try:
        resp = requests.post(webhook_url, json=payload, timeout=15)
        if resp.status_code in (200, 204):
            print("[OK] Discord webhook alert sent")
            return True
        print(f"[WARN] Discord webhook HTTP {resp.status_code}", file=sys.stderr)
        return False
    except Exception as exc:
        print(f"[WARN] Discord webhook failed: {type(exc).__name__}", file=sys.stderr)
        return False


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Send Gmail / Discord ETF quant alerts")
    parser.add_argument("--force", action="store_true", help="Force send ignoring anti-spam triggers")
    parser.add_argument("--dry-run", action="store_true", help="Do not send or mutate alert_state.json")
    parser.add_argument("--preview-html", type=str, default="", help="Write rendered HTML preview to path")
    args = parser.parse_args(argv)

    now_kst = datetime.now(KST)
    today_kst = now_kst.date()
    today_str = today_kst.strftime("%Y-%m-%d")

    force = bool(args.force or os.environ.get("FORCE_NOTIFY", "").strip().lower() == "true")
    configured_buy_day = int(os.environ.get("REGULAR_BUY_DAY", "9") or "9")
    site_url = os.environ.get("SITE_URL", DEFAULT_SITE_URL).strip() or DEFAULT_SITE_URL

    gmail_user = os.environ.get("GMAIL_USER", "").strip()
    gmail_app_password = os.environ.get("GMAIL_APP_PASSWORD", "").strip()
    alert_to_email = os.environ.get("ALERT_TO_EMAIL", "").strip() or gmail_user
    discord_webhook_url = os.environ.get("DISCORD_WEBHOOK_URL", "").strip()

    core_market = _load_json(config.CORE_MARKET_JSON)
    radar_signals = _load_json(config.RADAR_SIGNALS_JSON)
    longterm_ts = _load_json(config.LONGTERM_TS_JSON)
    prev_state = _load_json(ALERT_STATE_JSON)

    if not core_market:
        print("[WARN] core_market.json missing or empty; skipping alert.")
        return 0

    trigger_info = evaluate_triggers(
        today_kst=today_kst,
        configured_buy_day=configured_buy_day,
        core_market=core_market,
        radar_signals=radar_signals,
        longterm_ts=longterm_ts,
        prev_state=prev_state,
        force=force,
    )
    subject = build_subject(trigger_info, today_str)
    plain_text = build_plain_text(
        core_market, radar_signals, longterm_ts, trigger_info, site_url, now_kst
    )
    html_body = build_html_email(
        core_market, radar_signals, longterm_ts, trigger_info, site_url, now_kst
    )

    if args.preview_html:
        preview_path = Path(args.preview_html)
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.write_text(html_body, encoding="utf-8")
        print(f"[OK] Wrote HTML preview to {preview_path} ({len(html_body)} bytes)")

    has_gmail = bool(gmail_user and gmail_app_password and alert_to_email)
    has_discord = bool(discord_webhook_url)

    print(
        f"[INFO] Triggered={trigger_info['should_send']} | "
        f"Reasons={trigger_info['reasons']} | "
        f"Channels=(gmail={has_gmail}, discord={has_discord}) | dry_run={args.dry_run}"
    )

    if args.dry_run:
        return 0

    sent_any = False
    if trigger_info["should_send"] and (has_gmail or has_discord):
        if has_gmail:
            sent_any = (
                send_gmail_smtp(
                    gmail_user, gmail_app_password, alert_to_email, subject, plain_text, html_body
                )
                or sent_any
            )
        if has_discord:
            sent_any = (
                send_discord_webhook(
                    discord_webhook_url,
                    subject,
                    core_market,
                    radar_signals,
                    longterm_ts,
                    trigger_info,
                    site_url,
                )
                or sent_any
            )
    elif trigger_info["should_send"]:
        print("[INFO] No notification channel configured (set GMAIL_USER/GMAIL_APP_PASSWORD or DISCORD_WEBHOOK_URL). Skipping send.")

    # Always keep non-secret baseline transition state updated on real runs
    new_state = {
        "schema_version": "1.0",
        "last_checked_date": today_str,
        "last_strong_tickers": trigger_info["strong_tickers"],
        "last_macro_flags": trigger_info["macro_flags"],
        "last_regular_month": prev_state.get("last_regular_month", ""),
        "last_sent_at_kst": prev_state.get("last_sent_at_kst", ""),
    }
    if sent_any:
        new_state["last_sent_at_kst"] = now_kst.isoformat(timespec="seconds")
        if trigger_info["is_regular_day"]:
            new_state["last_regular_month"] = trigger_info["current_ym"]

    _save_json(ALERT_STATE_JSON, new_state)
    print(f"[OK] Updated {ALERT_STATE_JSON}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
