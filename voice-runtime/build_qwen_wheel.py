"""Build the upstream Qwen library without its optional Gradio demo CLI."""

import argparse
import hashlib
import io
from pathlib import Path
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from urllib.request import urlopen


SOURCE_URL = (
    "https://files.pythonhosted.org/packages/39/5d/"
    "b339c4f34f22ce838d39d1c015bbad103cd4003f6826ac3afaf1553973a0/qwen_tts-0.1.1.tar.gz"
)
SOURCE_SHA256 = "afba5fa235806a6883f46a389e67540b46f8a55da457216bf1d7342903814780"


def build(destination, no_build_isolation=False):
    with urlopen(SOURCE_URL, timeout=30) as download:
        source = download.read(16 * 1024 * 1024)
    if hashlib.sha256(source).hexdigest() != SOURCE_SHA256:
        raise ValueError("Unexpected upstream Qwen source archive")

    with TemporaryDirectory() as directory:
        with tarfile.open(fileobj=io.BytesIO(source), mode="r:gz") as archive:
            archive.extractall(directory, filter="data")
        package = Path(directory) / "qwen_tts-0.1.1"
        metadata = package / "pyproject.toml"
        text = metadata.read_text(encoding="utf-8")
        for before, after in (
            ('version = "0.1.1"', 'version = "0.1.1+termag.1"'),
            ('  "gradio",\n', ''),
            ('[project.scripts]\nqwen-tts-demo = "qwen_tts.cli.demo:main"\n', ''),
            ('["setuptools>=68", "wheel"]', '["setuptools==84.2.1", "wheel==0.48.0"]'),
        ):
            if text.count(before) != 1:
                raise ValueError(f"Unexpected Qwen build metadata: {before!r}")
            text = text.replace(before, after)
        metadata.write_text(text, encoding="utf-8")
        # The library and model integration come directly from the verified sdist.
        (package / "qwen_tts" / "cli" / "demo.py").unlink()
        command = ["uv", "build", "--wheel", "--out-dir", str(destination.resolve())]
        if no_build_isolation:
            command.append("--no-build-isolation")
        subprocess.run([*command, str(package)], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--no-build-isolation", action="store_true")
    args = parser.parse_args()
    build(args.destination, args.no_build_isolation)
