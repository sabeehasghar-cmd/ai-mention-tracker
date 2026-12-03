"""AI Mention Tracker — Flask web application entry point."""

from __future__ import annotations

import json
import queue
import re
import secrets
import threading
import time
import webbrowser
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from flask import (
    Flask,
    Response,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)

from api.dataforseo import (
    PLATFORMS,
    PLATFORM_LABELS,
    DataForSeoAuthError,
    DataForSeoClient,
    DataForSeoConnectionError,
    compute_share_of_voice,
    extract_top_domains,
    normalize_domain,
)
from db.storage import (
    create_run,
    get_all_runs,
    get_competitor_metrics,
    get_latest_run,
    get_run,
    get_run_results,
    get_trend_history,
    init_db,
    replace_competitor_metrics,
    save_mention_result,
)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "tracker.db"

app = Flask(
    __name__,
    template_folder=str(BASE_DIR / "templates"),
    static_folder=str(BASE_DIR / "static"),
)
# Ephemeral per-process secret key so session cookies are never tied to disk files.
app.secret_key = secrets.token_hex(32)

_RUNS_LOCK = threading.Lock()
_CANCEL_EVENTS: Dict[int, threading.Event] = {}

COUNTRIES: List[str] = [
    "India",
    "United States",
    "United Kingdom",
    "Canada",
    "Australia",
    "Germany",
    "France",
    "Singapore",
    "United Arab Emirates",
    "Brazil",
]

LANGUAGES: List[Dict[str, str]] = [
    {"code": "en", "name": "English (en)"},
    {"code": "hi", "name": "Hindi (hi)"},
    {"code": "es", "name": "Spanish (es)"},
    {"code": "fr", "name": "French (fr)"},
    {"code": "de", "name": "German (de)"},
    {"code": "pt", "name": "Portuguese (pt)"},
    {"code": "ar", "name": "Arabic (ar)"},
]


def _parse_keyword_list(raw: Any) -> List[str]:
    """Normalize a list or newline-delimited string into deduplicated keywords."""
    if isinstance(raw, list):
        items = [str(x).strip() for x in raw]
    elif isinstance(raw, str):
        items = [line.strip() for line in raw.splitlines()]
    else:
        items = []

    seen = set()
    cleaned: List[str] = []
    for kw in items:
        if not kw:
            continue
        key = kw.lower()
        if key not in seen:
            seen.add(key)
            cleaned.append(kw)
    return cleaned


def _parse_competitors(raw: Any, brand_domain: str) -> List[str]:
    """Normalize competitor domains, removing blanks and duplicates."""
    if not isinstance(raw, list):
        return []
    norm_brand = normalize_domain(brand_domain)
    seen = {norm_brand} if norm_brand else set()
    cleaned: List[str] = []
    for item in raw:
        dom = normalize_domain(str(item))
        if dom and dom not in seen:
            seen.add(dom)
            cleaned.append(dom)
    return cleaned


def _build_dashboard_context(run_id: int) -> Optional[Dict[str, Any]]:
    """Assemble all charts, tables, and summary metrics for a given run_id."""
    run = get_run(DB_PATH, run_id)
    if not run:
        return None

    results = get_run_results(DB_PATH, run_id)
    metrics = get_competitor_metrics(DB_PATH, run_id)
    all_runs = get_all_runs(DB_PATH)
    trend = get_trend_history(DB_PATH)

    norm_brand = normalize_domain(run["brand_domain"])
    brand_name = run["brand_name"]

    # Preserve keyword ordering from results
    keywords: List[str] = []
    seen_kw = set()
    cell_map: Dict[str, Dict[str, Dict[str, Any]]] = {}
    for row in results:
        kw = row["keyword"]
        if kw not in seen_kw:
            seen_kw.add(kw)
            keywords.append(kw)
        cell_map.setdefault(kw, {})[row["platform"]] = row

    heatmap_rows: List[Dict[str, Any]] = []
    for kw in keywords:
        cells = []
        for p_key, p_label in PLATFORMS:
            row = cell_map.get(kw, {}).get(p_key)
            if row is None:
                cells.append(
                    {
                        "platform": p_key,
                        "platform_label": p_label,
                        "mentioned": None,
                        "mention_position": None,
                        "has_data": False,
                    }
                )
            else:
                cells.append(
                    {
                        "platform": p_key,
                        "platform_label": p_label,
                        "mentioned": row["mentioned"],
                        "mention_position": row["mention_position"],
                        "has_data": bool((row.get("ai_response_text") or "").strip()),
                    }
                )
        heatmap_rows.append({"keyword": kw, "cells": cells})

    # Summary KPIs
    total_checks = len(results)
    brand_mentions = sum(1 for r in results if r["mentioned"] is True)
    valid_checks = sum(1 for r in results if r["mentioned"] is not None)
    mention_rate = (
        round((brand_mentions / total_checks) * 100.0, 1) if total_checks > 0 else 0.0
    )

    # Platform breakdown counts
    platform_counts: Dict[str, int] = {p_key: 0 for p_key, _ in PLATFORMS}
    for r in results:
        if r["mentioned"] is True and r["platform"] in platform_counts:
            platform_counts[r["platform"]] += 1

    platform_chart = {
        "labels": [p_label for _, p_label in PLATFORMS],
        "keys": [p_key for p_key, _ in PLATFORMS],
        "counts": [platform_counts[p_key] for p_key, _ in PLATFORMS],
    }

    # Competitor Share of Voice
    competitor_rows = [m for m in metrics if normalize_domain(m["domain"]) != norm_brand]
    has_competitors = len(competitor_rows) > 0
    top_competitor = (
        max(competitor_rows, key=lambda c: c["total_mentions"])
        if competitor_rows
        else None
    )

    sov_chart = {
        "labels": [m["domain"] for m in metrics],
        "counts": [m["total_mentions"] for m in metrics],
        "percentages": [m["share_of_voice"] for m in metrics],
        "is_brand": [normalize_domain(m["domain"]) == norm_brand for m in metrics],
    }

    # Trend over time (only if 2+ runs exist)
    trend_runs = trend["runs"]
    has_trend = len(trend_runs) >= 2
    trend_chart: Dict[str, Any] = {"labels": [], "datasets": []}
    if has_trend:
        trend_chart["labels"] = [
            f"Run #{r['id']} ({r['run_date'][:16]})" for r in trend_runs
        ]
        # Track domains relevant to this run (brand + competitors in this run)
        run_domains = [m["domain"] for m in metrics] or [norm_brand]
        for dom in run_domains:
            series = [
                trend["metrics_by_run"].get(int(r["id"]), {}).get(dom, 0)
                for r in trend_runs
            ]
            trend_chart["datasets"].append(
                {
                    "label": dom,
                    "data": series,
                    "is_brand": normalize_domain(dom) == norm_brand,
                }
            )

    # Top mentioned domains
    top_domains = extract_top_domains(results, run["brand_domain"], limit=10)
    top_domains_chart = {
        "labels": [d["domain"] for d in top_domains],
        "counts": [d["count"] for d in top_domains],
        "is_brand": [d["is_brand"] for d in top_domains],
    }

    # Accordion AI responses grouped by keyword
    responses_by_keyword: List[Dict[str, Any]] = []
    for kw in keywords:
        platforms_list = []
        kw_mentions = 0
        for p_key, p_label in PLATFORMS:
            row = cell_map.get(kw, {}).get(p_key)
            mentioned_val = row["mentioned"] if row else None
            if mentioned_val is True:
                kw_mentions += 1
            platforms_list.append(
                {
                    "platform": p_key,
                    "platform_label": p_label,
                    "mentioned": mentioned_val,
                    "mention_position": row["mention_position"] if row else None,
                    "text": (row.get("ai_response_text") or "") if row else "",
                    "sources": (row.get("sources_cited") or []) if row else [],
                }
            )
        responses_by_keyword.append(
            {
                "keyword": kw,
                "mention_count": kw_mentions,
                "platforms": platforms_list,
            }
        )

    # Sources cited table
    cited_rows: List[Dict[str, Any]] = []
    for r in results:
        urls = r.get("sources_cited") or []
        if not urls:
            continue
        url_entries = []
        has_brand_source = False
        for u in urls:
            u_str = str(u)
            is_brand_url = bool(norm_brand and norm_brand in normalize_domain(u_str))
            if is_brand_url:
                has_brand_source = True
            url_entries.append({"url": u_str, "is_brand": is_brand_url})
        cited_rows.append(
            {
                "keyword": r["keyword"],
                "platform": r["platform"],
                "platform_label": PLATFORM_LABELS.get(r["platform"], r["platform"]),
                "urls": url_entries,
                "has_brand_source": has_brand_source,
            }
        )

    summary = {
        "total_keywords": len(keywords),
        "total_checks": total_checks,
        "valid_checks": valid_checks,
        "brand_mentions": brand_mentions,
        "mention_rate": mention_rate,
        "top_competitor": top_competitor,
        "platforms_checked": [label for _, label in PLATFORMS],
    }

    chart_payload = {
        "brand_domain": norm_brand,
        "brand_name": brand_name,
        "sov": sov_chart,
        "platform": platform_chart,
        "trend": trend_chart,
        "top_domains": top_domains_chart,
        "has_competitors": has_competitors,
        "has_trend": has_trend,
    }

    return {
        "run": run,
        "all_runs": all_runs,
        "platforms": PLATFORMS,
        "heatmap_rows": heatmap_rows,
        "metrics": metrics,
        "has_competitors": has_competitors,
        "has_trend": has_trend,
        "top_domains": top_domains,
        "responses_by_keyword": responses_by_keyword,
        "cited_rows": cited_rows,
        "summary": summary,
        "chart_payload": chart_payload,
        "highlight_terms": [
            t for t in [norm_brand, run["brand_domain"], brand_name] if t
        ],
    }


@app.route("/")
def index() -> str:
    """Render the setup form landing page."""
    error_message = None
    if request.args.get("error") == "auth":
        error_message = (
            "DataForSEO authentication failed. Check your login and password."
        )
    recent_runs = get_all_runs(DB_PATH)
    return render_template(
        "setup.html",
        countries=COUNTRIES,
        languages=LANGUAGES,
        error_message=error_message,
        recent_runs=recent_runs,
        active_nav="setup",
    )


@app.route("/api/run", methods=["POST"])
def start_run() -> Response:
    """Validate setup inputs, verify credentials, store in session, and redirect."""
    data = request.get_json(silent=True) or {}

    login = (data.get("login") or "").strip()
    password = data.get("password") or ""
    brand_domain = (data.get("brand_domain") or "").strip()
    brand_name = (data.get("brand_name") or "").strip()
    country = (data.get("country") or "India").strip()
    language = (data.get("language") or "en").strip()

    competitors = _parse_competitors(data.get("competitors") or [], brand_domain)
    high_vol = _parse_keyword_list(data.get("high_volume_keywords"))
    brand_kws = _parse_keyword_list(data.get("brand_keywords"))
    all_keywords = _parse_keyword_list(high_vol + brand_kws)

    if not login or not password:
        return (
            jsonify({"error": "DataForSEO API Login and API Password are required."}),
            400,
        )
    if not brand_domain or not normalize_domain(brand_domain):
        return jsonify({"error": "Please enter a valid Brand Domain."}), 400
    if not brand_name:
        return jsonify({"error": "Please enter your Brand Name."}), 400
    if not all_keywords:
        return jsonify({"error": "Please enter at least one keyword to track."}), 400

    client = DataForSeoClient(login, password)
    try:
        client.verify_credentials()
    except DataForSeoAuthError as exc:
        return jsonify({"error": str(exc)}), 401
    except DataForSeoConnectionError as exc:
        return jsonify({"error": str(exc)}), 502

    session["credentials"] = {
        "login": login,
        "password": password,
    }
    session["tracker_config"] = {
        "brand_domain": normalize_domain(brand_domain),
        "brand_name": brand_name,
        "country": country,
        "language": language,
        "competitors": competitors,
        "high_volume_keywords": high_vol,
        "brand_keywords": brand_kws,
        "keywords": all_keywords,
    }

    return jsonify({"redirect": url_for("running_page")})


@app.route("/running")
def running_page():
    """Render the real-time SSE progress screen."""
    config = session.get("tracker_config")
    creds = session.get("credentials")
    if not config or not creds:
        return redirect(url_for("index"))

    total_calls = len(config["keywords"]) * len(PLATFORMS)
    recent_runs = get_all_runs(DB_PATH)
    return render_template(
        "running.html",
        config=config,
        platforms=PLATFORMS,
        total_calls=total_calls,
        recent_runs=recent_runs,
        active_nav="running",
    )


@app.route("/stream")
def stream_progress() -> Response:
    """Stream real-time tracker progress via Server-Sent Events (SSE)."""
    # Extract ALL session values BEFORE defining the generator function.
    config = session.get("tracker_config")
    creds = session.get("credentials")

    if not config or not creds:
        def error_stream() -> Any:
            payload = {
                "type": "error",
                "message": "Session expired. Please fill out the setup form again.",
                "redirect": "/",
            }
            yield f"data: {json.dumps(payload)}\n\n"

        return Response(error_stream(), mimetype="text/event-stream")

    run_id = create_run(
        DB_PATH,
        brand_domain=config["brand_domain"],
        brand_name=config["brand_name"],
        country=config["country"],
        language=config["language"],
    )
    session["last_run_id"] = run_id

    cancel_event = threading.Event()
    with _RUNS_LOCK:
        _CANCEL_EVENTS[run_id] = cancel_event

    def generate(
        cfg: Dict[str, Any],
        credentials: Dict[str, str],
        current_run_id: int,
        stop_event: threading.Event,
    ) -> Any:
        event_queue: queue.Queue[Optional[Dict[str, Any]]] = queue.Queue()

        def worker() -> None:
            client = DataForSeoClient(credentials["login"], credentials["password"])
            keywords: List[str] = cfg["keywords"]
            competitors: List[str] = cfg["competitors"]
            total = len(keywords) * len(PLATFORMS)
            collected_results: List[Dict[str, Any]] = []
            step = 0
            start_time = time.monotonic()

            event_queue.put(
                {
                    "type": "started",
                    "run_id": current_run_id,
                    "total": total,
                }
            )

            try:
                for kw in keywords:
                    if stop_event.is_set():
                        break
                    for platform_key, platform_label in PLATFORMS:
                        if stop_event.is_set():
                            break
                        step += 1
                        event_queue.put(
                            {
                                "type": "step_start",
                                "step": step,
                                "total": total,
                                "keyword": kw,
                                "platform": platform_key,
                                "platform_label": platform_label,
                            }
                        )

                        def on_retry_status(msg: str) -> None:
                            event_queue.put(
                                {
                                    "type": "step_status",
                                    "step": step,
                                    "total": total,
                                    "keyword": kw,
                                    "platform": platform_key,
                                    "platform_label": platform_label,
                                    "message": msg,
                                }
                            )

                        res = client.query_platform(
                            platform=platform_key,
                            keyword=kw,
                            country=cfg["country"],
                            language=cfg["language"],
                            brand_domain=cfg["brand_domain"],
                            brand_name=cfg["brand_name"],
                            competitors=competitors,
                            status_callback=on_retry_status,
                        )

                        save_mention_result(
                            DB_PATH,
                            run_id=current_run_id,
                            keyword=kw,
                            platform=platform_key,
                            mentioned=res["mentioned"],
                            mention_position=res["mention_position"],
                            sources_cited=res["sources_cited"],
                            competitor_mentions=res["competitor_mentions"],
                            ai_response_text=res["ai_response_text"],
                        )
                        collected_results.append(res)

                        elapsed = time.monotonic() - start_time
                        avg_per_step = elapsed / step
                        eta_seconds = max(0, int(round(avg_per_step * (total - step))))

                        event_queue.put(
                            {
                                "type": "step_done",
                                "step": step,
                                "total": total,
                                "keyword": kw,
                                "platform": platform_key,
                                "platform_label": platform_label,
                                "mentioned": res["mentioned"],
                                "mention_position": res["mention_position"],
                                "status": res["status"],
                                "error_message": res["error_message"],
                                "eta_seconds": eta_seconds,
                            }
                        )

                metrics = compute_share_of_voice(
                    collected_results,
                    brand_domain=cfg["brand_domain"],
                    brand_name=cfg["brand_name"],
                    competitors=competitors,
                )
                replace_competitor_metrics(DB_PATH, current_run_id, metrics)

                if stop_event.is_set():
                    event_queue.put(
                        {
                            "type": "cancelled",
                            "run_id": current_run_id,
                            "redirect": f"/dashboard/{current_run_id}",
                        }
                    )
                else:
                    event_queue.put(
                        {
                            "type": "complete",
                            "run_id": current_run_id,
                            "redirect": f"/dashboard/{current_run_id}",
                        }
                    )
            except DataForSeoAuthError as exc:
                event_queue.put(
                    {
                        "type": "auth_error",
                        "message": str(exc),
                        "redirect": "/?error=auth",
                    }
                )
            except Exception as exc:
                event_queue.put(
                    {
                        "type": "error",
                        "message": f"Unexpected error: {exc}",
                        "redirect": "/",
                    }
                )
            finally:
                with _RUNS_LOCK:
                    _CANCEL_EVENTS.pop(current_run_id, None)
                event_queue.put(None)

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()

        while True:
            try:
                item = event_queue.get(timeout=5.0)
            except queue.Empty:
                yield ": keepalive\n\n"
                continue
            if item is None:
                break
            yield f"data: {json.dumps(item)}\n\n"

    headers = {
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    }
    return Response(
        generate(config, creds, run_id, cancel_event),
        mimetype="text/event-stream",
        headers=headers,
    )


@app.route("/api/cancel/<int:run_id>", methods=["POST"])
def cancel_run(run_id: int) -> Response:
    """Signal a running SSE job to abort cleanly."""
    with _RUNS_LOCK:
        ev = _CANCEL_EVENTS.get(run_id)
    if ev:
        ev.set()
    return jsonify({"status": "cancelling", "run_id": run_id})


@app.route("/dashboard")
def dashboard_latest():
    """Redirect to the latest run dashboard or setup if none exist."""
    last_id = session.get("last_run_id")
    if last_id and get_run(DB_PATH, int(last_id)):
        return redirect(url_for("dashboard_view", run_id=int(last_id)))
    latest = get_latest_run(DB_PATH)
    if latest:
        return redirect(url_for("dashboard_view", run_id=int(latest["id"])))
    return redirect(url_for("index"))


@app.route("/dashboard/<int:run_id>")
def dashboard_view(run_id: int):
    """Render the analytics dashboard for a specific run."""
    ctx = _build_dashboard_context(run_id)
    if not ctx:
        return redirect(url_for("index"))
    return render_template(
        "dashboard.html",
        active_nav="dashboard",
        recent_runs=ctx["all_runs"],
        **ctx,
    )


@app.route("/report/<int:run_id>")
def download_report(run_id: int):
    """Generate and download a self-contained HTML report for a run."""
    ctx = _build_dashboard_context(run_id)
    if not ctx:
        return redirect(url_for("index"))

    run = ctx["run"]
    safe_domain = re.sub(r"[^a-zA-Z0-9.-]+", "-", normalize_domain(run["brand_domain"]) or "brand")
    date_part = (run.get("run_date") or datetime.now().strftime("%Y-%m-%d"))[:10]
    filename = f"AI-Mention-Report-{safe_domain}-{date_part}.html"

    html = render_template("report.html", **ctx)
    return Response(
        html,
        mimetype="text/html; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


def main() -> None:
    """Initialize storage, open browser, and launch the Flask local server."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    init_db(DB_PATH)

    url = "http://127.0.0.1:5000"
    print("")
    print("✦ AI Mention Tracker is running!")
    print(f"✦ Open in your browser: {url}")
    print("✦ Press Ctrl+C to stop.")
    print("")

    threading.Timer(1.0, webbrowser.open, args=(url,)).start()
    app.run(host="127.0.0.1", port=5000, debug=False, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()
