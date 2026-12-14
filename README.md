# Hoskary Hotel & Travel Intelligence Agent — Evaluation Harness & Production Benchmarks

**Live Production Agent:** [https://hoskary.com/intel](https://hoskary.com/intel) *(inspect real-time tool latencies, failover logs, and cache status inside the **Engineer View** drawer)*

A production multi-tool AI agent built on **Cloudflare Workers + D1** that audits independent hotels and synthesizes live travel market intelligence. It orchestrates **Google Places API (New)**, **Tavily / Serper / Gemini Search Grounding**, an **SSRF-protected website auditor**, and a **3-tier strict-JSON synthesizer** with automated failover and a reproducible 20-query evaluation harness.

## Executive Benchmark Scorecard

Evaluated across 20 curated hospitality queries spanning **English, French, and Turkish** markets (Bodrum, Marrakech, Limassol, Nice, Positano, Kyoto). Full report: [evals/results/BENCHMARK_REPORT.md](./evals/results/BENCHMARK_REPORT.md).

| Metric | Offline 20-Case Suite ($0 cost) | Live Production Run (hoskary.com) | Gate |
| :--- | :---: | :---: | :---: |
| **Overall Case Pass Rate** | **100.0%** (20/20) | **100.0%** (5/5 interleaved) | 100% |
| **Tool Selection Accuracy** | **100.0%** (20/20) | **100.0%** (5/5) | >= 95% |
| **Strict JSON Schema Pass Rate** | **100.0%** (20/20) | **100.0%** (5/5) | 100% |
| **Citation Integrity & Deduplication** | **100.0%** (17/17 · 100% HTTPS) | **100.0%** (5/5 · 100% HTTPS) | 100% (0 dupes) |
| **Consistency & Hallucination Guards** | **100.0%** (20/20) | **100.0%** (5/5) | 100% |
| **Chaos Failover Resilience** | **100.0%** (3/3 fault-injected) | *Offline-verified (3/3)* | 100% |
| **End-to-End Latency (p50 / p95)** | 39ms / 83ms (898ms total) | 15.15s / 19.17s *(uncached live)* | Reproducible |
| **Secret Redaction & Zero Leakage** | **100.0%** (20/20) | **100.0%** (5/5) | 100% |

## Eval-Driven Engineering: 12.5% -> 100% Live Pass Rate

Passing 20/20 offline mocks was only step one—the first live production run scored **1/8 (12.5%)** and uncovered four real production issues that were fixed and re-verified:

1. **Upstream 503 + 429 Cascading Spikes:** During live load, gemini-3.5-flash-lite returned HTTP 503 and primary Groq synthesis hit HTTP 429. Extended the Gemini chain (3.5-flash-lite -> 3.8-flash -> 4-hydrogen) to retry on 503/429 and added a secondary Groq model (llama-3.3-70b-versatile) before falling back to deterministic grounded JSON.
2. **Legacy http:// Places URLs:** Google Places often stores legacy http:// URLs that redirect to https://. Updated the auditor to persist canonical post-redirect https:// URLs (100% HTTPS across all live runs).
3. **Entity Disambiguation Guard:** Token-overlap brand matching (nameScore < 0.4) catches weak matches early instead of auditing the wrong hotel.
4. **Honest Audit Guardrails:** Protected Cloudflare/SPA sites return unverified instead of falsely claiming a missing booking engine, and large resorts (>= 2,000 reviews) never inherit boutique room defaults.

## System Architecture

```mermaid
flowchart TD
    Client["Client / Eval Harness (POST /api/intel/query)"] --> Worker["Cloudflare Worker (CSRF + Daily Rate Limit)"]
    Worker --> Cache{"D1 24h Cache (intel_reports)"}
    Cache -- "HIT (<24h)" --> CachedResp["Instant Cached Brief + Trace"]
    Cache -- "MISS" --> Orch["4-Tool Agent Orchestrator"]

    Orch --> T1["Tool 1: google_places_lookup (Name-Match Guard)"]
    T1 -- "Weak Brand Match" --> Disambig["Early Return: needsDisambiguation"]

    Orch --> T2["Tool 2: live_web_search"]
    T2 --> S1["1. Tavily Search API"]
    S1 -- "429 / Error / Timeout" --> S2["2. Serper Google Search"]
    S2 -- "Error / Timeout" --> S3["3. Gemini Google Search Grounding"]

    Orch --> T3["Tool 3: hotel_website_audit (Cloudflare/JS + Resort Guards)"]
    Orch -. "travel_research mode" .-> SkipT3["Skipped (Market Separation + Market CTA)"]

    T1 --> T4["Tool 4: structured_brief_synthesizer (Canonical Rooms + Dedupe)"]
    S1 --> T4
    S2 --> T4
    S3 --> T4
    T3 --> T4

    T4 --> L1["1. Gemini Chain (3.5-flash-lite -> 3.8-flash -> 4-hydrogen)"]
    L1 -- "503 / 429 / 404 / Error" --> L2["2. Groq Chain (openai/gpt-oss-20b -> llama-3.3-70b-versatile)"]
    L2 -- "429 / 503 / Error" --> L3["3. Deterministic Grounded Fallback"]

    L1 --> D1Write["Persist D1 24h Cache (Shareable /intel/:slug)"]
    L2 --> D1Write
    L3 --> D1Write
    D1Write --> FinalResp["Strict JSON Brief + Agent Trace + hotelContext"]
```

## Run the Live Benchmark Yourself

Zero API keys required—benchmarks the live production endpoint within the anonymous 5-brief daily quota:

```bash
git clone https://github.com/abubakrb17/hoskary-intel-agent-evals.git
cd hoskary-intel-agent-evals
node evals/intel-agent-eval.mjs --mode=live --limit=5
```
