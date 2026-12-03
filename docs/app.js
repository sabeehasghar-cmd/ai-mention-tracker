/* AI Mention Tracker — Client-side Engine for GitHub Pages */
(function () {
    "use strict";

    const BASE_URL = "https://api.dataforseo.com/v3";
    const STORAGE_KEY = "ai_mention_tracker_runs_v1";

    const PLATFORMS = [
        { key: "google", label: "Google AI Mode" },
        { key: "chat_gpt", label: "ChatGPT" },
        { key: "perplexity", label: "Perplexity" },
        { key: "gemini", label: "Gemini" },
        { key: "claude", label: "Claude" },
    ];

    const LLM_MODEL_MAP = {
        chat_gpt: "gpt-4.1-mini",
        perplexity: "sonar",
        gemini: "gemini-2.0-flash",
        claude: "claude-haiku-4-5",
    };

    const AUTH_ERROR_CODES = new Set([40100, 40101, 40300]);
    const RATE_LIMIT_CODES = new Set([40202, 42900]);
    const NON_DOMAIN_TLDS = new Set([
        "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "pdf", "csv",
        "json", "xml", "html", "css", "js", "py", "md", "txt", "zip",
    ]);

    const chartInstances = {};
    let activeAbortController = null;
    let cancelRequested = false;
    let currentViewRunId = null;

    // DOM Elements
    const viewSetup = document.getElementById("view-setup");
    const viewRunning = document.getElementById("view-running");
    const viewDashboard = document.getElementById("view-dashboard");

    const navSetupBtn = document.getElementById("nav-setup-btn");
    const navDashboardBtn = document.getElementById("nav-dashboard-btn");
    const navBrandBtn = document.getElementById("nav-brand-btn");
    const recentRunsSection = document.getElementById("recent-runs-section");
    const recentRunsList = document.getElementById("recent-runs-list");

    const form = document.getElementById("tracker-form");
    const errorBox = document.getElementById("form-error");
    const errorText = document.getElementById("form-error-text");
    const compList = document.getElementById("competitor-list");
    const addCompBtn = document.getElementById("add-competitor-btn");
    const hvTextarea = document.getElementById("high_volume_keywords");
    const brandTextarea = document.getElementById("brand_keywords");
    const kwCountLabel = document.getElementById("keyword-count-label");
    const submitBtn = document.getElementById("submit-btn");
    const submitSpinner = document.getElementById("submit-spinner");
    const submitLabel = document.getElementById("submit-label");

    const runningTitle = document.getElementById("running-title");
    const runningSubtitle = document.getElementById("running-subtitle");
    const progressBar = document.getElementById("progress-bar");
    const progressCounter = document.getElementById("progress-counter");
    const progressStatus = document.getElementById("progress-status");
    const etaLabel = document.getElementById("eta-label");
    const liveLog = document.getElementById("live-log");
    const cancelBtn = document.getElementById("cancel-btn");

    // Utility Helpers
    function escapeHtml(str) {
        return String(str || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function escapeRegex(str) {
        return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function normalizeDomain(domain) {
        let raw = String(domain || "").trim().toLowerCase();
        if (!raw) return "";
        let host = raw;
        if (raw.includes("://")) {
            try {
                host = new URL(raw).hostname;
            } catch (_) {
                host = raw.split("://")[1].split("/")[0];
            }
        } else {
            host = raw.split("/")[0].split("?")[0].split("#")[0];
        }
        if (host.startsWith("www.")) host = host.slice(4);
        return host.replace(/^\.+|\.+$/g, "");
    }

    function encodeBasicAuth(login, password) {
        const bytes = new TextEncoder().encode(`${login}:${password}`);
        let bin = "";
        bytes.forEach((b) => { bin += String.fromCharCode(b); });
        return "Basic " + btoa(bin);
    }

    function parseKeywords(raw) {
        const lines = String(raw || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const seen = new Set();
        const out = [];
        for (const kw of lines) {
            const k = kw.toLowerCase();
            if (!seen.has(k)) {
                seen.add(k);
                out.push(kw);
            }
        }
        return out;
    }

    function parseUniqueKeywords(listA, listB) {
        const seen = new Set();
        const out = [];
        for (const kw of [...listA, ...listB]) {
            const k = kw.toLowerCase();
            if (!seen.has(k)) {
                seen.add(k);
                out.push(kw);
            }
        }
        return out;
    }

    function findLinePosition(text, terms) {
        const cleanTerms = terms.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean);
        if (!text || cleanTerms.length === 0) return null;
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = 0; i < lines.length; i++) {
            const low = lines[i].toLowerCase();
            if (cleanTerms.some((term) => low.includes(term))) {
                return i + 1;
            }
        }
        return null;
    }

    function detectBrandMention(text, brandDomain, brandName) {
        if (!text || !text.trim()) return { mentioned: null, position: null };
        const normDomain = normalizeDomain(brandDomain);
        const terms = [];
        if (normDomain) terms.push(normDomain);
        if (brandDomain && brandDomain.trim().toLowerCase() !== normDomain) {
            terms.push(brandDomain.trim().toLowerCase());
        }
        if (brandName && brandName.trim()) {
            terms.push(brandName.trim().toLowerCase());
        }
        const low = text.toLowerCase();
        if (terms.some((t) => low.includes(t))) {
            return { mentioned: true, position: findLinePosition(text, terms) };
        }
        return { mentioned: false, position: null };
    }

    function detectCompetitorMentions(text, competitors) {
        const found = {};
        if (!text || !text.trim()) return found;
        const low = text.toLowerCase();
        for (const comp of competitors) {
            const norm = normalizeDomain(comp);
            if (norm && low.includes(norm)) {
                found[norm] = findLinePosition(text, [norm]);
            }
        }
        return found;
    }

    function computeShareOfVoice(results, brandDomain, brandName, competitors) {
        const totalChecks = results.length;
        const normBrand = normalizeDomain(brandDomain);
        const tracked = [];
        const brandTerms = [normBrand, String(brandName || "").trim().toLowerCase()].filter(Boolean);
        if (normBrand) tracked.push({ domain: normBrand, terms: brandTerms, is_brand: true });

        const seen = new Set(normBrand ? [normBrand] : []);
        for (const c of competitors) {
            const norm = normalizeDomain(c);
            if (norm && !seen.has(norm)) {
                seen.add(norm);
                tracked.push({ domain: norm, terms: [norm], is_brand: false });
            }
        }

        const metrics = tracked.map((entry) => {
            let count = 0;
            const positions = [];
            for (const row of results) {
                const text = row.ai_response_text || "";
                if (!text.trim()) continue;
                const low = text.toLowerCase();
                if (entry.terms.some((t) => low.includes(t))) {
                    count += 1;
                    const pos = findLinePosition(text, entry.terms);
                    if (pos !== null) positions.push(pos);
                }
            }
            const avgPos = positions.length > 0
                ? Math.round((positions.reduce((a, b) => a + b, 0) / positions.length) * 100) / 100
                : null;
            const sov = totalChecks > 0 ? Math.round((count / totalChecks) * 1000) / 10 : 0.0;
            return {
                domain: entry.domain,
                total_mentions: count,
                avg_position: avgPos,
                share_of_voice: sov,
                is_brand: entry.is_brand,
            };
        });

        metrics.sort((a, b) => (b.total_mentions - a.total_mentions) || (a.is_brand === b.is_brand ? a.domain.localeCompare(b.domain) : (a.is_brand ? -1 : 1)));
        return metrics;
    }

    function extractTopDomains(results, brandDomain, limit = 10) {
        const normBrand = normalizeDomain(brandDomain);
        const counts = new Map();
        const domainRegex = /\b(?:https?:\/\/)?(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]{1,63})+\.[a-z]{2,24}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,15})\b/gi;

        for (const row of results) {
            const seenInRow = new Set();
            const text = row.ai_response_text || "";
            let m;
            domainRegex.lastIndex = 0;
            while ((m = domainRegex.exec(text)) !== null) {
                const dom = normalizeDomain(m[1]);
                if (!dom || !dom.includes(".")) continue;
                const tld = dom.split(".").pop();
                if (NON_DOMAIN_TLDS.has(tld)) continue;
                seenInRow.add(dom);
            }
            for (const url of row.sources_cited || []) {
                const dom = normalizeDomain(url);
                if (dom && dom.includes(".")) seenInRow.add(dom);
            }
            for (const dom of seenInRow) {
                counts.set(dom, (counts.get(dom) || 0) + 1);
            }
        }

        return Array.from(counts.entries())
            .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
            .slice(0, limit)
            .map(([domain, count]) => ({
                domain,
                count,
                is_brand: domain === normBrand,
            }));
    }

    // LocalStorage Run Persistence
    function loadRuns() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }

    function saveRun(runRecord) {
        const runs = loadRuns();
        runs.push(runRecord);
        // Keep up to 25 recent runs to stay well within localStorage quota
        const trimmed = runs.slice(-25);
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
        } catch (_) {
            // If storage is full, keep only the latest 5 runs with full text
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed.slice(-5)));
            } catch (__) {
                // Ignore storage quota failure
            }
        }
        renderSidebarRuns();
    }

    function renderSidebarRuns() {
        const runs = loadRuns().slice().reverse();
        if (runs.length === 0) {
            recentRunsSection.classList.add("hidden");
            recentRunsList.innerHTML = "";
            return;
        }
        recentRunsSection.classList.remove("hidden");
        recentRunsList.innerHTML = "";
        runs.slice(0, 8).forEach((r) => {
            const btn = document.createElement("button");
            btn.type = "button";
            const isActive = currentViewRunId === r.id && !viewDashboard.classList.contains("hidden");
            btn.className = `w-full text-left block px-3 py-2 rounded-lg text-xs transition-colors ${isActive ? "bg-white/15 text-white" : "text-slate-300 hover:bg-white/10 hover:text-white"}`;
            btn.innerHTML = `
                <div class="font-medium truncate">${escapeHtml(r.brand_name)}</div>
                <div class="text-[11px] text-slate-400 truncate">${escapeHtml(r.brand_domain)} &middot; ${escapeHtml(r.run_date.slice(0, 10))}</div>
            `;
            btn.addEventListener("click", () => showDashboard(r.id));
            recentRunsList.appendChild(btn);
        });
    }

    // View Switching
    function switchView(name) {
        viewSetup.classList.toggle("hidden", name !== "setup");
        viewRunning.classList.toggle("hidden", name !== "running");
        viewDashboard.classList.toggle("hidden", name !== "dashboard");

        const setupActive = name === "setup";
        const dashActive = name === "dashboard";
        navSetupBtn.className = `w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${setupActive ? "bg-[#4361ee] text-white" : "text-slate-300 hover:bg-white/10 hover:text-white"}`;
        navDashboardBtn.className = `w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${dashActive ? "bg-[#4361ee] text-white" : "text-slate-300 hover:bg-white/10 hover:text-white"}`;
        renderSidebarRuns();
    }

    navSetupBtn.addEventListener("click", () => switchView("setup"));
    navBrandBtn.addEventListener("click", () => switchView("setup"));
    navDashboardBtn.addEventListener("click", () => {
        const runs = loadRuns();
        if (runs.length > 0) {
            showDashboard(runs[runs.length - 1].id);
        } else {
            showFormError("No saved runs yet. Run the tracker once to view your dashboard.");
            switchView("setup");
        }
    });

    // Setup Form Logic
    function showFormError(msg) {
        errorText.textContent = msg;
        errorBox.classList.remove("hidden");
        errorBox.scrollIntoView({ behavior: "smooth", block: "center" });
    }

    function hideFormError() {
        errorBox.classList.add("hidden");
        errorText.textContent = "";
    }

    function addCompetitorRow(focus = false) {
        const row = document.createElement("div");
        row.className = "competitor-row flex items-center gap-2";
        row.innerHTML = `
            <input type="text" name="competitors[]" placeholder="competitor.com"
                   class="competitor-input flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#4361ee]/30 focus:border-[#4361ee]">
            <button type="button" class="remove-competitor-btn w-9 h-9 rounded-lg border border-slate-200 text-slate-400 hover:text-red-600 hover:border-red-200 hover:bg-red-50 flex items-center justify-center transition-colors"
                    title="Remove competitor" aria-label="Remove competitor">&times;</button>
        `;
        row.querySelector(".remove-competitor-btn").addEventListener("click", () => {
            if (compList.querySelectorAll(".competitor-row").length > 1) {
                row.remove();
            } else {
                row.querySelector(".competitor-input").value = "";
            }
        });
        compList.appendChild(row);
        if (focus) row.querySelector("input").focus();
    }

    for (let i = 0; i < 3; i++) addCompetitorRow(false);
    addCompBtn.addEventListener("click", () => addCompetitorRow(true));

    function updateKeywordCount() {
        const unique = parseUniqueKeywords(parseKeywords(hvTextarea.value), parseKeywords(brandTextarea.value));
        const n = unique.length;
        kwCountLabel.textContent = `${n} unique keyword${n === 1 ? "" : "s"} \u2192 ${n * 5} API checks`;
    }

    hvTextarea.addEventListener("input", updateKeywordCount);
    brandTextarea.addEventListener("input", updateKeywordCount);
    updateKeywordCount();

    function setSubmitLoading(isLoading) {
        submitBtn.disabled = isLoading;
        submitSpinner.classList.toggle("hidden", !isLoading);
        submitLabel.textContent = isLoading ? "Verifying credentials..." : "Run AI Mention Tracker";
    }

    // DataForSEO Client
    async function verifyCredentials(authHeader) {
        let resp;
        try {
            resp = await fetch(`${BASE_URL}/appendix/user_data`, {
                method: "GET",
                headers: { Authorization: authHeader },
            });
        } catch (err) {
            throw new Error(`Could not connect to DataForSEO API: ${err.message}`);
        }
        if (resp.status === 401 || resp.status === 403) {
            throw new Error("DataForSEO authentication failed. Check your login and password.");
        }
        const data = await resp.json().catch(() => null);
        if (data && AUTH_ERROR_CODES.has(data.status_code)) {
            throw new Error("DataForSEO authentication failed. Check your login and password.");
        }
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    async function postWithRetries(endpoint, payload, authHeader, onRetryStatus) {
        const url = `${BASE_URL}/${endpoint}`;
        let rateRetries = 0;
        let timeoutRetries = 0;

        while (true) {
            if (cancelRequested) throw new Error("CANCELLED");

            activeAbortController = new AbortController();
            const timer = setTimeout(() => activeAbortController.abort("TIMEOUT"), 120000);
            let resp;

            try {
                resp = await fetch(url, {
                    method: "POST",
                    headers: {
                        Authorization: authHeader,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify(payload),
                    signal: activeAbortController.signal,
                });
            } catch (err) {
                clearTimeout(timer);
                if (cancelRequested) throw new Error("CANCELLED");
                if (activeAbortController.signal.reason === "TIMEOUT" || err.name === "AbortError") {
                    if (timeoutRetries < 1) {
                        timeoutRetries += 1;
                        if (onRetryStatus) onRetryStatus("Request timed out, retrying...");
                        continue;
                    }
                    throw new Error("Request timed out after retry.");
                }
                throw new Error(`Network error: ${err.message}`);
            } finally {
                clearTimeout(timer);
            }

            if (resp.status === 401 || resp.status === 403) {
                const authErr = new Error("DataForSEO authentication failed. Check your login and password.");
                authErr.isAuth = true;
                throw authErr;
            }

            if (resp.status === 429) {
                if (rateRetries < 3) {
                    const waitMs = Math.pow(2, rateRetries + 1) * 1000;
                    rateRetries += 1;
                    if (onRetryStatus) onRetryStatus("Rate limited, retrying...");
                    await sleep(waitMs);
                    continue;
                }
                throw new Error("Rate limit exceeded after 3 retries (HTTP 429).");
            }

            if (!resp.ok) {
                const txt = await resp.text().catch(() => "");
                throw new Error(`HTTP ${resp.status}: ${txt.slice(0, 180)}`);
            }

            const data = await resp.json();
            if (AUTH_ERROR_CODES.has(data.status_code)) {
                const authErr = new Error("DataForSEO authentication failed. Check your login and password.");
                authErr.isAuth = true;
                throw authErr;
            }
            if (RATE_LIMIT_CODES.has(data.status_code)) {
                if (rateRetries < 3) {
                    const waitMs = Math.pow(2, rateRetries + 1) * 1000;
                    rateRetries += 1;
                    if (onRetryStatus) onRetryStatus("Rate limited, retrying...");
                    await sleep(waitMs);
                    continue;
                }
                throw new Error(`Rate limit exceeded (code ${data.status_code}).`);
            }
            return data;
        }
    }

    function parseGoogleAiMode(data) {
        const tasks = data.tasks || [];
        if (tasks.length === 0) return { text: "", urls: [], error: "No tasks returned." };
        const task = tasks[0];
        if (AUTH_ERROR_CODES.has(task.status_code)) {
            const e = new Error("DataForSEO authentication failed. Check your login and password.");
            e.isAuth = true;
            throw e;
        }
        if (task.status_code && task.status_code >= 40000) {
            return { text: "", urls: [], error: task.status_message || `API error ${task.status_code}` };
        }
        const results = task.result || [];
        if (results.length === 0) return { text: "", urls: [], error: null };
        const items = results[0].items || [];
        const parts = [];
        const urls = [];
        const seen = new Set();

        for (const item of items) {
            if (!item || typeof item !== "object") continue;
            if (typeof item.markdown === "string" && item.markdown.trim()) {
                parts.push(item.markdown.trim());
            }
            for (const ref of item.references || []) {
                const u = typeof ref === "string" ? ref : (ref && ref.url);
                if (u && !seen.has(u)) {
                    seen.add(u);
                    urls.push(u);
                }
            }
        }
        return { text: parts.join("\n\n"), urls, error: null };
    }

    function parseLlmResponse(data) {
        const tasks = data.tasks || [];
        if (tasks.length === 0) return { text: "", urls: [], error: "No tasks returned." };
        const task = tasks[0];
        if (AUTH_ERROR_CODES.has(task.status_code)) {
            const e = new Error("DataForSEO authentication failed. Check your login and password.");
            e.isAuth = true;
            throw e;
        }
        if (task.status_code && task.status_code >= 40000) {
            return { text: "", urls: [], error: task.status_message || `API error ${task.status_code}` };
        }
        const results = task.result || [];
        if (results.length === 0) return { text: "", urls: [], error: null };
        const items = results[0].items || [];
        const parts = [];
        const urls = [];
        const seen = new Set();

        for (const item of items) {
            if (!item || typeof item !== "object") continue;
            for (const sec of item.sections || []) {
                if (!sec || typeof sec !== "object") continue;
                if (typeof sec.text === "string" && sec.text.trim()) {
                    parts.push(sec.text.trim());
                }
                for (const ann of sec.annotations || []) {
                    const u = typeof ann === "string" ? ann : (ann && ann.url);
                    if (u && !seen.has(u)) {
                        seen.add(u);
                        urls.push(u);
                    }
                }
            }
        }
        return { text: parts.join("\n\n"), urls, error: null };
    }

    async function queryPlatform(platformKey, keyword, cfg, authHeader, onRetryStatus) {
        let endpoint, payload, parser;
        if (platformKey === "google") {
            endpoint = "serp/google/ai_mode/live/advanced";
            payload = [{ keyword, location_name: cfg.country, language_code: cfg.language }];
            parser = parseGoogleAiMode;
        } else {
            endpoint = `ai_optimization/${platformKey}/llm_responses/live`;
            payload = [{
                user_prompt: keyword,
                model_name: LLM_MODEL_MAP[platformKey],
                web_search: true,
                max_output_tokens: 1000,
            }];
            parser = parseLlmResponse;
        }

        let parsed;
        try {
            const raw = await postWithRetries(endpoint, payload, authHeader, onRetryStatus);
            parsed = parser(raw);
        } catch (err) {
            if (err.isAuth || err.message === "CANCELLED") throw err;
            return {
                keyword,
                platform: platformKey,
                mentioned: null,
                mention_position: null,
                sources_cited: [],
                competitor_mentions: {},
                ai_response_text: "",
                status: "error",
                error_message: err.message,
            };
        }

        if (parsed.error) {
            return {
                keyword,
                platform: platformKey,
                mentioned: null,
                mention_position: null,
                sources_cited: parsed.urls,
                competitor_mentions: {},
                ai_response_text: "",
                status: "error",
                error_message: parsed.error,
            };
        }

        if (!parsed.text.trim()) {
            return {
                keyword,
                platform: platformKey,
                mentioned: null,
                mention_position: null,
                sources_cited: parsed.urls,
                competitor_mentions: {},
                ai_response_text: "",
                status: "empty",
                error_message: "No response data returned.",
            };
        }

        const { mentioned, position } = detectBrandMention(parsed.text, cfg.brand_domain, cfg.brand_name);
        const compMentions = detectCompetitorMentions(parsed.text, cfg.competitors);
        return {
            keyword,
            platform: platformKey,
            mentioned,
            mention_position: position,
            sources_cited: parsed.urls,
            competitor_mentions: compMentions,
            ai_response_text: parsed.text,
            status: "ok",
            error_message: null,
        };
    }

    // Execution Flow
    function formatEta(seconds) {
        if (seconds === null || seconds === undefined) return "calculating...";
        if (seconds <= 0) return "almost done";
        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;
        return mins > 0 ? `~${mins}m ${secs}s remaining` : `~${secs}s remaining`;
    }

    function appendLog(text, cls) {
        const div = document.createElement("div");
        div.className = cls || "text-slate-200";
        div.textContent = text;
        liveLog.appendChild(div);
        liveLog.scrollTop = liveLog.scrollHeight;
        return div;
    }

    cancelBtn.addEventListener("click", () => {
        cancelRequested = true;
        cancelBtn.disabled = true;
        cancelBtn.textContent = "Cancelling...";
        progressStatus.textContent = "Cancelling current run...";
        if (activeAbortController) {
            activeAbortController.abort("CANCELLED");
        }
    });

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        hideFormError();

        const login = document.getElementById("login").value.trim();
        const password = document.getElementById("password").value;
        const brandDomainRaw = document.getElementById("brand_domain").value.trim();
        const brandName = document.getElementById("brand_name").value.trim();
        const country = document.getElementById("country").value;
        const language = document.getElementById("language").value;

        const normBrand = normalizeDomain(brandDomainRaw);
        const rawCompetitors = Array.from(document.querySelectorAll(".competitor-input")).map((el) => el.value.trim()).filter(Boolean);
        const seenComp = new Set(normBrand ? [normBrand] : []);
        const competitors = [];
        for (const c of rawCompetitors) {
            const norm = normalizeDomain(c);
            if (norm && !seenComp.has(norm)) {
                seenComp.add(norm);
                competitors.push(norm);
            }
        }

        const keywords = parseUniqueKeywords(parseKeywords(hvTextarea.value), parseKeywords(brandTextarea.value));

        if (!login || !password) {
            showFormError("DataForSEO API Login and API Password are required.");
            return;
        }
        if (!normBrand) {
            showFormError("Please enter a valid Brand Domain.");
            return;
        }
        if (!brandName) {
            showFormError("Please enter your Brand Name.");
            return;
        }
        if (keywords.length === 0) {
            showFormError("Please enter at least one keyword to track.");
            return;
        }

        const authHeader = encodeBasicAuth(login, password);
        setSubmitLoading(true);

        try {
            await verifyCredentials(authHeader);
        } catch (err) {
            setSubmitLoading(false);
            showFormError(err.message);
            return;
        }

        setSubmitLoading(false);
        await executeTrackerRun({
            brand_domain: normBrand,
            brand_name: brandName,
            country,
            language,
            competitors,
            keywords,
        }, authHeader);
    });

    async function executeTrackerRun(cfg, authHeader) {
        cancelRequested = false;
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel Run";

        const existingRuns = loadRuns();
        const runId = existingRuns.length > 0 ? Math.max(...existingRuns.map((r) => r.id)) + 1 : 1;
        const total = cfg.keywords.length * PLATFORMS.length;

        runningTitle.textContent = `Checking mentions for ${cfg.brand_name} (${cfg.brand_domain})`;
        runningSubtitle.textContent = `${cfg.keywords.length} keyword${cfg.keywords.length === 1 ? "" : "s"} \u00D7 5 AI platforms \u00B7 ${cfg.country} (${cfg.language})`;
        progressBar.style.width = "0%";
        progressCounter.textContent = `0 / ${total} (0%)`;
        progressStatus.textContent = "Running AI platform checks...";
        etaLabel.textContent = "Estimated time remaining: calculating...";
        liveLog.innerHTML = "";
        appendLog(`Run #${runId} started (${total} checks queued).`, "text-slate-400");

        switchView("running");

        const results = [];
        let step = 0;
        const startedAt = performance.now();

        try {
            for (const kw of cfg.keywords) {
                if (cancelRequested) break;
                for (const p of PLATFORMS) {
                    if (cancelRequested) break;
                    step += 1;
                    const prefix = `[${step}/${total}] "${kw}" \u2192 ${p.label}...`;
                    const rowEl = appendLog(`${prefix} \u23F3 running`, "text-sky-300");
                    progressStatus.textContent = `Checking "${kw}" on ${p.label}...`;

                    const res = await queryPlatform(p.key, kw, cfg, authHeader, (retryMsg) => {
                        rowEl.textContent = `${prefix} \u23F3 ${retryMsg}`;
                        rowEl.className = "text-amber-300";
                    });

                    results.push(res);

                    let badge = "";
                    let cls = "text-slate-300";
                    if (res.mentioned === true) {
                        badge = res.mention_position ? `\u2713 mentioned (position ${res.mention_position})` : "\u2713 mentioned";
                        cls = "text-emerald-400";
                    } else if (res.mentioned === false) {
                        badge = "\u2713 not mentioned";
                        cls = "text-rose-300";
                    } else {
                        const reason = res.error_message ? ` (${res.error_message})` : "";
                        badge = `\u26A0 no data / skipped${reason}`;
                        cls = "text-amber-300";
                    }
                    rowEl.textContent = `${prefix} ${badge}`;
                    rowEl.className = cls;

                    const pct = Math.round((step / total) * 100);
                    progressBar.style.width = `${pct}%`;
                    progressCounter.textContent = `${step} / ${total} (${pct}%)`;
                    const elapsedSec = (performance.now() - startedAt) / 1000;
                    const eta = Math.max(0, Math.round((elapsedSec / step) * (total - step)));
                    etaLabel.textContent = `Estimated time remaining: ${formatEta(eta)}`;
                }
            }
        } catch (err) {
            if (err.isAuth) {
                switchView("setup");
                showFormError(err.message);
                return;
            }
            if (err.message !== "CANCELLED") {
                appendLog(`\u2717 ${err.message}`, "text-red-400 font-semibold");
            }
        }

        const metrics = computeShareOfVoice(results, cfg.brand_domain, cfg.brand_name, cfg.competitors);
        const nowIso = new Date().toISOString().replace("T", " ").slice(0, 19);
        const runRecord = {
            id: runId,
            brand_domain: cfg.brand_domain,
            brand_name: cfg.brand_name,
            country: cfg.country,
            language: cfg.language,
            competitors: cfg.competitors,
            keywords: cfg.keywords,
            run_date: nowIso,
            results,
            metrics,
        };

        saveRun(runRecord);
        appendLog(
            cancelRequested ? "\u26A0 Run cancelled. Opening partial results..." : "\u2713 All checks complete. Opening dashboard...",
            cancelRequested ? "text-amber-300 font-semibold" : "text-emerald-400 font-semibold"
        );
        setTimeout(() => showDashboard(runId), 550);
    }

    // Dashboard Rendering
    function buildDashboardData(run) {
        const allRuns = loadRuns();
        const normBrand = normalizeDomain(run.brand_domain);
        const keywords = [];
        const seenKw = new Set();
        const cellMap = new Map();

        for (const r of run.results) {
            if (!seenKw.has(r.keyword)) {
                seenKw.add(r.keyword);
                keywords.push(r.keyword);
            }
            if (!cellMap.has(r.keyword)) cellMap.set(r.keyword, new Map());
            cellMap.get(r.keyword).set(r.platform, r);
        }

        const totalChecks = run.results.length;
        const brandMentions = run.results.filter((r) => r.mentioned === true).length;
        const mentionRate = totalChecks > 0 ? Math.round((brandMentions / totalChecks) * 1000) / 10 : 0.0;

        const competitorRows = (run.metrics || []).filter((m) => normalizeDomain(m.domain) !== normBrand);
        const hasCompetitors = competitorRows.length > 0;
        const topCompetitor = hasCompetitors
            ? competitorRows.reduce((best, cur) => (cur.total_mentions > best.total_mentions ? cur : best), competitorRows[0])
            : null;

        const platformCounts = PLATFORMS.map((p) => run.results.filter((r) => r.platform === p.key && r.mentioned === true).length);
        const topDomains = extractTopDomains(run.results, run.brand_domain, 10);

        const hasTrend = allRuns.length >= 2;
        const trendLabels = allRuns.map((r) => `Run #${r.id} (${r.run_date.slice(0, 16)})`);
        const runDomains = (run.metrics || []).map((m) => m.domain);
        const trendDatasets = runDomains.map((dom) => ({
            label: dom,
            is_brand: normalizeDomain(dom) === normBrand,
            data: allRuns.map((r) => {
                const found = (r.metrics || []).find((m) => m.domain === dom);
                return found ? found.total_mentions : 0;
            }),
        }));

        return {
            run,
            allRuns,
            keywords,
            cellMap,
            normBrand,
            totalChecks,
            brandMentions,
            mentionRate,
            hasCompetitors,
            topCompetitor,
            platformCounts,
            topDomains,
            hasTrend,
            trendLabels,
            trendDatasets,
        };
    }

    function destroyChart(id) {
        if (chartInstances[id]) {
            chartInstances[id].destroy();
            delete chartInstances[id];
        }
    }

    function showDashboard(runId) {
        const runs = loadRuns();
        const run = runs.find((r) => r.id === runId) || runs[runs.length - 1];
        if (!run) {
            switchView("setup");
            return;
        }
        currentViewRunId = run.id;
        switchView("dashboard");

        const d = buildDashboardData(run);

        document.getElementById("dash-brand-name").textContent = run.brand_name;
        document.getElementById("dash-brand-domain").textContent = run.brand_domain;
        document.getElementById("dash-locale").textContent = `${run.country} \u00B7 ${run.language}`;
        document.getElementById("dash-run-meta").textContent = `Run #${run.id} \u00B7 ${run.run_date} UTC`;

        const selector = document.getElementById("run-selector");
        if (d.allRuns.length > 1) {
            selector.classList.remove("hidden");
            selector.innerHTML = "";
            d.allRuns.slice().reverse().forEach((r) => {
                const opt = document.createElement("option");
                opt.value = String(r.id);
                opt.textContent = `Run #${r.id} \u2014 ${r.brand_name} (${r.run_date.slice(0, 10)})`;
                if (r.id === run.id) opt.selected = true;
                selector.appendChild(opt);
            });
            selector.onchange = () => showDashboard(Number(selector.value));
        } else {
            selector.classList.add("hidden");
        }

        document.getElementById("kpi-keywords").textContent = String(d.keywords.length);
        document.getElementById("kpi-checks").textContent = `${d.totalChecks} total platform checks`;
        document.getElementById("kpi-mentions").textContent = String(d.brandMentions);
        document.getElementById("kpi-mentions-sub").textContent = `out of ${d.totalChecks} checks (${d.mentionRate}%)`;
        document.getElementById("kpi-rate").textContent = `${d.mentionRate}%`;

        if (d.topCompetitor) {
            document.getElementById("kpi-top-comp").textContent = d.topCompetitor.domain;
            document.getElementById("kpi-top-comp-sub").textContent = `${d.topCompetitor.total_mentions} mentions (${d.topCompetitor.share_of_voice}%)`;
        } else {
            document.getElementById("kpi-top-comp").textContent = "None tracked";
            document.getElementById("kpi-top-comp-sub").textContent = "Add competitors in your next run";
        }

        // Heatmap
        const hmHead = PLATFORMS.map((p) => `<th class="text-center py-3 px-3 font-semibold text-slate-700 min-w-[120px]">${escapeHtml(p.label)}</th>`).join("");
        const hmBody = d.keywords.map((kw) => {
            const pMap = d.cellMap.get(kw) || new Map();
            const cells = PLATFORMS.map((p) => {
                const cell = pMap.get(p.key);
                if (cell && cell.mentioned === true) {
                    const posText = cell.mention_position ? `Pos ${cell.mention_position}` : "Yes";
                    return `<td class="py-2 px-2 text-center"><div class="rounded-lg bg-emerald-100 text-emerald-800 border border-emerald-200 py-2 px-2 font-semibold text-xs">&#10003; ${posText}</div></td>`;
                }
                if (cell && cell.mentioned === false) {
                    return `<td class="py-2 px-2 text-center"><div class="rounded-lg bg-rose-100 text-rose-800 border border-rose-200 py-2 px-2 font-medium text-xs">&times; No</div></td>`;
                }
                return `<td class="py-2 px-2 text-center"><div class="rounded-lg bg-slate-100 text-slate-500 border border-slate-200 py-2 px-2 font-medium text-xs inline-flex items-center justify-center gap-1 w-full"><span>&#9888;</span><span>No Data</span></div></td>`;
            }).join("");
            return `<tr class="hover:bg-slate-50/70"><td class="py-3 px-4 font-medium text-slate-900">${escapeHtml(kw)}</td>${cells}</tr>`;
        }).join("");
        document.getElementById("heatmap-container").innerHTML = `
            <table class="w-full text-sm border-collapse">
                <thead><tr class="border-b border-slate-200 bg-slate-50"><th class="text-left py-3 px-4 font-semibold text-slate-700 min-w-[200px]">Keyword</th>${hmHead}</tr></thead>
                <tbody class="divide-y divide-slate-100">${hmBody}</tbody>
            </table>
        `;

        // Chart 2: Share of Voice
        destroyChart("sovChart");
        const sovWrapper = document.getElementById("sov-wrapper");
        if (d.hasCompetitors) {
            sovWrapper.innerHTML = '<canvas id="sovChart"></canvas>';
            const barValueLabels = {
                id: "barValueLabels",
                afterDatasetsDraw(chart) {
                    const { ctx } = chart;
                    chart.data.datasets.forEach((ds, i) => {
                        chart.getDatasetMeta(i).data.forEach((bar, idx) => {
                            ctx.save();
                            ctx.fillStyle = "#1e293b";
                            ctx.font = "600 12px Inter, sans-serif";
                            ctx.textBaseline = "middle";
                            ctx.fillText(` ${ds.data[idx]}`, bar.x + 6, bar.y);
                            ctx.restore();
                        });
                    });
                },
            };
            chartInstances.sovChart = new Chart(document.getElementById("sovChart"), {
                type: "bar",
                data: {
                    labels: run.metrics.map((m) => m.domain),
                    datasets: [{
                        label: "Mentions",
                        data: run.metrics.map((m) => m.total_mentions),
                        backgroundColor: run.metrics.map((m) => m.is_brand ? "#4361ee" : "#94a3b8"),
                        borderRadius: 6,
                        barThickness: 24,
                    }],
                },
                options: {
                    indexAxis: "y",
                    responsive: true,
                    maintainAspectRatio: false,
                    layout: { padding: { right: 32 } },
                    plugins: {
                        legend: { display: false },
                        tooltip: {
                            callbacks: {
                                label: (ctx) => {
                                    const pct = run.metrics[ctx.dataIndex].share_of_voice;
                                    return ` ${ctx.raw} mentions (${pct}% share of voice)`;
                                },
                            },
                        },
                    },
                    scales: {
                        x: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#f1f5f9" } },
                        y: { grid: { display: false } },
                    },
                },
                plugins: [barValueLabels],
            });
        } else {
            sovWrapper.innerHTML = `<div class="h-full flex items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center"><p class="text-sm text-slate-600 max-w-xs">Add competitors in your next run to see share-of-voice comparison.</p></div>`;
        }

        // Chart 3: Platform Breakdown
        destroyChart("platformChart");
        document.getElementById("platform-subtitle").textContent = `Keywords where ${run.brand_name} was mentioned per AI platform.`;
        document.getElementById("platform-wrapper").innerHTML = '<canvas id="platformChart"></canvas>';
        chartInstances.platformChart = new Chart(document.getElementById("platformChart"), {
            type: "doughnut",
            data: {
                labels: PLATFORMS.map((p) => p.label),
                datasets: [{
                    data: d.platformCounts,
                    backgroundColor: ["#4361ee", "#10b981", "#06b6d4", "#f59e0b", "#8b5cf6"],
                    borderWidth: 2,
                    borderColor: "#ffffff",
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: "62%",
                plugins: {
                    legend: { position: "bottom" },
                    tooltip: {
                        callbacks: {
                            label: (ctx) => {
                                const sum = ctx.dataset.data.reduce((a, b) => a + b, 0);
                                const pct = sum > 0 ? ((ctx.raw / sum) * 100).toFixed(1) : "0.0";
                                return ` ${ctx.label}: ${ctx.raw} (${pct}%)`;
                            },
                        },
                    },
                },
            },
        });

        // Chart 4: Trend Over Time
        destroyChart("trendChart");
        const trendWrapper = document.getElementById("trend-wrapper");
        if (d.hasTrend) {
            trendWrapper.innerHTML = '<canvas id="trendChart"></canvas>';
            const palette = ["#4361ee", "#ef4444", "#10b981", "#f59e0b", "#8b5cf6", "#06b6d4", "#ec4899"];
            chartInstances.trendChart = new Chart(document.getElementById("trendChart"), {
                type: "line",
                data: {
                    labels: d.trendLabels,
                    datasets: d.trendDatasets.map((ds, idx) => ({
                        label: ds.label,
                        data: ds.data,
                        borderColor: ds.is_brand ? "#4361ee" : palette[(idx + 1) % palette.length],
                        backgroundColor: ds.is_brand ? "#4361ee" : palette[(idx + 1) % palette.length],
                        borderWidth: ds.is_brand ? 3 : 2,
                        tension: 0.25,
                        fill: false,
                        pointRadius: 4,
                    })),
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { position: "bottom" } },
                    scales: {
                        y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#f1f5f9" } },
                        x: { grid: { display: false } },
                    },
                },
            });
        } else {
            trendWrapper.innerHTML = `<div class="h-full flex items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center"><p class="text-sm text-slate-600 max-w-xs">Run the tracker again next week to see trends over time.</p></div>`;
        }

        // Chart 5: Top Mentioned Domains
        destroyChart("topDomainsChart");
        const topWrapper = document.getElementById("top-domains-wrapper");
        if (d.topDomains.length > 0) {
            topWrapper.innerHTML = '<canvas id="topDomainsChart"></canvas>';
            chartInstances.topDomainsChart = new Chart(document.getElementById("topDomainsChart"), {
                type: "bar",
                data: {
                    labels: d.topDomains.map((t) => t.domain),
                    datasets: [{
                        label: "Responses Mentioning Domain",
                        data: d.topDomains.map((t) => t.count),
                        backgroundColor: d.topDomains.map((t) => t.is_brand ? "#4361ee" : "#cbd5e1"),
                        borderRadius: 6,
                    }],
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    plugins: { legend: { display: false } },
                    scales: {
                        y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: "#f1f5f9" } },
                        x: { grid: { display: false } },
                    },
                },
            });
        } else {
            topWrapper.innerHTML = `<div class="h-full flex items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 p-8 text-center"><p class="text-sm text-slate-600">No domain mentions detected in the collected responses.</p></div>`;
        }

        // Full AI Responses Accordion
        const highlightTerms = [...new Set([d.normBrand, run.brand_domain, run.brand_name].map((t) => String(t || "").trim()).filter(Boolean))]
            .sort((a, b) => b.length - a.length);
        const highlightRx = highlightTerms.length > 0 ? new RegExp(`(${highlightTerms.map(escapeRegex).join("|")})`, "gi") : null;
        const highlightText = (txt) => {
            const safe = escapeHtml(txt);
            return highlightRx ? safe.replace(highlightRx, '<mark class="brand-highlight">$1</mark>') : safe;
        };

        const acc = document.getElementById("responses-accordion");
        acc.innerHTML = "";
        d.keywords.forEach((kw) => {
            const pMap = d.cellMap.get(kw) || new Map();
            let kwMentions = 0;
            const cardsHtml = PLATFORMS.map((p) => {
                const cell = pMap.get(p.key);
                const m = cell ? cell.mentioned : null;
                if (m === true) kwMentions += 1;
                let badge = '<span class="text-xs font-medium px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600">&#9888; No Data / Error</span>';
                if (m === true) {
                    const pos = cell.mention_position ? ` (Line ${cell.mention_position})` : "";
                    badge = `<span class="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">&#10003; Mentioned${pos}</span>`;
                } else if (m === false) {
                    badge = '<span class="text-xs font-medium px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800">Not Mentioned</span>';
                }
                const body = cell && cell.ai_response_text
                    ? `<div class="text-xs sm:text-sm text-slate-700 whitespace-pre-wrap leading-relaxed bg-slate-50 rounded-lg p-3.5 border border-slate-100 max-h-72 overflow-y-auto">${highlightText(cell.ai_response_text)}</div>`
                    : '<p class="text-xs text-slate-400 italic">No response text returned for this check.</p>';
                return `<div class="rounded-lg border border-slate-200 bg-white p-4"><div class="flex flex-wrap items-center justify-between gap-2 mb-2.5"><span class="font-semibold text-sm text-slate-900">${escapeHtml(p.label)}</span>${badge}</div>${body}</div>`;
            }).join("");

            const item = document.createElement("div");
            item.className = "bg-white";
            item.innerHTML = `
                <button type="button" class="w-full px-5 py-4 flex items-center justify-between gap-4 text-left hover:bg-slate-50 transition-colors" aria-expanded="false">
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="font-semibold text-sm text-slate-900 truncate">${escapeHtml(kw)}</span>
                        <span class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${kwMentions > 0 ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"}">
                            ${kwMentions} / ${PLATFORMS.length} mentions
                        </span>
                    </div>
                    <svg class="w-4 h-4 text-slate-400 transition-transform duration-200 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/>
                    </svg>
                </button>
                <div class="hidden border-t border-slate-100 bg-slate-50/60 p-5 space-y-4">${cardsHtml}</div>
            `;
            const btn = item.querySelector("button");
            const panel = item.querySelector("div");
            const chev = item.querySelector("svg");
            btn.addEventListener("click", () => {
                const open = !panel.classList.contains("hidden");
                panel.classList.toggle("hidden", open);
                btn.setAttribute("aria-expanded", String(!open));
                chev.classList.toggle("rotate-180", !open);
            });
            acc.appendChild(item);
        });

        // Sources Being Cited
        document.getElementById("sources-subtitle").textContent = `URLs cited by AI platforms. Rows or URLs from ${run.brand_domain} are highlighted.`;
        const citedRows = run.results.filter((r) => Array.isArray(r.sources_cited) && r.sources_cited.length > 0);
        const sourcesContainer = document.getElementById("sources-container");
        if (citedRows.length === 0) {
            sourcesContainer.innerHTML = '<p class="text-sm text-slate-500 italic">No cited source URLs were returned in this run.</p>';
        } else {
            const pLabels = Object.fromEntries(PLATFORMS.map((p) => [p.key, p.label]));
            const rowsHtml = citedRows.map((r) => {
                let hasBrand = false;
                const ul = r.sources_cited.map((u) => {
                    const isBrand = d.normBrand && normalizeDomain(u).includes(d.normBrand);
                    if (isBrand) hasBrand = true;
                    return `<li class="break-all text-xs"><a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer" class="${isBrand ? "font-semibold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded" : "text-[#4361ee] hover:underline"}">${escapeHtml(u)}</a></li>`;
                }).join("");
                const badge = hasBrand ? '<span class="ml-1.5 inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-100 text-emerald-800">Brand Cited</span>' : "";
                return `<tr class="${hasBrand ? "bg-emerald-50/60" : "hover:bg-slate-50"}"><td class="py-3 px-4 font-medium text-slate-900 align-top whitespace-nowrap">${escapeHtml(r.keyword)}${badge}</td><td class="py-3 px-4 text-slate-700 align-top whitespace-nowrap">${escapeHtml(pLabels[r.platform] || r.platform)}</td><td class="py-3 px-4 align-top"><ul class="space-y-1">${ul}</ul></td></tr>`;
            }).join("");
            sourcesContainer.innerHTML = `
                <table class="w-full text-sm border-collapse">
                    <thead><tr class="border-b border-slate-200 bg-slate-50"><th class="text-left py-3 px-4 font-semibold text-slate-700">Keyword</th><th class="text-left py-3 px-4 font-semibold text-slate-700">Platform</th><th class="text-left py-3 px-4 font-semibold text-slate-700">Source URLs Cited</th></tr></thead>
                    <tbody class="divide-y divide-slate-100">${rowsHtml}</tbody>
                </table>
            `;
        }

        document.getElementById("run-again-btn").onclick = () => switchView("setup");
        document.getElementById("download-report-btn").onclick = () => downloadSelfContainedReport(d);
    }

    function downloadSelfContainedReport(d) {
        const run = d.run;
        const datePart = run.run_date.slice(0, 10);
        const safeDom = (d.normBrand || "brand").replace(/[^a-zA-Z0-9.-]+/g, "-");
        const filename = `AI-Mention-Report-${safeDom}-${datePart}.html`;

        const payload = {
            has_competitors: d.hasCompetitors,
            has_trend: d.hasTrend,
            sov: {
                labels: run.metrics.map((m) => m.domain),
                counts: run.metrics.map((m) => m.total_mentions),
                is_brand: run.metrics.map((m) => m.is_brand),
            },
            platform: {
                labels: PLATFORMS.map((p) => p.label),
                counts: d.platformCounts,
            },
            trend: {
                labels: d.trendLabels,
                datasets: d.trendDatasets,
            },
            top_domains: {
                labels: d.topDomains.map((t) => t.domain),
                counts: d.topDomains.map((t) => t.count),
                is_brand: d.topDomains.map((t) => t.is_brand),
            },
        };

        const heatmapHtml = document.getElementById("heatmap-container").innerHTML;
        const sourcesHtml = document.getElementById("sources-container").innerHTML;
        const responsesHtml = document.getElementById("responses-accordion").innerHTML;
        const topCompText = d.topCompetitor
            ? `${escapeHtml(d.topCompetitor.domain)} with ${d.topCompetitor.total_mentions} mentions`
            : "No competitors included in this run";

        const reportHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(run.brand_name)} — AI Mention Tracking Report — ${escapeHtml(datePart)}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<script src="https://cdn.tailwindcss.com"><\/script>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js"><\/script>
<style>
body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
.card-surface { background: #fff; border: 1px solid #e2e8f0; border-radius: 0.75rem; box-shadow: 0 1px 3px rgba(15,23,42,0.06); }
mark.brand-highlight { background-color: #fef08a; color: #0f172a; padding: 0 2px; border-radius: 2px; font-weight: 600; }
</style>
</head>
<body class="bg-slate-50 text-slate-900 antialiased p-6 md:p-10">
<div class="max-w-6xl mx-auto space-y-6">
<header class="rounded-xl bg-[#1a1a2e] text-white p-6 md:p-8 shadow-sm">
<p class="text-xs font-semibold uppercase tracking-wider text-indigo-300 mb-1">AI Mention Tracking Report</p>
<h1 class="text-2xl md:text-3xl font-bold tracking-tight">${escapeHtml(run.brand_name)} &mdash; AI Mention Tracking Report &mdash; ${escapeHtml(datePart)}</h1>
<p class="text-sm text-slate-300 mt-1.5">Domain: ${escapeHtml(run.brand_domain)} &middot; Country: ${escapeHtml(run.country)} &middot; Language: ${escapeHtml(run.language)} &middot; Run #${run.id} (${escapeHtml(run.run_date)} UTC)</p>
</header>

<section class="card-surface p-6">
<h2 class="text-lg font-semibold text-slate-900 mb-3">Summary</h2>
<ul class="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm text-slate-700">
<li class="p-3 rounded-lg bg-slate-50 border border-slate-200"><strong>Total keywords tracked:</strong> ${d.keywords.length}</li>
<li class="p-3 rounded-lg bg-slate-50 border border-slate-200"><strong>Platforms checked:</strong> ${PLATFORMS.map((p) => p.label).join(", ")}</li>
<li class="p-3 rounded-lg bg-slate-50 border border-slate-200"><strong>Brand visibility:</strong> Brand mentioned in ${d.brandMentions} out of ${d.totalChecks} total checks (${d.mentionRate}%)</li>
<li class="p-3 rounded-lg bg-slate-50 border border-slate-200"><strong>Top competitor:</strong> ${topCompText}</li>
</ul>
</section>

<section class="card-surface p-6">
<h2 class="text-lg font-semibold text-slate-900 mb-4">1. Mention Heatmap (Keyword &times; Platform)</h2>
<div class="overflow-x-auto">${heatmapHtml}</div>
</section>

<div class="grid grid-cols-1 md:grid-cols-2 gap-6">
<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-3">2. Competitor Share of Voice</h2>${d.hasCompetitors ? '<div class="h-72"><canvas id="sovChart"></canvas></div>' : '<p class="text-sm text-slate-500 py-12 text-center">Add competitors in your next run to see share-of-voice comparison.</p>'}</section>
<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-3">3. Platform Breakdown</h2><div class="h-72"><canvas id="platformChart"></canvas></div></section>
<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-3">4. Trend Over Time</h2>${d.hasTrend ? '<div class="h-72"><canvas id="trendChart"></canvas></div>' : '<p class="text-sm text-slate-500 py-12 text-center">Run the tracker again next week to see trends over time.</p>'}</section>
<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-3">5. Top Mentioned Domains</h2>${d.topDomains.length > 0 ? '<div class="h-72"><canvas id="topDomainsChart"></canvas></div>' : '<p class="text-sm text-slate-500 py-12 text-center">No domain mentions detected.</p>'}</section>
</div>

<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-4">Sources Being Cited</h2><div class="overflow-x-auto">${sourcesHtml}</div></section>
<section class="card-surface p-6"><h2 class="text-lg font-semibold mb-4">Full AI Responses</h2><div class="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden">${responsesHtml.replace(/class="hidden border-t/g, 'class="border-t')}</div></section>
</div>
<script>
(function(){
const payload=${JSON.stringify(payload).replace(/<\/script/gi, "<\\/script")};
if(document.getElementById('sovChart')&&payload.has_competitors){new Chart(document.getElementById('sovChart'),{type:'bar',data:{labels:payload.sov.labels,datasets:[{label:'Mentions',data:payload.sov.counts,backgroundColor:payload.sov.is_brand.map(b=>b?'#4361ee':'#94a3b8'),borderRadius:6}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}}}});}
if(document.getElementById('platformChart')){new Chart(document.getElementById('platformChart'),{type:'doughnut',data:{labels:payload.platform.labels,datasets:[{data:payload.platform.counts,backgroundColor:['#4361ee','#10b981','#06b6d4','#f59e0b','#8b5cf6']}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom'}}}});}
if(document.getElementById('trendChart')&&payload.has_trend){const pal=['#4361ee','#ef4444','#10b981','#f59e0b','#8b5cf6','#06b6d4'];new Chart(document.getElementById('trendChart'),{type:'line',data:{labels:payload.trend.labels,datasets:payload.trend.datasets.map((ds,i)=>({label:ds.label,data:ds.data,borderColor:ds.is_brand?'#4361ee':pal[(i+1)%pal.length],borderWidth:ds.is_brand?3:2,tension:0.25,fill:false}))},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{position:'bottom'}}}});}
if(document.getElementById('topDomainsChart')&&payload.top_domains.labels.length>0){new Chart(document.getElementById('topDomainsChart'),{type:'bar',data:{labels:payload.top_domains.labels,datasets:[{label:'Responses Mentioning Domain',data:payload.top_domains.counts,backgroundColor:payload.top_domains.is_brand.map(b=>b?'#4361ee':'#cbd5e1'),borderRadius:6}]},options:{responsive:true,maintainAspectRatio:false,plugins:{legend:{display:false}}}});}
})();
<\/script>
</body>
</html>`;

        const blob = new Blob([reportHtml], { type: "text/html;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // Initialize sidebar runs
    renderSidebarRuns();
})();
