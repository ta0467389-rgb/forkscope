import os
import time
import unittest
import uuid

from flasharb.postgres_store import store, sync_database


@unittest.skipUnless(os.environ.get("DATABASE_URL"), "Replit development PostgreSQL is unavailable")
class PostgresStoreTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        store.open_sync()
        cls.collection = sync_database.tg_users

    @classmethod
    def tearDownClass(cls):
        store.close_sync()

    def test_query_update_projection_sort_and_delete(self):
        prefix = f"__store-test-{uuid.uuid4().hex}"
        base_time = time.time()
        ids = [f"{prefix}-{index}" for index in range(3)]
        try:
            self.collection.insert_many([
                {
                    "_id": ids[index],
                    "alerts": index != 1,
                    "created_at": base_time + index,
                    "state": "ready" if index != 1 else "waiting",
                    "profile": {"tier": index},
                    "results": [],
                }
                for index in range(3)
            ])

            found = self.collection.find_one({
                "$or": [
                    {"_id": ids[0]},
                    {"state": {"$regex": "^ready$"}},
                ],
                "profile.tier": {"$gte": 1},
                "missing": {"$exists": False},
            })
            self.assertIsNotNone(found)
            self.assertEqual(found["profile"]["tier"], 2)

            page = list(
                self.collection.find({"_id": {"$in": ids}})
                .sort("created_at", -1)
                .skip(1)
                .limit(1)
            )
            self.assertEqual(page[0]["_id"], ids[1])

            updated = self.collection.update_one(
                {"_id": ids[0]},
                {"$inc": {"profile.tier": 4}, "$push": {"results": {"status": "landed"}}},
            )
            self.assertEqual(updated.matched_count, 1)
            projected = self.collection.find_one({"_id": ids[0]}, {"_id": 1})
            self.assertEqual(projected, {"_id": ids[0]})
            changed = self.collection.find_one({"_id": ids[0]})
            self.assertEqual(changed["profile"]["tier"], 4)
            self.assertEqual(changed["results"], [{"status": "landed"}])
            self.assertEqual(self.collection.count_documents({"alerts": {"$ne": False}, "_id": {"$in": ids}}), 2)

            deleted = self.collection.delete_one({"_id": ids[0]})
            self.assertEqual(deleted.matched_count, 1)
        finally:
            for document_id in ids:
                self.collection.delete_one({"_id": document_id})


if __name__ == "__main__":
    unittest.main()
