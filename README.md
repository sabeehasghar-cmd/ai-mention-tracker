# AI Mention Tracker

A self-contained, cross-platform web application to track brand mentions, cited sources, and competitor share of voice across major AI platforms using the [DataForSEO API](https://dataforseo.com):

- **Google AI Mode** (`serp/google/ai_mode/live/advanced`)
- **ChatGPT** (`ai_optimization/chat_gpt/llm_responses/live` — `gpt-4.1-mini`)
- **Perplexity** (`ai_optimization/perplexity/llm_responses/live` — `sonar`)
- **Gemini** (`ai_optimization/gemini/llm_responses/live` — `gemini-2.0-flash`)
- **Claude** (`ai_optimization/claude/llm_responses/live` — `claude-haiku-4-5`)

Everything runs in your browser: fill out the setup form, watch real-time progress, explore interactive Chart.js analytics, and download a standalone HTML report.

## Live Web App (GitHub Pages)

Use it directly in your browser without installing anything:
**https://sabeehasghar-cmd.github.io/ai-mention-tracker/**

> The `docs/` directory hosts a pure browser edition that calls DataForSEO directly via CORS and stores run history in your browser's `localStorage` (credentials stay in memory only).

## Requirements

- Python 3.9+
- A DataForSEO account (credentials are entered in the browser form and kept only in session memory — never written to disk)

## Quick Start (macOS, Windows, and Linux)

1. Install dependencies (one-time):
   ```bash
   pip install -r requirements.txt
   ```

2. Run the app:
   ```bash
   python app.py
   ```

3. Your default browser will automatically open `http://127.0.0.1:5000`.

## Project Structure

```
ai-mention-tracker/
  app.py                  # Flask server, routes, SSE progress orchestration
  api/
    dataforseo.py         # Parameterized DataForSEO client & mention analysis
  db/
    storage.py            # SQLite persistence for historical run tracking
  templates/
    layout.html           # Base layout (dark sidebar, Tailwind + Chart.js CDN)
    setup.html            # Setup form (credentials, brand, competitors, keywords)
    running.html          # Real-time SSE progress log & cancel control
    dashboard.html        # Interactive dashboard (heatmap, charts, responses, sources)
    report.html           # Self-contained downloadable HTML report
  static/
    style.css             # Custom styling
  data/
    tracker.db            # Auto-created SQLite database on first run
  requirements.txt        # flask, requests
```
