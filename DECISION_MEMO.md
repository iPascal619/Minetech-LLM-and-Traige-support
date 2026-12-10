Project: MineTech Operations Intelligence Platform

Candidate: Chukwuma Pascal Onuoha

Architecture Philosophy:  keep the user experience clean, but make the backend disciplined. Zero-cost, fully air-gapped, deterministic degradation.

1. Model Choice, Quantization & Serving
Decision: qwen2.5:3b served via Ollama, utilizing Ollama's default 4-bit quantization (Q4_K_M).

The "Why": The constraint was a zero-cost, self-hosted deployment. While 7B+ models produce richer prose, the incident triage workflow strictly requires perfect JSON schema adherence. Instruction-tuned Qwen 2.5 at 3B parameters is uniquely disciplined at structured extraction while remaining small enough to run in CPU RAM without thrashing.

The Trade-off: A smaller model sacrifices conversational nuance for speed and hardware compatibility.

The Path Forward: Because the Ollama REST implementation is model-agnostic, upgrading to a GPU-hosted 8B or 14B model served by Ollama requires zero code changes—only an environment variable update. Moving to a different serving stack (e.g., vLLM or a hosted API) would mean replacing one small client module, src/lib/ollama.ts.

2. Retrieval Strategy (RAG)
Decision: Hybrid retrieval using PostgreSQL (pgvector) with a deterministic keyword fallback.

The "Why": Each document is split into passages of up to 420 characters, and each passage is embedded locally using nomic-embed-text and stored directly in Postgres to avoid the "dual-write" problem of introducing a separate vector database. A question retrieves the three passages closest to it above a cosine similarity of 0.6, and those passages go to the model as context and to the user as citations. If no passage qualifies, it safely falls back to standard ILIKE SQL keyword matching.

Why passages, and why 0.6: the first version embedded each whole document as one vector with a 0.75 threshold. Testing on 2026-12-10 with seven SOP documents showed that only the shortest document ever passed vector search; the rest were found by keyword fallback, and the model was sent the first five passages of a matched document rather than the relevant ones. Measured with nomic-embed-text, on-topic questions scored 0.71 to 0.86 against their best passage, while off-topic questions scored 0.41 to 0.49, so 0.6 sits in the gap. One question shows the difference: "Can we restart a tripped fan straight away?" scored 0.57 against the whole methane procedure but 0.75 against the paragraph about fans.

The Trade-off: The 0.6 threshold was chosen from 14 questions over seven documents, which is enough to show the gap but not to rely on in production; a larger labelled question set is the next step. Passages are cut at a fixed 420 characters, so an answer that spans two passages can be split. Uploading costs one embedding call per passage instead of one per document. The load-test figure that vector search found nothing for 36 of 76 questions was measured on the earlier whole-document version. The ILIKE fallback remains a safety net for exact-match queries (e.g., specific equipment IDs) where embeddings often struggle.

3. Handling Malformed Output & Hallucinations
Incident Triage (Graceful Degradation):
I implemented a three-layer deterministic fallback pipeline to ensure the workflow never fails silently:

Validation: Zod parsing and JSON extraction from the raw LLM response.

Correction Loop: If validation fails (e.g., markdown-wrapped output), the bad output is sent back to the model with a targeted repair prompt.

Regex Extraction: If the model still fails after the repair retry, times out, or Ollama is unavailable, the system bypasses the LLM entirely and builds a usable ticket from deterministic keyword rules on the raw text: category, priority, subject and requester (src/lib/triage-result.ts, covered by unit tests).

Knowledge Assistant (Hallucination Prevention):
Instead of relying on prompt-engineering to force the model to self-censor, I built hallucination prevention into the architecture. If the hybrid retrieval layer finds zero relevant chunks, the LLM generation step is bypassed completely. A hardcoded refusal is returned instantly. A 3B model hallucinating mine safety protocols is significantly worse than an honest negative.

4. Latency vs. Hardware Trade-offs
Performance (measured): I load-tested the production build with the included harness (npm run loadtest:ai, 5 requests per simulated user at each level) on a laptop with an Intel i5-1135G7 (4 cores), 7.7 GB RAM and no dedicated GPU, running qwen2.5:3b on CPU via Ollama 0.40.19. Times are end-to-end, as the user experiences them. All 150 timed requests received a real model answer, with no fallbacks or timeouts.

| Simultaneous users | Triage median (p95) | Triage per minute | Assistant median (p95) | Assistant first token, median |
|---|---|---|---|---|
| 1 | 18.1s (19.3s) | 3.5 | 7.1s (17.9s) | 3.4s |
| 2 | 33.4s (51.0s) | 3.3 | 6.7s (10.7s) | 2.1s |
| 4 | 65.7s (70.2s) | 3.6 | 10.8s (14.6s) | 8.2s |
| 8 | 130.1s (158.5s) | 3.5 | 24.2s (29.8s) | 21.4s |

The first triage request after a cold start, which includes loading the model, took 42.4s.

What the measurements show: Ollama on this CPU handles one request at a time. Triage throughput stays flat at about 3.5 incidents per minute however many people are using it, and each extra simultaneous user adds roughly 18 seconds to everyone's wait. At 8 users the slowest triage call (164s) was close to the 180s per-call timeout, beyond which tickets would fall back to deterministic values. The assistant figures are optimistic: the test documents were two short paragraphs and answers averaged 27 tokens, so real SOP-sized context and fuller answers will be slower.

The Trade-off: These numbers are unacceptable for consumer SaaS. They are workable for an internal operations tool used by a handful of people at once, where incidents are logged and reviewed asynchronously. On this hardware, the median triage wait passes a minute at 4 simultaneous users.

Optimization: To keep latency predictable, I capped the triage generation budget at 192 tokens (measured output averaged 132 tokens). This leaves room for a suggested reply but prevents runaway generation. My estimate, not yet measured, is that a single mid-range GPU with a batching server such as vLLM would cut both paths to a few seconds and serve many concurrent users. That is the next configuration I would load-test.

5. Ambiguous Spec Decisions
The assessment explicitly left certain domain parameters undefined. I made the following assumptions:

The Triage Schema: I expanded the schema to 24 mining-specific categories (e.g., ventilation_air_quality, geology_geotechnical, water_dewatering). Limiting this to 3 or 4 generic categories forces edge cases into "Other," which ruins dashboard analytics in a real operational environment.

Priority Mapping: Priority is mapped directly to operational consequence, not user sentiment. "Urgent" is strictly reserved for active safety risks, stopped equipment, or loss of critical systems (e.g., braking, ventilation).
