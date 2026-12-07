"""Small deterministic helpers for keeping route depths represented."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Iterable
from typing import TypeVar

T = TypeVar("T")


def weighted_leg_budgets(leg_counts: Iterable[int], total_nodes: int) -> dict[int, int]:
    """Give longer loops more search work while bounding the sum per start token."""
    depths = sorted({int(depth) for depth in leg_counts if 2 <= int(depth) <= 6})
    if not depths:
        return {}
    budget = max(1, int(total_nodes))
    weight_total = sum(depths)
    result = {
        depth: max(1, budget * depth // weight_total)
        for depth in depths
    }
    # Distribute integer-division remainder without favoring the shortest loop.
    remainder = max(0, budget - sum(result.values()))
    for depth in reversed(depths):
        if not remainder:
            break
        result[depth] += 1
        remainder -= 1
    return result


def depth_balanced(
    items: Iterable[T],
    depth_of: Callable[[T], int],
    limit: int,
    *,
    sort_key: Callable[[T], object] | None = None,
    start_offset: int = 0,
) -> list[T]:
    """Round-robin ranked items across route depths, rotating the first depth."""
    if limit <= 0:
        return []
    groups: dict[int, list[T]] = defaultdict(list)
    for item in items:
        groups[int(depth_of(item))].append(item)
    depths = sorted(groups)
    if not depths:
        return []
    if sort_key is not None:
        for group in groups.values():
            group.sort(key=sort_key)
    offset = start_offset % len(depths)
    depths = depths[offset:] + depths[:offset]
    selected: list[T] = []
    cursor = {depth: 0 for depth in depths}
    while len(selected) < limit:
        found = False
        for depth in depths:
            index = cursor[depth]
            if index >= len(groups[depth]):
                continue
            selected.append(groups[depth][index])
            cursor[depth] = index + 1
            found = True
            if len(selected) >= limit:
                break
        if not found:
            break
    return selected
