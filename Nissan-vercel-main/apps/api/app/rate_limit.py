"""Shared slowapi Limiter instance.

Lives in its own module (not main.py) so routers can apply
@limiter.limit(...) to individual expensive endpoints without a circular
import — main.py imports every router at module load time, so a Limiter
defined in main.py couldn't be imported back by those routers.
"""
from slowapi import Limiter

from app.auth import rate_limit_key

limiter = Limiter(key_func=rate_limit_key, default_limits=["100/minute"])
