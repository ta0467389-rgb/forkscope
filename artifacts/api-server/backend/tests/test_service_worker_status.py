import unittest

from flasharb.service import FlashArbService


class FakeTask:
    def __init__(self, done):
        self._done = done

    def done(self):
        return self._done


class ServiceWorkerStatusTests(unittest.TestCase):
    def test_running_status_requires_a_live_worker_task(self):
        service = FlashArbService(None)
        service._worker = object()
        service._worker_task = FakeTask(done=False)
        self.assertTrue(service.worker_running)

        service._worker_task = FakeTask(done=True)
        self.assertFalse(service.worker_running)

    def test_persisted_worker_state_without_process_is_not_live(self):
        service = FlashArbService(None)
        service._worker = None
        service._worker_task = None
        self.assertFalse(service.worker_running)


if __name__ == "__main__":
    unittest.main()
