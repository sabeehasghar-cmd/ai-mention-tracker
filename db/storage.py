"""SQLite storage module for AI Mention Tracker."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional


@contextmanager
def _connect(db_path: Path) -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
    finally:
        conn.close()


def init_db(db_path: Path) -> None:
    """Create the database directory and required tables if they do not exist."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with _connect(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                brand_domain TEXT NOT NULL,
                brand_name TEXT NOT NULL,
                country TEXT NOT NULL,
                language TEXT NOT NULL,
                run_date DATETIME NOT NULL
            );

            CREATE TABLE IF NOT EXISTS mention_results (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id INTEGER NOT NULL,
                keyword TEXT NOT NULL,
                platform TEXT NOT NULL,
                mentioned BOOLEAN,
                mention_position INTEGER,
                sources_cited TEXT,
                competitor_mentions TEXT,
                ai_response_text TEXT,
                timestamp DATETIME NOT NULL,
                FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS competitor_metrics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_id INTEGER NOT NULL,
                domain TEXT NOT NULL,
                total_mentions INTEGER NOT NULL,
                avg_position REAL,
                share_of_voice REAL NOT NULL,
                FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
            );
            """
        )
        conn.commit()


def create_run(
    db_path: Path,
    brand_domain: str,
    brand_name: str,
    country: str,
    language: str,
    run_date: Optional[str] = None,
) -> int:
    """Insert a new tracking run and return its ID."""
    timestamp = run_date or datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    with _connect(db_path) as conn:
        cursor = conn.execute(
            """
            INSERT INTO runs (brand_domain, brand_name, country, language, run_date)
            VALUES (?, ?, ?, ?, ?)
            """,
            (brand_domain, brand_name, country, language, timestamp),
        )
        conn.commit()
        return int(cursor.lastrowid)


def save_mention_result(
    db_path: Path,
    run_id: int,
    keyword: str,
    platform: str,
    mentioned: Optional[bool],
    mention_position: Optional[int],
    sources_cited: List[str],
    competitor_mentions: Dict[str, Any],
    ai_response_text: str,
    timestamp: Optional[str] = None,
) -> None:
    """Persist a single keyword x platform check result."""
    ts = timestamp or datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    mentioned_val = None if mentioned is None else (1 if mentioned else 0)
    with _connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO mention_results (
                run_id, keyword, platform, mentioned, mention_position,
                sources_cited, competitor_mentions, ai_response_text, timestamp
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                keyword,
                platform,
                mentioned_val,
                mention_position,
                json.dumps(sources_cited),
                json.dumps(competitor_mentions),
                ai_response_text,
                ts,
            ),
        )
        conn.commit()


def replace_competitor_metrics(
    db_path: Path,
    run_id: int,
    metrics: List[Dict[str, Any]],
) -> None:
    """Save computed share-of-voice metrics for a run."""
    with _connect(db_path) as conn:
        conn.execute("DELETE FROM competitor_metrics WHERE run_id = ?", (run_id,))
        conn.executemany(
            """
            INSERT INTO competitor_metrics (
                run_id, domain, total_mentions, avg_position, share_of_voice
            )
            VALUES (?, ?, ?, ?, ?)
            """,
            [
                (
                    run_id,
                    item["domain"],
                    int(item["total_mentions"]),
                    item.get("avg_position"),
                    float(item["share_of_voice"]),
                )
                for item in metrics
            ],
        )
        conn.commit()


def get_run(db_path: Path, run_id: int) -> Optional[Dict[str, Any]]:
    """Fetch metadata for a single run."""
    with _connect(db_path) as conn:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return dict(row) if row else None


def get_latest_run(db_path: Path) -> Optional[Dict[str, Any]]:
    """Fetch the most recent run, if any."""
    with _connect(db_path) as conn:
        row = conn.execute(
            "SELECT * FROM runs ORDER BY id DESC LIMIT 1"
        ).fetchone()
        return dict(row) if row else None


def get_all_runs(db_path: Path) -> List[Dict[str, Any]]:
    """Fetch all historical runs ordered newest first."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM runs ORDER BY id DESC"
        ).fetchall()
        return [dict(r) for r in rows]


def get_run_results(db_path: Path, run_id: int) -> List[Dict[str, Any]]:
    """Fetch all mention_results rows for a run, parsing JSON columns."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            "SELECT * FROM mention_results WHERE run_id = ? ORDER BY id ASC",
            (run_id,),
        ).fetchall()

    results: List[Dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        raw_mentioned = item["mentioned"]
        if raw_mentioned is None:
            item["mentioned"] = None
        else:
            item["mentioned"] = bool(raw_mentioned)

        try:
            item["sources_cited"] = json.loads(item["sources_cited"] or "[]")
        except (TypeError, ValueError):
            item["sources_cited"] = []

        try:
            item["competitor_mentions"] = json.loads(
                item["competitor_mentions"] or "{}"
            )
        except (TypeError, ValueError):
            item["competitor_mentions"] = {}

        results.append(item)
    return results


def get_competitor_metrics(db_path: Path, run_id: int) -> List[Dict[str, Any]]:
    """Fetch competitor metrics for a run."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT * FROM competitor_metrics
            WHERE run_id = ?
            ORDER BY total_mentions DESC, id ASC
            """,
            (run_id,),
        ).fetchall()
        return [dict(r) for r in rows]


def get_trend_history(db_path: Path) -> Dict[str, Any]:
    """Return chronological run dates and mention totals per tracked domain."""
    with _connect(db_path) as conn:
        runs = conn.execute(
            "SELECT id, brand_domain, brand_name, run_date FROM runs ORDER BY id ASC"
        ).fetchall()
        metrics_rows = conn.execute(
            "SELECT run_id, domain, total_mentions FROM competitor_metrics ORDER BY run_id ASC"
        ).fetchall()

    run_list = [dict(r) for r in runs]
    metrics_by_run: Dict[int, Dict[str, int]] = {}
    all_domains: List[str] = []
    seen_domains = set()

    for row in metrics_rows:
        rid = int(row["run_id"])
        dom = row["domain"]
        metrics_by_run.setdefault(rid, {})[dom] = int(row["total_mentions"])
        if dom not in seen_domains:
            seen_domains.add(dom)
            all_domains.append(dom)

    return {
        "runs": run_list,
        "domains": all_domains,
        "metrics_by_run": metrics_by_run,
    }
