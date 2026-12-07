"""Unsigned, wallet-submitted deployment data for supported executor contracts."""
from __future__ import annotations

import json
import re
from pathlib import Path

from eth_utils import is_address, to_checksum_address

from .chain import AAVE_V3_POOL, BALANCER_VAULT, UNI_V2_ROUTER, UNI_V3_ROUTER
from .codec import encode_args


_ATOMIC_ARTIFACT = (
    Path(__file__).resolve().parents[2]
    / "contracts"
    / "out"
    / "AtomicFlashExecutor.sol"
    / "AtomicFlashExecutor.json"
)


def atomic_flash_deployment_data(owner: str) -> dict[str, str | int]:
    """Return unsigned mainnet creation calldata; never signs or broadcasts."""
    if not is_address(owner):
        raise ValueError("connected owner wallet address is invalid")

    try:
        artifact = json.loads(_ATOMIC_ARTIFACT.read_text())
    except FileNotFoundError as exc:
        raise RuntimeError("AtomicFlashExecutor build artifact is unavailable") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError("AtomicFlashExecutor build artifact could not be read") from exc

    bytecode = artifact.get("bytecode", {}).get("object", "")
    if not isinstance(bytecode, str):
        raise RuntimeError("AtomicFlashExecutor build artifact has invalid bytecode")
    bytecode = bytecode.removeprefix("0x")
    if not bytecode or len(bytecode) % 2 or not re.fullmatch(r"[0-9a-fA-F]+", bytecode):
        raise RuntimeError("AtomicFlashExecutor build artifact has invalid bytecode")

    constructor_args = encode_args(
        ["address", "address", "address", "address"],
        [AAVE_V3_POOL, BALANCER_VAULT, UNI_V3_ROUTER, UNI_V2_ROUTER],
    ).hex()
    return {
        "transaction_data": f"0x{bytecode}{constructor_args}",
        "profile": "flasharb_auto",
        "owner": to_checksum_address(owner),
        "chain_id": 1,
    }
