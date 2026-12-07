"""Preserve large integer amounts as exact decimal strings in stored documents."""
from __future__ import annotations

from numbers import Integral
from typing import Any


_INT64_MIN = -(2 ** 63)
_INT64_MAX = 2 ** 63 - 1


def storage_safe(value: Any) -> Any:
    """Convert out-of-range integers recursively without losing precision."""
    if isinstance(value, bool):
        return value
    if isinstance(value, Integral):
        integer = int(value)
        if not _INT64_MIN <= integer <= _INT64_MAX:
            return str(integer)
        return integer
    if isinstance(value, dict):
        return {key: storage_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [storage_safe(item) for item in value]
    return value
