import json
import unittest
from pathlib import Path

from channels import parse_sub2api_channels
from provider_auth import normalize_provider_auth_session, public_provider_auth_state
from provider_definitions import provider_definition_documents
from providers import parse_opencode_legacy


FIXTURE = json.loads(
    (Path(__file__).parent / "tests/fixtures/runtime-contract.json").read_text(
        encoding="utf-8"
    )
)


class RuntimeContractTests(unittest.TestCase):
    def test_provider_definitions_match_cross_runtime_contract(self):
        self.assertEqual(provider_definition_documents(), FIXTURE["providerDefinitions"])

    def test_auth_sessions_match_cross_runtime_contract(self):
        for example in FIXTURE["authSessions"]:
            with self.subTest(example=example["name"]):
                session = normalize_provider_auth_session(example["input"])
                self.assertEqual(session, example["expected"])
                self.assertEqual(
                    public_provider_auth_state(session, example["publicAt"]),
                    example["publicExpected"],
                )

    def test_opencode_parsers_match_cross_runtime_contract(self):
        for example in FIXTURE["opencode"]:
            with self.subTest(example=example["name"]):
                self.assertEqual(
                    parse_opencode_legacy(example["tokens"], example["url"]),
                    example["expected"],
                )

    def test_channels_match_cross_runtime_contract(self):
        for example in FIXTURE["channels"]:
            with self.subTest(example=example["name"]):
                channels = parse_sub2api_channels(
                    example["config"],
                    example["monitors"],
                    example["groups"],
                    example["rates"],
                )
                actual = [
                    {
                        "monitorId": channel.get("monitorId"),
                        "groupId": channel.get("groupId"),
                        "effectiveMultiplier": channel.get("effectiveMultiplier"),
                        "rechargeRatio": channel.get("rechargeRatio"),
                    }
                    for channel in channels
                ]
                self.assertEqual(actual, example["expected"])


if __name__ == "__main__":
    unittest.main()
