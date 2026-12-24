-- Migration 023: Client-side Zero-Knowledge Encrypted Notes & Tags
-- Milestone 6 (Phase 3): Store opaque client-encrypted AES-GCM-256 note/tag envelopes on saved_reels.
-- The server only ever receives and persists ciphertext; decryption occurs exclusively in the browser.

ALTER TABLE public.saved_reels
  ADD COLUMN IF NOT EXISTS encrypted_note TEXT;

COMMENT ON COLUMN public.saved_reels.encrypted_note IS
  'Opaque JSON ciphertext envelope encrypted client-side via Web Crypto (PBKDF2 + AES-GCM-256).';
