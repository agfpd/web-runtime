#!/usr/bin/env python3
"""Isolated native Claude/Codex A/B with the real Web router and stored history."""

import argparse
from pathlib import Path
import subprocess
import tempfile


def archive(repo: Path, ref: str, dest: Path) -> None:
    dest.mkdir()
    contents = subprocess.check_output(["git", "-C", repo, "archive", ref])
    subprocess.run(["tar", "-xf", "-", "-C", dest], input=contents, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("core", type=Path, help="iapeer repo with f0e76e7 and installed node_modules")
    parser.add_argument("artifacts", type=Path, help="new directory for minimized A/B evidence")
    args = parser.parse_args()
    core, artifacts = args.core.resolve(), args.artifacts.resolve()
    web = Path(__file__).resolve().parents[1]
    artifacts.mkdir(parents=True)

    with tempfile.TemporaryDirectory(prefix="web-continuity-activity-", dir="/tmp") as tmp:
        scratch = Path(tmp).resolve()
        harness, baseline = scratch / "core", scratch / "baseline"
        archive(core, "f0e76e7", harness)
        archive(web, "4875764", baseline)
        # Reuse installed dependencies without modifying the checkout or installing the binary.
        (harness / "node_modules").symlink_to(core / "node_modules", target_is_directory=True)
        subprocess.run(["git", "apply", web / "scripts/proof-continuation-activity.patch"],
                       cwd=harness, check=True)
        binary = scratch / "iapeer"
        subprocess.run(["bun", "build", "--compile", "src/cli/index.ts", "--outfile", binary],
                       cwd=harness, check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", binary], check=True)

        for phase, checkout in (("before", baseline), ("after", web)):
            for runtime in ("codex", "claude"):
                print(f"{phase}: {runtime}", flush=True)
                command = ["bun", "scripts/proof-continuation-web.ts", "--runtime", runtime,
                           "--bin", binary, "--web-cli", checkout / "src/cli.ts",
                           "--artifacts", artifacts / phase]
                if phase == "before":
                    command.append("--expect-gesture")
                subprocess.run(command, cwd=harness, check=True)
    print(f"Activity acceptance evidence: {artifacts}")


if __name__ == "__main__":
    main()
