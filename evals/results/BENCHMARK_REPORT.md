# Hoskary Hotel & Travel Intelligence Agent — Evaluation Benchmark Report

> Generated: `2026-12-14T16:29:50.641Z` · Dataset: `evals/intel-eval-dataset.json` (20 curated queries across EN / FR / TR · Bodrum, Marrakech, Limassol, Nice, Positano, Kyoto)

## Executive Scorecard

| Metric | Offline 20-Case Suite (`$0` API cost) | Live Production Run | Gate |
| :--- | :--- | :--- | :--- |
| **Overall Case Pass Rate** | **100.0%** (20/20) | **100.0%** (5/5 executed, 15 skipped) | 100% offline |
| **1. Tool Selection Accuracy** (`toolSelectionAccuracy`) | **100.0%** (20/20) | **100.0%** (5/5) | >= 95% |
| **2. Strict JSON Schema Pass Rate** (`schemaPassRate`) | **100.0%** (20/20) | **100.0%** (5/5) | 100% |
| **3. Citation Integrity Rate** (`citationIntegrityRate`) | **100.0%** (17/17) · 100.0% HTTPS | **100.0%** (5/5) · 100.0% HTTPS | 100% (0 dupes) |
| **4. Consistency & Audit Guard Rate** (`consistencyAndGuardRate`) | **100.0%** (20/20) | **100.0%** (5/5) | 100% |
| **5. Chaos Failover Resilience** (`failoverResilienceRate`) | **100.0%** (3/3) | _Offline-verified (3/3 chaos cases)_ | 100% |
| **6. End-to-End Latency (`p50 / p95 / max`)** | 39ms / 83ms / 159ms | 15150ms / 19174ms / 19174ms | < 2000ms total offline |
| **Secret Redaction & Zero Key Leakage** | **100.0%** (20/20) | **100.0%** (5/5) | 100% |
| **Total Suite Wall Time** | 898ms | 79308ms (https://hoskary.com/api/intel/query) | Reproducible |

## System Architecture & Multi-Provider Failover Pipeline

```mermaid
flowchart TD
    Client["Client / Eval Harness (POST /api/intel/query)"] --> Worker["Cloudflare Worker (CSRF + Daily Rate Limit)"]
    Worker --> Cache{"D1 24h Cache (intel_reports)"}
    Cache -- "HIT (<24h)" --> CachedResp["Instant Cached Brief + Trace"]
    Cache -- "MISS" --> Orch["4-Tool Agent Orchestrator (Planner)"]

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

## Per-Category Pass/Fail Breakdown (Offline 20-Case Suite)

| Category | Total | Passed | Failed | Skipped | Pass Rate | Key Assertions Verified |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Hotel Audits (`hotel_audit`) | 6 | 6 | 0 | 0 | **100.0%** | 4-tool orchestration, direct booking engine detection, canonical room count, EN/FR/TR markets |
| Travel Research (`travel_research`) | 5 | 5 | 0 | 0 | **100.0%** | Strict `hotel_website_audit` skip, aggregate Places benchmarks, `hotelContext: null` Market CTA |
| Disambiguation Guards (`disambiguation`) | 3 | 3 | 0 | 0 | **100.0%** | Brand-name token overlap guard (`nameScore < 0.4`), early exit before search/audit/synthesis |
| Audit Truthfulness Guards (`audit_guards`) | 3 | 3 | 0 | 0 | **100.0%** | Cloudflare/SPA `unverified` guard, large-resort `Estimate requires room count`, 0 duplicate citations |
| Chaos Failover (`chaos_failover`) | 3 | 3 | 0 | 0 | **100.0%** | Tavily 429 -> Serper 200, Gemini 503 -> Groq 200, Cloudflare 403 + 3-tier search -> Gemini Grounding |
| **Total** | **20** | **20** | **0** | **0** | **100.0%** | Full 20-query hospitality & resilience benchmark |

## Tool Latency Breakdown (Offline Suite)

| Tool / Stage | Executed Calls | Skipped | p50 (ms) | p95 (ms) | max (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `google_places_lookup` | 20 | 0 | 7ms | 8ms | 51ms |
| `live_web_search` | 17 | 3 | 9ms | 45ms | 45ms |
| `hotel_website_audit` | 11 | 9 | 10ms | 66ms | 66ms |
| `structured_brief_synthesizer` | 17 | 3 | 13ms | 53ms | 53ms |
| **End-to-End Request** | **20** | **0** | **39ms** | **83ms** | **159ms** |

### Live Production Run Latency Breakdown

| Tool / Stage | Executed Calls | Skipped | p50 (ms) | p95 (ms) | max (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `google_places_lookup` | 5 | 0 | 562ms | 972ms | 972ms |
| `live_web_search` | 5 | 0 | 3009ms | 3583ms | 3583ms |
| `hotel_website_audit` | 3 | 2 | 922ms | 1112ms | 1112ms |
| `structured_brief_synthesizer` | 5 | 0 | 9558ms | 14663ms | 14663ms |
| **End-to-End Request (Live)** | **5** | **0** | **15150ms** | **19174ms** | **19174ms** |

## Per-Case Results Matrix (Offline Suite)

| ID | Category | Market (Lang) | Mode | Tools | Schema | Citations | Guards | Failover | Latency | Result |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `HA-01` | `hotel_audit` | Bodrum, Turkey (tr) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 159ms | **PASSED** |
| `HA-02` | `hotel_audit` | Nice, France (fr) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 41ms | **PASSED** |
| `HA-03` | `hotel_audit` | Marrakech, Morocco (fr) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 47ms | **PASSED** |
| `HA-04` | `hotel_audit` | Limassol, Cyprus (en) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 39ms | **PASSED** |
| `HA-05` | `hotel_audit` | Positano, Italy (en) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 39ms | **PASSED** |
| `HA-06` | `hotel_audit` | Kyoto, Japan (en) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 38ms | **PASSED** |
| `TR-01` | `travel_research` | Bodrum, Turkey (tr) | `travel_research` | PASS | PASS | PASS | PASS | N/A | 30ms | **PASSED** |
| `TR-02` | `travel_research` | Nice, France (fr) | `travel_research` | PASS | PASS | PASS | PASS | N/A | 29ms | **PASSED** |
| `TR-03` | `travel_research` | Marrakech, Morocco (en) | `travel_research` | PASS | PASS | PASS | PASS | N/A | 29ms | **PASSED** |
| `TR-04` | `travel_research` | Positano, Italy (en) | `travel_research` | PASS | PASS | PASS | PASS | N/A | 30ms | **PASSED** |
| `TR-05` | `travel_research` | Kyoto, Japan (en) | `travel_research` | PASS | PASS | PASS | PASS | N/A | 30ms | **PASSED** |
| `DA-01` | `disambiguation` | Bodrum, Turkey (tr) | `hotel_audit` | PASS | PASS | N/A | PASS | N/A | 7ms | **PASSED** |
| `DA-02` | `disambiguation` | Limassol, Cyprus (en) | `hotel_audit` | PASS | PASS | N/A | PASS | N/A | 7ms | **PASSED** |
| `DA-03` | `disambiguation` | Nice, France (fr) | `hotel_audit` | PASS | PASS | N/A | PASS | N/A | 7ms | **PASSED** |
| `AG-01` | `audit_guards` | Limassol, Cyprus (en) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 49ms | **PASSED** |
| `AG-02` | `audit_guards` | Bodrum, Turkey (tr) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 44ms | **PASSED** |
| `AG-03` | `audit_guards` | Marrakech, Morocco (fr) | `hotel_audit` | PASS | PASS | PASS | PASS | N/A | 39ms | **PASSED** |
| `CF-01` | `chaos_failover` | Bodrum, Turkey (en) | `travel_research` | PASS | PASS | PASS | PASS | PASS | 62ms | **PASSED** |
| `CF-02` | `chaos_failover` | Nice, France (fr) | `hotel_audit` | PASS | PASS | PASS | PASS | PASS | 78ms | **PASSED** |
| `CF-03` | `chaos_failover` | Kyoto, Japan (en) | `hotel_audit` | PASS | PASS | PASS | PASS | PASS | 83ms | **PASSED** |

## Reproducibility

```bash
# Run deterministic 20-query offline benchmark (< 2s, $0 API cost)
npm run eval:intel

# Run quota-safe live benchmark (5 interleaved cases within anonymous daily cap, 2000ms pacing)
npm run eval:intel:live

# Run authenticated 8-case live benchmark (requires HOSKARY_EVAL_TOKEN or --auth-token)
HOSKARY_EVAL_TOKEN="<bearer>" npm run eval:intel:live:auth

# Verify evaluation harness assertions, failure injection, and agent unit tests
node tests/intel-eval.mjs && npm run test:intel
```
