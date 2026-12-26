-- Migration 025: Lock down public.search_reels(TEXT) execution privileges
-- Matches schema.sql where search_reels(TEXT) is restricted to service_role.

REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.search_reels(TEXT) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.search_reels(TEXT) TO service_role;
  END IF;
END;
$$;
