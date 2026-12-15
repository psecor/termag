"""Write the private NGINX authorization map from the runtime environment."""

import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile


def write_ingress_auth(path: Path, token: str) -> None:
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,128}", token):
        raise ValueError("The voice ingress requires a 32–128 character URL-safe token.")
    with NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as temporary:
        try:
            # A case-sensitive regex key preserves the runtime's exact comparison.
            temporary.write(f'"~^Bearer {token}$" 1;\n')
            temporary.close()
            os.replace(temporary.name, path)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


if __name__ == "__main__":
    write_ingress_auth(Path(sys.argv[1]), os.environ["TERMAG_DEMO_VOICE_TOKEN"])
