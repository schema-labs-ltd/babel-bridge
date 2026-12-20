# /// script
# requires-python = ">=3.10"
# dependencies = ["boto3==1.45.5", "cryptography==51.0.1", "PyYAML==6.0.5"]
# ///
"""Initialise the four existing APNs SecureStrings from the operator's computer."""

import argparse
import base64
import getpass
import re
import sys
import time
from contextlib import suppress
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


class SetupError(Exception):
    """A fixed, non-sensitive message suitable for the operator."""


def settings(project, path: Path, key_id: str):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    team = project["settings"]["base"]["DEVELOPMENT_TEAM"]
    app = project["targets"]["WhatsAppTranslator"]["settings"]["base"]
    bundle = app["PRODUCT_BUNDLE_IDENTIFIER"]
    if not (
        re.fullmatch("[A-Z0-9]{10}", key_id)
        and re.fullmatch("[A-Z0-9]{10}", team)
        and re.fullmatch(r"[A-Za-z0-9.-]+", bundle)
    ):
        raise SetupError("Check the Apple key ID, development team and app bundle ID.")
    if path.resolve().is_relative_to(ROOT):
        raise SetupError("Keep the APNs key outside the checkout.")
    if not path.is_file() or path.stat().st_size > 4096:
        raise SetupError("Choose the original APNs .p8 file.")
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(
        key.curve, ec.SECP256R1
    ):
        raise SetupError("The APNs signing key must be a P-256 private key.")
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    return {
        "APNS_KEY_ID": key_id,
        "APNS_TEAM_ID": team,
        "APNS_BUNDLE_ID": bundle,
        "APNS_PRIVATE_KEY_BASE64": base64.b64encode(pem).decode("ascii"),
    }


def read(ssm, names):
    result = ssm.get_parameters(Names=list(names), WithDecryption=True)
    rows = {
        p["Name"]: (p["Version"], p["Value"])
        for p in result["Parameters"]
        if p["Type"] == "SecureString"
    }
    if set(rows) != set(names):
        raise SetupError(
            "Expected four existing SecureStrings. Check the Terraform deployment."
        )
    return rows


def put(ssm, name, value, expected_version):
    result = ssm.put_parameter(Name=name, Type="SecureString", Value=value, Overwrite=True)
    if result["Version"] != expected_version:
        raise SetupError("Unexpected version after a write. Check for simultaneous edits.")


def matches(ssm, expected):
    # A write may still be in flight, or a read may return an older version.
    # Retry only reads. An unresolved write must never count as recovered.
    for delay in (0, 0.25, 1, 2):
        if delay:
            time.sleep(delay)
        current = read(ssm, expected)
        if current == expected:
            return True
        if any(
            current[name][0] >= version and current[name] != (version, value)
            for name, (version, value) in expected.items()
        ):
            return False
    return False


def restore(ssm, before, desired, attempted):
    # Require evidence of both our write and its reversal. Seeing the
    # original placeholder version after a timeout proves neither.
    expected = before.copy()
    for name in reversed(attempted):
        version = before[name][0]
        expected[name] = (version + 2, "unset")
        # Try every write even if one fails, then verify all four together.
        with suppress(Exception):
            if matches(ssm, {name: (version + 1, desired[name])}):
                put(ssm, name, "unset", version + 2)
    return matches(ssm, expected)


def initialise(ssm, desired, apply):
    before = read(ssm, desired)
    pending = [name for name in desired if before[name][1] != desired[name]]
    if any(before[name][1] != "unset" for name in pending):
        raise SetupError("A setting already has a different value. No changes made.")
    if not apply or not pending:
        return len(pending)

    # Parameter Store has no batch write or conditional update. Check for
    # intervening edits before each write and verify the final set together.
    attempted = []
    expected = before.copy()
    try:
        for name in pending:
            if read(ssm, [name])[name] != before[name]:
                raise SetupError("A setting changed during setup.")
            attempted.append(name)
            version = before[name][0] + 1
            expected[name] = (version, desired[name])
            put(ssm, name, desired[name], version)
        if not matches(ssm, expected):
            raise SetupError("Read-back did not match.")
    except (Exception, KeyboardInterrupt) as error:
        restored = False
        with suppress(Exception, KeyboardInterrupt):
            restored = restore(ssm, before, desired, attempted)
        if restored:
            raise SetupError(
                "Setup failed. Verified the previous values. Check AWS access and retry."
            ) from error
        raise SetupError(
            "Setup incomplete. Check all four APNs parameters before restarting."
        ) from error
    return len(pending)


def run(apply):
    import boto3
    import yaml
    from botocore.config import Config

    env = yaml.safe_load((ROOT / ".github/workflows/deploy.yml").read_text())["env"]
    project = yaml.safe_load((ROOT / "apps/ios/project.yml").read_text())
    region = env["AWS_REGION"]
    prefix = "/babel-bridge/production/env/"
    if region != "eu-west-2" or env["DEPLOY_PATH"] != "/babel-bridge/production/deploy":
        raise SetupError("Unexpected production region or parameter path.")
    # Each PutParameter creates a version. Do not repeat ambiguous writes.
    config = Config(
        connect_timeout=5,
        read_timeout=10,
        ignore_configured_endpoint_urls=True,
        retries={"mode": "standard", "total_max_attempts": 1},
    )
    session = boto3.Session(region_name=region)
    if (
        session.client("sts", config=config).get_caller_identity()["Account"]
        != env["AWS_ACCOUNT_ID"]
    ):
        raise SetupError("The current AWS account does not match the Deploy workflow.")
    print(f"Verified the Deploy account in {region}. Target {prefix}APNS_*")
    path = Path(
        getpass.getpass("Path to the APNs AuthKey_*.p8 file (hidden): ").strip()
    ).expanduser()
    match = re.fullmatch(r"AuthKey_([A-Z0-9]{10})\.p8", path.name)
    key_id = match[1] if match else getpass.getpass("APNs key ID (hidden): ").strip()
    desired = {prefix + k: v for k, v in settings(project, path, key_id).items()}
    count = initialise(session.client("ssm", config=config), desired, apply)
    if count and not apply:
        print(f"Check passed. {count} placeholders to fill. Run again with --apply to write.")
    else:
        print("All four settings match. Run Deploy on main to load them.")


def setup(apply):
    # Never print SDK exception bodies, the input path or key material.
    try:
        run(apply)
    except SetupError:
        raise
    except (Exception, KeyboardInterrupt) as error:
        raise SetupError(
            "Could not complete setup. Check your AWS session, SSM access and APNs key."
        ) from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--apply", action="store_true", help="fill unset parameters after checking them"
    )
    args = parser.parse_args()
    try:
        setup(args.apply)
        return 0
    except SetupError as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
