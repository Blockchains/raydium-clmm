#!/usr/bin/env bash
# Build solcollege-devnet/idl.json without `anchor idl build` (which, through Anchor.toml [toolchain],
# would switch the machine-wide Solana release). Same output: the program's IDL print test, merged.
set -euo pipefail
cd "$(dirname "$0")/../../programs/amm"
ANCHOR_IDL_BUILD_PROGRAM_PATH=$PWD ANCHOR_IDL_BUILD_RESOLUTION=TRUE ANCHOR_IDL_BUILD_SKIP_LINT=TRUE RUSTFLAGS="-A warnings" \
  cargo test __anchor_private_print_idl --features idl-build,solcollege-devnet -- --show-output --quiet > /tmp/raydium_clmm-idl-raw.txt
python3 ../../solcollege-devnet/scripts/idl_merge.py /tmp/raydium_clmm-idl-raw.txt ../../solcollege-devnet/idl.json
