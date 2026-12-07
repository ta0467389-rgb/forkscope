"""Graph arbitrage generators and online market-signal ranking for the scanner."""
from __future__ import annotations

import math
from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any

import numpy as np

from .app import amm
from .app.routes import Edge, Route


@dataclass
class GeneratedRoute:
    route: Route
    engine: str


class AlgorithmicRouteFinder:
    """Independent bounded cycle finders over amount-aware negative log rates."""

    def __init__(self, scanner: Any) -> None:
        self.scanner = scanner

    def _weighted_edges(self) -> list[tuple[str, str, float, Edge]]:
        weighted = []
        for group in self.scanner._edges.values():
            for edge in group:
                token = self.scanner.token_of(edge.token_in)
                if token is None:
                    continue
                amount = self.scanner.from_eth(token, 100.0) or int(10 ** token.decimals * 0.001)
                try:
                    out = amm.pool_amount_out(edge.pool, edge.token_in, amount)
                except Exception:
                    continue
                if amount <= 0 or out <= 0:
                    continue
                rate = out / amount
                if math.isfinite(rate) and rate > 0:
                    weighted.append((edge.token_in.lower(), edge.token_out.lower(), -math.log(rate), edge))
        return weighted

    @staticmethod
    def _route(edges: list[Edge], start: str) -> Route | None:
        if not 2 <= len(edges) <= 6:
            return None
        if edges[0].token_in.lower() != start.lower() or edges[-1].token_out.lower() != start.lower():
            return None
        if len({edge.pool.identity for edge in edges}) != len(edges):
            return None
        expected = start.lower()
        for edge in edges:
            if edge.token_in.lower() != expected:
                return None
            expected = edge.token_out.lower()
        return Route(start, tuple(edges)) if expected == start.lower() else None

    @classmethod
    def _route_cycle(cls, cycle: list[Edge], start: str) -> Route | None:
        for index, edge in enumerate(cycle):
            if edge.token_in.lower() == start.lower():
                route = cls._route(cycle[index:] + cycle[:index], start)
                if route:
                    return route
        return None

    def bellman_ford(self, start: str, weighted: list[tuple[str, str, float, Edge]]) -> list[GeneratedRoute]:
        nodes = sorted({start.lower()} | {node for source, target, _weight, _edge in weighted for node in (source, target)})
        distance = {node: math.inf for node in nodes}
        predecessor: dict[str, Edge] = {}
        distance[start.lower()] = 0.0
        changed = None
        for iteration in range(len(nodes)):
            changed = None
            for source, target, weight, edge in weighted:
                if distance.get(source, math.inf) == math.inf:
                    continue
                candidate = distance[source] + weight
                if candidate < distance.get(target, math.inf) - 1e-12:
                    distance[target] = candidate
                    predecessor[target] = edge
                    changed = target
            if changed is None:
                break
            if iteration == len(nodes) - 1:
                break
        if changed is None:
            return []
        node = changed
        for _ in range(len(nodes)):
            edge = predecessor.get(node)
            if edge is None:
                return []
            node = edge.token_in.lower()
        cycle = []
        seen = set()
        while node not in seen:
            seen.add(node)
            edge = predecessor.get(node)
            if edge is None:
                return []
            cycle.append(edge)
            node = edge.token_in.lower()
        cycle.reverse()
        route = self._route(cycle, start)
        return [GeneratedRoute(route, "bellman_ford_negative_cycle")] if route else []

    def spfa(self, start: str, weighted: list[tuple[str, str, float, Edge]]) -> list[GeneratedRoute]:
        """Queue-based Bellman-Ford; edge relaxations remain discovery hints only."""
        start = start.lower()
        outgoing: dict[str, list[tuple[str, float, Edge]]] = defaultdict(list)
        for source, target, weight, edge in weighted:
            outgoing[source].append((target, weight, edge))
        nodes = {start} | set(outgoing)
        distance = {node: math.inf for node in nodes}
        predecessor: dict[str, Edge] = {}
        relaxations = defaultdict(int)
        distance[start] = 0.0
        queue = deque([start])
        queued = {start}
        changed = None
        while queue:
            source = queue.popleft()
            queued.discard(source)
            for target, weight, edge in outgoing.get(source, ()):
                candidate = distance[source] + weight
                if candidate < distance.get(target, math.inf) - 1e-12:
                    distance[target] = candidate
                    predecessor[target] = edge
                    relaxations[target] += 1
                    if relaxations[target] >= len(nodes):
                        changed = target
                        queue.clear()
                        break
                    if target not in queued:
                        queue.append(target)
                        queued.add(target)
        if changed is None:
            return []
        node = changed
        for _ in range(len(nodes)):
            edge = predecessor.get(node)
            if edge is None:
                return []
            node = edge.token_in.lower()
        cycle, seen = [], set()
        while node not in seen:
            seen.add(node)
            edge = predecessor.get(node)
            if edge is None:
                return []
            cycle.append(edge)
            node = edge.token_in.lower()
        cycle.reverse()
        route = self._route_cycle(cycle, start)
        return [GeneratedRoute(route, "spfa_negative_cycle")] if route else []

    def bounded_cycle_dfs(self, start: str, weighted: list[tuple[str, str, float, Edge]], *, limit: int = 64) -> list[GeneratedRoute]:
        """Enumerate simple cycles up to six swaps, with a strict result cap."""
        start = start.lower()
        outgoing: dict[str, list[tuple[str, float, Edge]]] = defaultdict(list)
        for source, target, weight, edge in weighted:
            outgoing[source].append((target, weight, edge))
        found: list[GeneratedRoute] = []
        path: list[Edge] = []
        visited_tokens = {start}
        visited_pools: set[str] = set()

        def visit(node: str, cost: float) -> None:
            if len(found) >= limit:
                return
            for target, weight, edge in outgoing.get(node, ()):
                pool_id = edge.pool.identity
                if pool_id in visited_pools:
                    continue
                next_cost = cost + weight
                path.append(edge)
                if target == start and len(path) >= 2:
                    route = self._route(list(path), start)
                    if route and next_cost < -1e-12:
                        found.append(GeneratedRoute(route, "bounded_cycle_dfs"))
                elif len(path) < 6 and target not in visited_tokens:
                    visited_tokens.add(target)
                    visited_pools.add(pool_id)
                    visit(target, next_cost)
                    visited_tokens.remove(target)
                    visited_pools.remove(pool_id)
                path.pop()
                if len(found) >= limit:
                    return

        visit(start, 0.0)
        return found

    def floyd_warshall(self, starts: set[str], weighted: list[tuple[str, str, float, Edge]]) -> list[GeneratedRoute]:
        nodes = sorted({node for source, target, _weight, _edge in weighted for node in (source, target)})
        if len(nodes) < 2:
            return []
        index = {node: position for position, node in enumerate(nodes)}
        size = len(nodes)
        distance = np.full((size, size), np.inf)
        next_edge: dict[tuple[int, int], Edge] = {}
        for source, target, weight, edge in weighted:
            i, j = index[source], index[target]
            if weight < distance[i, j]:
                distance[i, j] = weight
                next_edge[i, j] = edge
        np.fill_diagonal(distance, np.minimum(np.diag(distance), 0.0))
        for k in range(size):
            for i in range(size):
                if not np.isfinite(distance[i, k]):
                    continue
                for j in range(size):
                    candidate = distance[i, k] + distance[k, j]
                    if candidate < distance[i, j] - 1e-12:
                        distance[i, j] = candidate
                        if (i, k) in next_edge:
                            next_edge[i, j] = next_edge[i, k]
        found = []
        seen = set()
        for start in starts:
            i = index.get(start.lower())
            if i is None or distance[i, i] >= -1e-9:
                continue
            edges = []
            current = i
            visited = set()
            for _ in range(7):
                edge = next_edge.get((current, i))
                if edge is None:
                    break
                edges.append(edge)
                current = index[edge.token_out.lower()]
                if current == i:
                    break
                if current in visited:
                    break
                visited.add(current)
            route = self._route(edges, start)
            if route:
                key = "|".join(f"{edge.pool.identity}:{edge.token_in.lower()}" for edge in route.edges)
                if key not in seen:
                    seen.add(key)
                    found.append(GeneratedRoute(route, "floyd_warshall_negative_cycle"))
        return found

    def find(self, starts: list[str]) -> list[GeneratedRoute]:
        weighted = self._weighted_edges()
        found = []
        seen = set()
        addresses = []
        for start in starts:
            token = self.scanner.token_of(start)
            if token is not None:
                addresses.append(token.address)
        candidates = []
        for address in addresses:
            candidates.extend(self.bellman_ford(address, weighted))
            candidates.extend(self.spfa(address, weighted))
            candidates.extend(self.bounded_cycle_dfs(address, weighted, limit=16))
        candidates.extend(self.floyd_warshall(set(addresses), weighted))
        for generated in candidates:
            key = "|".join(f"{edge.pool.identity}:{edge.token_in.lower()}" for edge in generated.route.edges)
            if key in seen:
                continue
            seen.add(key)
            found.append(generated)
            if len({edge.pool.dex for edge in generated.route.edges}) > 1:
                found.append(GeneratedRoute(generated.route, "cross_exchange_price_dislocation"))
        return found


class OnlineNeuralSignal:
    """Small two-hidden-layer network trained online on observed pool returns."""

    def __init__(self) -> None:
        rng = np.random.default_rng(7)
        self.weights = [
            rng.normal(0, 0.15, (5, 8)), rng.normal(0, 0.15, (8, 4)),
            rng.normal(0, 0.15, (4, 1)),
        ]
        self.biases = [np.zeros(8), np.zeros(4), np.zeros(1)]
        self.samples = 0

    @staticmethod
    def features(values: list[float], index: int) -> tuple[list[float], float]:
        returns = np.diff(values[index - 5:index + 1]).tolist()
        window = np.asarray(values[max(0, index - 12):index + 1])
        features = [*returns[-3:], float(values[index] - window.mean()), float(window.std())]
        return features, float(values[index + 1] - values[index])

    def train(self, histories: list[list[float]]) -> None:
        rows = [self.features(values, index) for values in histories if len(values) >= 24 for index in range(5, len(values) - 1)]
        if len(rows) < 24:
            return
        rows = rows[-512:]
        x = np.asarray([row[0] for row in rows])
        y = np.asarray([[row[1]] for row in rows])
        for _ in range(8):
            hidden1 = np.tanh(x @ self.weights[0] + self.biases[0])
            hidden2 = np.tanh(hidden1 @ self.weights[1] + self.biases[1])
            output = hidden2 @ self.weights[2] + self.biases[2]
            delta = (output - y) / len(x)
            gradients_w = [None, None, hidden2.T @ delta]
            gradients_b = [None, None, delta.sum(axis=0)]
            delta2 = (delta @ self.weights[2].T) * (1 - hidden2 ** 2)
            gradients_w[1] = hidden1.T @ delta2
            gradients_b[1] = delta2.sum(axis=0)
            delta1 = (delta2 @ self.weights[1].T) * (1 - hidden1 ** 2)
            gradients_w[0] = x.T @ delta1
            gradients_b[0] = delta1.sum(axis=0)
            for index in range(3):
                self.weights[index] -= 0.01 * gradients_w[index]
                self.biases[index] -= 0.01 * gradients_b[index]
        self.samples += len(rows)

    def predict(self, values: list[float]) -> float:
        if self.samples < 24 or len(values) < 6:
            return 0.0
        features = np.asarray([self.features(values, len(values) - 2)[0]])
        hidden1 = np.tanh(features @ self.weights[0] + self.biases[0])
        hidden2 = np.tanh(hidden1 @ self.weights[1] + self.biases[1])
        return float((hidden2 @ self.weights[2] + self.biases[2])[0, 0])


class SignalEngine:
    """Online signals adjust ranking only; they never create proof of profit."""

    def __init__(self) -> None:
        self.history: dict[str, list[float]] = defaultdict(list)
        self.pool_pairs: dict[str, tuple[str, str]] = {}
        self.neural = OnlineNeuralSignal()
        self.last_scores: dict[str, dict[str, float]] = {}

    def observe(self, book: Any) -> None:
        for pool in book.pools.values():
            if not pool.is_ready():
                continue
            token0 = self._token(book, pool.token0)
            token1 = self._token(book, pool.token1)
            if not token0 or not token1:
                continue
            price = pool.price_1_per_0() * 10 ** (token0.decimals - token1.decimals)
            if price > 0 and math.isfinite(price):
                self.pool_pairs[pool.key] = tuple(sorted((pool.token0.lower(), pool.token1.lower())))
                values = self.history[pool.key]
                values.append(math.log(price))
                del values[:-96]
        self.neural.train(list(self.history.values()))
        self.last_scores = self._score()

    @staticmethod
    def _token(book: Any, address: str) -> Any:
        return book.registry.get(address)

    @staticmethod
    def _zscore(values: list[float]) -> float:
        if len(values) < 8:
            return 0.0
        window = np.asarray(values[-24:-1])
        deviation = float(window.std())
        return float((values[-1] - window.mean()) / deviation) if deviation > 1e-10 else 0.0

    def _score(self) -> dict[str, dict[str, float]]:
        scores = {}
        for key, values in self.history.items():
            if len(values) < 8:
                continue
            zscore = self._zscore(values)
            returns = np.diff(values[-17:])
            haart_detail = float(returns[-1] - returns[-2]) if len(returns) > 1 else 0.0
            wavelet = abs(haart_detail) / max(float(np.std(returns)), 1e-10)
            neural = self.neural.predict(values)
            scores[key] = {
                "statistical_arbitrage": abs(zscore),
                "mean_reversion": abs(zscore),
                "wavelet_detection": wavelet,
                "deep_learning_statistical": abs(neural) / max(float(np.std(returns)), 1e-10),
                "volatility": float(np.std(returns)),
            }
        by_pair: dict[tuple[str, str], list[str]] = defaultdict(list)
        for key, pair in self.pool_pairs.items():
            by_pair[pair].append(key)
        for keys in by_pair.values():
            for position, key in enumerate(keys):
                for other_key in keys[position + 1:]:
                    values, other = self.history[key], self.history[other_key]
                    if len(values) < 12 or len(other) < 12:
                        continue
                    left, right = np.asarray(values[-24:]), np.asarray(other[-24:])
                    size = min(len(left), len(right))
                    left, right = left[-size:], right[-size:]
                    if np.std(right) <= 1e-10:
                        continue
                    beta = float(np.cov(left, right)[0, 1] / np.var(right))
                    residual = left - beta * right
                    if np.std(residual[:-1]) > 1e-10:
                        cointegration = abs(float(residual[-1] - residual[:-1].mean()) / float(np.std(residual[:-1])))
                        lead_lag = abs(float(np.corrcoef(np.diff(left)[:-1], np.diff(right)[1:])[0, 1])) if size > 6 else 0.0
                        if math.isfinite(lead_lag):
                            scores[key]["cointegration_pairs"] = cointegration
                            scores[key]["lead_lag"] = lead_lag
                            scores[other_key]["cointegration_pairs"] = cointegration
                            scores[other_key]["lead_lag"] = lead_lag
        return scores

    def plan_score(self, plan: Any, net_eth: float, head_lag: int) -> tuple[float, list[str]]:
        signal_strength = 0.0
        volatility = 0.0
        engines = []
        for edge in plan.route.edges:
            values = self.last_scores.get(edge.pool.key) or {}
            for name, value in values.items():
                if name == "volatility":
                    volatility = max(volatility, value)
                elif value >= 2.0:
                    signal_strength = max(signal_strength, min(value, 8.0))
                    if name not in engines:
                        engines.append(name)
            if len({item.pool.dex for item in plan.route.edges}) > 1 and "cross_exchange_arbitrage" not in engines:
                engines.append("cross_exchange_arbitrage")
        latency_penalty = max(0, head_lag) * max(0.0, net_eth) * 0.03
        robust_score = net_eth * (1 + min(signal_strength, 8.0) * 0.02) - abs(net_eth) * volatility * 2 - latency_penalty
        engines.extend(["latency_aware", "amm_liquidity_imbalance_proxy", "robust_optimization"])
        return robust_score, engines

    @staticmethod
    def coverage() -> list[dict[str, str]]:
        return [
            {"engine": "funding_rate_arbitrage", "status": "external_derivatives_feed_required"},
            {"engine": "spot_futures_basis", "status": "external_derivatives_feed_required"},
            {"engine": "cross_market_arbitrage", "status": "enabled_for_supported_onchain_markets"},
            {"engine": "order_book_imbalance", "status": "amm_liquidity_proxy_only"},
        ]
