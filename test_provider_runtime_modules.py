import unittest

import provider_runtime
import providers
from provider_runtime.browser import evaluate_with_frame_retry


class ProviderRuntimeModuleTests(unittest.TestCase):
    def test_compatibility_facade_reexports_runtime_types(self):
        self.assertIs(providers.ProviderConfig, provider_runtime.ProviderConfig)
        self.assertIs(providers.ProviderError, provider_runtime.ProviderError)
        self.assertIs(providers.is_transient_frame_error, provider_runtime.is_transient_frame_error)

    def test_frame_evaluation_retries_transient_detach_once(self):
        class Page:
            def __init__(self):
                self.calls = 0
                self.reloads = 0

            def evaluate(self, script, argument):
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("frame was detached")
                return {"script": script, "argument": argument}

            def reload(self, **kwargs):
                self.reloads += 1

        page = Page()
        self.assertEqual(evaluate_with_frame_retry(page, "return 1", 2)["argument"], 2)
        self.assertEqual(page.calls, 2)
        self.assertEqual(page.reloads, 1)


if __name__ == "__main__":
    unittest.main()

