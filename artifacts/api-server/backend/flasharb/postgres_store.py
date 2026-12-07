"""PostgreSQL-backed document storage for the imported Forkscope API.

The application keeps its existing document-shaped service contract while
storing each named collection in one indexed JSONB table. Schema changes are
owned by the workspace Drizzle schema; this module never performs DDL.
"""
from __future__ import annotations

import asyncio
import copy
import json
import os
import re
import threading
import uuid
from dataclasses import dataclass
from typing import Any, Iterable

from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

TABLE = "forkscope_documents"
COLLECTIONS = frozenset({
    "candidates", "events", "fork_activity", "jobs", "kv",
    "custom_tokens", "trades", "tg_users", "tg_owners",
})
NUMERIC_SORT_FIELDS = frozenset({
    "created_at", "updated_at", "checked_at", "last_validated_at",
    "last_scan_at", "block", "legs", "amount_in_eth", "profit_eth",
    "net_profit_eth",
})
PATH_PART = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*$")


@dataclass
class WriteResult:
    matched_count: int = 0
    modified_count: int = 0
    upserted_id: Any = None


def _validate_collection(collection: str) -> str:
    if collection not in COLLECTIONS:
        raise ValueError(f"Unknown Forkscope collection: {collection}")
    return collection


def _path_parts(path: str) -> list[str]:
    parts = path.split(".")
    if not parts or any(not PATH_PART.fullmatch(part) for part in parts):
        raise ValueError(f"Invalid document field path: {path}")
    return parts


def _json_expression(path: str) -> tuple[str, list[Any]]:
    if path == "_id":
        return "document_id", []
    return "document #> %s::text[]", [_path_parts(path)]


def _condition_sql(path: str, condition: Any) -> tuple[str, list[Any]]:
    expression, prefix_params = _json_expression(path)
    if isinstance(condition, dict) and condition and all(str(key).startswith("$") for key in condition):
        clauses: list[str] = []
        params: list[Any] = []
        for operator, value in condition.items():
            if operator == "$exists":
                clauses.append(f"{expression} IS {'NOT ' if bool(value) else ''}NULL")
                params.extend(prefix_params)
            elif operator == "$ne":
                if path == "_id":
                    clauses.append(f"{expression} <> %s")
                    params.extend([*prefix_params, str(value)])
                else:
                    clauses.append(f"({expression} IS NULL OR {expression} <> %s::jsonb)")
                    params.extend([*prefix_params, *prefix_params, Jsonb(value)])
            elif operator == "$in":
                values = list(value or [])
                if not values:
                    clauses.append("FALSE")
                elif path == "_id":
                    clauses.append(f"{expression} = ANY(%s)")
                    params.extend([*prefix_params, [str(item) for item in values]])
                else:
                    clauses.append("(" + " OR ".join(f"{expression} = %s::jsonb" for _ in values) + ")")
                    for item in values:
                        params.extend(prefix_params)
                        params.append(Jsonb(item))
            elif operator in {"$gte", "$gt", "$lte", "$lt"}:
                sql_operator = {"$gte": ">=", "$gt": ">", "$lte": "<=", "$lt": "<"}[operator]
                if path == "_id":
                    clauses.append(f"{expression} {sql_operator} %s")
                    params.extend([*prefix_params, str(value)])
                else:
                    clauses.append(f"NULLIF({expression} #>> '{{}}', '')::numeric {sql_operator} %s::numeric")
                    params.extend([*prefix_params, value])
            elif operator == "$regex":
                if path == "_id":
                    clauses.append(f"{expression} ~ %s")
                    params.extend([*prefix_params, str(value)])
                else:
                    clauses.append(f"({expression} #>> '{{}}') ~ %s")
                    params.extend([*prefix_params, str(value)])
            else:
                raise ValueError(f"Unsupported query operator: {operator}")
        return "(" + " AND ".join(clauses) + ")", params

    if path == "_id":
        return f"{expression} = %s", [*prefix_params, str(condition)]
    if condition is None:
        return f"({expression} IS NULL OR {expression} = 'null'::jsonb)", [*prefix_params, *prefix_params]
    return f"{expression} = %s::jsonb", [*prefix_params, Jsonb(condition)]


def _query_sql(query: dict[str, Any] | None) -> tuple[str, list[Any]]:
    if not query:
        return "TRUE", []
    clauses: list[str] = []
    params: list[Any] = []
    for field, condition in query.items():
        if field == "$or":
            alternatives = [_query_sql(item) for item in condition]
            clauses.append("(" + " OR ".join(f"({sql_text})" for sql_text, _ in alternatives) + ")")
            for _, values in alternatives:
                params.extend(values)
        elif field == "$and":
            requirements = [_query_sql(item) for item in condition]
            clauses.append("(" + " AND ".join(f"({sql_text})" for sql_text, _ in requirements) + ")")
            for _, values in requirements:
                params.extend(values)
        else:
            sql_text, values = _condition_sql(field, condition)
            clauses.append(sql_text)
            params.extend(values)
    return " AND ".join(clauses), params


def _sort_sql(sort: Any) -> tuple[str, list[Any]]:
    if not sort:
        return "", []
    entries: list[tuple[str, int]]
    if isinstance(sort, str):
        entries = [(sort, 1)]
    elif isinstance(sort, tuple) and len(sort) == 2 and isinstance(sort[0], str):
        entries = [(sort[0], int(sort[1]))]
    else:
        entries = [(str(field), int(direction)) for field, direction in sort]
    clauses: list[str] = []
    params: list[Any] = []
    for field, direction in entries:
        expression, field_params = _json_expression(field)
        if field == "_id":
            sort_expression = expression
        elif field.split(".")[-1] in NUMERIC_SORT_FIELDS:
            sort_expression = f"NULLIF({expression} #>> '{{}}', '')::numeric"
        else:
            sort_expression = f"{expression} #>> '{{}}'"
        clauses.append(f"{sort_expression} {'ASC' if direction >= 0 else 'DESC'} NULLS LAST")
        params.extend(field_params)
    return " ORDER BY " + ", ".join(clauses), params


def _get_path(document: dict[str, Any], path: str) -> tuple[bool, Any]:
    value: Any = document
    for part in _path_parts(path):
        if isinstance(value, list):
            values = []
            for item in value:
                found, nested = _get_path(item, part)
                if found:
                    values.append(nested)
            return (bool(values), values)
        if not isinstance(value, dict) or part not in value:
            return False, None
        value = value[part]
    return True, value


def _set_path(document: dict[str, Any], path: str, value: Any) -> None:
    parts = _path_parts(path)
    current = document
    for part in parts[:-1]:
        nested = current.get(part)
        if not isinstance(nested, dict):
            nested = {}
            current[part] = nested
        current = nested
    current[parts[-1]] = copy.deepcopy(value)


def _unset_path(document: dict[str, Any], path: str) -> None:
    parts = _path_parts(path)
    current: Any = document
    for part in parts[:-1]:
        if not isinstance(current, dict):
            return
        current = current.get(part)
    if isinstance(current, dict):
        current.pop(parts[-1], None)


def _apply_projection(document: dict[str, Any], projection: dict[str, Any] | None) -> dict[str, Any]:
    if not projection:
        return document
    included = [field for field, enabled in projection.items() if enabled]
    if included:
        result: dict[str, Any] = {}
        for field in included:
            found, value = _get_path(document, field)
            if found:
                _set_path(result, field, value)
        if "_id" not in projection or projection.get("_id"):
            if "_id" in document:
                result["_id"] = document["_id"]
        return result
    result = copy.deepcopy(document)
    for field, enabled in projection.items():
        if not enabled:
            _unset_path(result, field)
    return result


def _apply_update(document: dict[str, Any], update: dict[str, Any]) -> dict[str, Any]:
    if not any(str(key).startswith("$") for key in update):
        return copy.deepcopy(update)
    result = copy.deepcopy(document)
    for operator, values in update.items():
        if operator == "$set":
            for path, value in values.items():
                _set_path(result, path, value)
        elif operator == "$inc":
            for path, amount in values.items():
                found, current = _get_path(result, path)
                _set_path(result, path, (current if found else 0) + amount)
        elif operator == "$push":
            for path, value in values.items():
                found, current = _get_path(result, path)
                if not found:
                    current = []
                if not isinstance(current, list):
                    raise ValueError(f"Cannot push into non-array field: {path}")
                _set_path(result, path, [*current, copy.deepcopy(value)])
        elif operator == "$addToSet":
            for path, value in values.items():
                found, current = _get_path(result, path)
                if not found:
                    current = []
                if not isinstance(current, list):
                    raise ValueError(f"Cannot add to non-array field: {path}")
                if value not in current:
                    _set_path(result, path, [*current, copy.deepcopy(value)])
        elif operator == "$unset":
            for path in values:
                _unset_path(result, path)
        else:
            raise ValueError(f"Unsupported update operator: {operator}")
    return result


def _upsert_document(query: dict[str, Any], update: dict[str, Any]) -> dict[str, Any]:
    document: dict[str, Any] = {}
    for field, value in query.items():
        if not field.startswith("$") and not (isinstance(value, dict) and any(str(key).startswith("$") for key in value)):
            _set_path(document, field, value)
    result = _apply_update(document, update)
    if "_id" not in result:
        result["_id"] = uuid.uuid4().hex
    return result


class PostgresStore:
    def __init__(self) -> None:
        self.pool = ConnectionPool(
            conninfo=os.environ.get("DATABASE_URL") or "",
            min_size=1,
            max_size=20,
            timeout=30,
            open=False,
        )
        self._opened = False
        self._open_lock = threading.Lock()

    def open_sync(self) -> None:
        with self._open_lock:
            if self._opened:
                return
            if not os.environ.get("DATABASE_URL"):
                raise RuntimeError("DATABASE_URL is not available to the API service")
            self.pool.open(wait=True)
            self._opened = True

    async def open(self) -> None:
        await asyncio.to_thread(self.open_sync)

    def close_sync(self) -> None:
        with self._open_lock:
            if self._opened:
                self.pool.close()
                self._opened = False

    async def close(self) -> None:
        await asyncio.to_thread(self.close_sync)

    @staticmethod
    def _check_collection(collection: str) -> str:
        return _validate_collection(collection)

    def fetch(
        self,
        collection: str,
        query: dict[str, Any] | None = None,
        projection: dict[str, Any] | None = None,
        sort: Any = None,
        skip: int = 0,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        collection = self._check_collection(collection)
        where_sql, where_params = _query_sql(query)
        order_sql, order_params = _sort_sql(sort)
        sql_text = f"SELECT document FROM {TABLE} WHERE collection = %s AND ({where_sql}){order_sql}"
        params: list[Any] = [collection, *where_params, *order_params]
        if skip > 0:
            sql_text += " OFFSET %s"
            params.append(int(skip))
        if limit is not None:
            sql_text += " LIMIT %s"
            params.append(max(0, int(limit)))
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.execute(sql_text, params)
                rows = cursor.fetchall()
        return [_apply_projection(dict(row[0]), projection) for row in rows]

    def count(self, collection: str, query: dict[str, Any] | None = None) -> int:
        collection = self._check_collection(collection)
        where_sql, where_params = _query_sql(query)
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT count(*) FROM {TABLE} WHERE collection = %s AND ({where_sql})",
                    [collection, *where_params],
                )
                return int(cursor.fetchone()[0])

    def insert_one(self, collection: str, document: dict[str, Any]) -> str:
        collection = self._check_collection(collection)
        saved = copy.deepcopy(document)
        if "_id" not in saved:
            saved["_id"] = uuid.uuid4().hex
        document_id = str(saved["_id"])
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"INSERT INTO {TABLE} (collection, document_id, document) VALUES (%s, %s, %s)",
                    (collection, document_id, Jsonb(saved)),
                )
        return document_id

    def insert_many(self, collection: str, documents: Iterable[dict[str, Any]]) -> list[str]:
        collection = self._check_collection(collection)
        rows = []
        ids = []
        for item in documents:
            document = copy.deepcopy(item)
            if "_id" not in document:
                document["_id"] = uuid.uuid4().hex
            document_id = str(document["_id"])
            ids.append(document_id)
            rows.append((collection, document_id, Jsonb(document)))
        if not rows:
            return ids
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.executemany(
                    f"INSERT INTO {TABLE} (collection, document_id, document) VALUES (%s, %s, %s)",
                    rows,
                )
        return ids

    def update_one(
        self,
        collection: str,
        query: dict[str, Any],
        update: dict[str, Any],
        upsert: bool = False,
    ) -> WriteResult:
        collection = self._check_collection(collection)
        where_sql, where_params = _query_sql(query)
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT document_id, document FROM {TABLE} WHERE collection = %s AND ({where_sql}) LIMIT 1 FOR UPDATE",
                    [collection, *where_params],
                )
                row = cursor.fetchone()
                if row:
                    document_id, current = row
                    updated = _apply_update(dict(current), update)
                    cursor.execute(
                        f"UPDATE {TABLE} SET document = %s, updated_at = now() WHERE collection = %s AND document_id = %s",
                        (Jsonb(updated), collection, document_id),
                    )
                    return WriteResult(matched_count=1, modified_count=1)
                if not upsert:
                    return WriteResult()
                document = _upsert_document(query, update)
                document_id = str(document["_id"])
                cursor.execute(
                    f"""INSERT INTO {TABLE} (collection, document_id, document)
                    VALUES (%s, %s, %s)
                    ON CONFLICT (collection, document_id)
                    DO UPDATE SET document = EXCLUDED.document, updated_at = now()""",
                    (collection, document_id, Jsonb(document)),
                )
                return WriteResult(upserted_id=document["_id"])

    def delete_one(self, collection: str, query: dict[str, Any]) -> WriteResult:
        collection = self._check_collection(collection)
        where_sql, where_params = _query_sql(query)
        with self.pool.connection() as connection:
            with connection.cursor() as cursor:
                cursor.execute(
                    f"SELECT document_id FROM {TABLE} WHERE collection = %s AND ({where_sql}) LIMIT 1 FOR UPDATE",
                    [collection, *where_params],
                )
                row = cursor.fetchone()
                if not row:
                    return WriteResult()
                cursor.execute(
                    f"DELETE FROM {TABLE} WHERE collection = %s AND document_id = %s",
                    (collection, row[0]),
                )
                return WriteResult(matched_count=1, modified_count=1)

    def distinct(self, collection: str, path: str, query: dict[str, Any] | None = None) -> list[Any]:
        values: dict[str, Any] = {}
        for document in self.fetch(collection, query):
            found, value = _get_path(document, path)
            if not found:
                continue
            candidates = value if isinstance(value, list) else [value]
            for candidate in candidates:
                key = json.dumps(candidate, sort_keys=True, default=str)
                values[key] = candidate
        return list(values.values())


class Cursor:
    def __init__(self, store: PostgresStore, collection: str, query: dict[str, Any], projection: dict[str, Any] | None, asynchronous: bool):
        self.store = store
        self.collection = collection
        self.query = query
        self.projection = projection
        self.asynchronous = asynchronous
        self.sort_spec: Any = None
        self.skip_count = 0
        self.limit_count: int | None = None

    def sort(self, key_or_list: Any, direction: int | None = None) -> "Cursor":
        self.sort_spec = (key_or_list, direction) if isinstance(key_or_list, str) and direction is not None else key_or_list
        return self

    def skip(self, count: int) -> "Cursor":
        self.skip_count = max(0, int(count))
        return self

    def limit(self, count: int) -> "Cursor":
        self.limit_count = max(0, int(count))
        return self

    def _fetch(self, length: int | None = None) -> list[dict[str, Any]]:
        limit = self.limit_count
        if length is not None:
            limit = min(limit, max(0, int(length))) if limit is not None else max(0, int(length))
        return self.store.fetch(
            self.collection,
            self.query,
            self.projection,
            self.sort_spec,
            self.skip_count,
            limit,
        )

    async def to_list(self, length: int | None = None) -> list[dict[str, Any]]:
        if not self.asynchronous:
            raise TypeError("Sync cursors do not support asynchronous to_list")
        return await asyncio.to_thread(self._fetch, length)

    def __iter__(self):
        if self.asynchronous:
            raise TypeError("Async cursors must be consumed with async for")
        return iter(self._fetch())

    def __aiter__(self):
        if not self.asynchronous:
            raise TypeError("Sync cursors cannot be consumed with async for")
        return self._iterate()

    async def _iterate(self):
        for document in await self.to_list():
            yield document


class AsyncCollection:
    def __init__(self, store: PostgresStore, name: str):
        self.store = store
        self.name = _validate_collection(name)

    def find(self, query: dict[str, Any] | None = None, projection: dict[str, Any] | None = None) -> Cursor:
        return Cursor(self.store, self.name, query or {}, projection, asynchronous=True)

    async def find_one(self, query: dict[str, Any], projection: dict[str, Any] | None = None) -> dict[str, Any] | None:
        rows = await asyncio.to_thread(self.store.fetch, self.name, query, projection, None, 0, 1)
        return rows[0] if rows else None

    async def count_documents(self, query: dict[str, Any] | None = None) -> int:
        return await asyncio.to_thread(self.store.count, self.name, query)

    async def distinct(self, path: str, query: dict[str, Any] | None = None) -> list[Any]:
        return await asyncio.to_thread(self.store.distinct, self.name, path, query)

    async def insert_one(self, document: dict[str, Any]) -> WriteResult:
        document_id = await asyncio.to_thread(self.store.insert_one, self.name, document)
        return WriteResult(upserted_id=document_id)

    async def insert_many(self, documents: Iterable[dict[str, Any]]) -> WriteResult:
        ids = await asyncio.to_thread(self.store.insert_many, self.name, documents)
        return WriteResult(matched_count=len(ids), modified_count=len(ids))

    async def update_one(self, query: dict[str, Any], update: dict[str, Any], upsert: bool = False) -> WriteResult:
        return await asyncio.to_thread(self.store.update_one, self.name, query, update, upsert)

    async def delete_one(self, query: dict[str, Any]) -> WriteResult:
        return await asyncio.to_thread(self.store.delete_one, self.name, query)

    async def create_index(self, *_args: Any, **_kwargs: Any) -> None:
        # All indexes are defined in the Drizzle schema and applied by the
        # workspace database workflow, never by application startup.
        return None


class SyncCollection:
    def __init__(self, store: PostgresStore, name: str):
        self.store = store
        self.name = _validate_collection(name)

    def find(self, query: dict[str, Any] | None = None, projection: dict[str, Any] | None = None) -> Cursor:
        return Cursor(self.store, self.name, query or {}, projection, asynchronous=False)

    def find_one(self, query: dict[str, Any], projection: dict[str, Any] | None = None) -> dict[str, Any] | None:
        rows = self.store.fetch(self.name, query, projection, None, 0, 1)
        return rows[0] if rows else None

    def count_documents(self, query: dict[str, Any] | None = None) -> int:
        return self.store.count(self.name, query)

    def distinct(self, path: str, query: dict[str, Any] | None = None) -> list[Any]:
        return self.store.distinct(self.name, path, query)

    def insert_one(self, document: dict[str, Any]) -> WriteResult:
        return WriteResult(upserted_id=self.store.insert_one(self.name, document))

    def insert_many(self, documents: Iterable[dict[str, Any]]) -> WriteResult:
        ids = self.store.insert_many(self.name, documents)
        return WriteResult(matched_count=len(ids), modified_count=len(ids))

    def update_one(self, query: dict[str, Any], update: dict[str, Any], upsert: bool = False) -> WriteResult:
        return self.store.update_one(self.name, query, update, upsert)

    def delete_one(self, query: dict[str, Any]) -> WriteResult:
        return self.store.delete_one(self.name, query)


class AsyncDatabase:
    def __init__(self, store: PostgresStore):
        self.store = store

    def __getattr__(self, name: str) -> AsyncCollection:
        if name.startswith("_"):
            raise AttributeError(name)
        return AsyncCollection(self.store, name)


class SyncDatabase:
    def __init__(self, store: PostgresStore):
        self.store = store

    def __getattr__(self, name: str) -> SyncCollection:
        if name.startswith("_"):
            raise AttributeError(name)
        return SyncCollection(self.store, name)


store = PostgresStore()
async_database = AsyncDatabase(store)
sync_database = SyncDatabase(store)


async def open_database() -> None:
    await store.open()


async def close_database() -> None:
    await store.close()
