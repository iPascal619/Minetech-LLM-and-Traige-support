-- Replace the IVFFlat index from 20260609_add_pgvector.sql with HNSW.
-- IVFFlat clusters are trained from the rows present when the index is built, so building it on an
-- empty documents table (as a fresh setup does) gives poor recall. HNSW has no training step and
-- matches the index the development database already uses.

DROP INDEX IF EXISTS documents_embedding_ivfflat_idx;

CREATE INDEX IF NOT EXISTS documents_embedding_idx
  ON documents
  USING hnsw (embedding vector_cosine_ops);
