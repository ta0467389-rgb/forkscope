import logging
import shutil
import subprocess
import threading
from pathlib import Path

from flasharb.app.settings import settings

log = logging.getLogger(__name__)
FOUNDRY_ANVIL = Path.home() / ".foundry" / "bin" / "anvil"


def _install() -> None:
    try:
        subprocess.run("curl -sL https://foundry.paradigm.xyz | bash && ~/.foundry/bin/foundryup", shell=True, check=True, timeout=900, capture_output=True)
        if FOUNDRY_ANVIL.exists():
            settings.anvil_bin = str(FOUNDRY_ANVIL)
            log.info("anvil installed at %s", FOUNDRY_ANVIL)
    except Exception as exc:
        log.error("anvil install failed: %s", exc)


def ensure_anvil() -> None:
    """Installs Foundry anvil in the background when the fork validator binary is missing."""
    if shutil.which(settings.anvil_bin) or FOUNDRY_ANVIL.exists():
        if FOUNDRY_ANVIL.exists():
            settings.anvil_bin = str(FOUNDRY_ANVIL)
        return
    threading.Thread(target=_install, daemon=True).start()
