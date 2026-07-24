"""PostgREST request headers for Supabase — two explicit, distinctly-named
kinds. There is no implicit/contextvar-based fallback between them: a caller
that forgets to pass a token gets a loud TypeError from rls_headers(), never
a silent downgrade to service_headers().

rls_headers(token)   — normal data access. Uses the CALLER's own JWT, so
                        Postgres RLS policies apply for real. This should be
                        the default for anything reachable from a user request.

service_headers()    — privileged/no-caller-JWT access only: background
                        pollers, scheduled publishers, and the narrow set of
                        OAuth-callback / webhook writes that happen before any
                        app-issued Authorization header exists. Every call
                        site using this function should be able to say, in a
                        comment, why it isn't using rls_headers() instead.
"""

from app.config import SUPABASE_ANON_KEY, SUPABASE_SERVICE_KEY


def rls_headers(token: str, prefer: str = "return=representation") -> dict:
    if not token:
        raise TypeError("rls_headers() requires the caller's JWT — got empty/None")
    return {
        "apikey": SUPABASE_ANON_KEY,
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Prefer": prefer,
    }


def service_headers(prefer: str = "return=representation") -> dict:
    return {
        "apikey": SUPABASE_SERVICE_KEY,
        "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
        "Content-Type": "application/json",
        "Prefer": prefer,
    }
