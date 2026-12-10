# Sol.College Devnet lab: Raydium CLMM

Sol.College's own deployment of this program on **Solana Devnet**. The lesson at https://sol.college/explore/raydium-clmm/ and the app at https://sol.college/dapps/raydium-clmm/ use it.

## What changed from upstream

One off-by-default Cargo feature, `solcollege-devnet` (`programs/amm/Cargo.toml`). With it, `lib.rs` uses this deployment's program id, and the lab deployer becomes the admin, the limit-order admin, the excess-lamports collector and both fee owners. It is also the support-mint owner (`instructions/admin/create_support_mint_associated.rs`). Without the feature, the program is upstream logic with upstream ids.

Devnet now rejects new SBPF v0, v1 and v2 programs (SIMD-0500), so the program is built for SBPF v3:

```
cd programs/amm && cargo-build-sbf --tools-version v1.54 --arch v3 --features solcollege-devnet   # Solana CLI 3.1.10
```

Deploy with Solana CLI 4.1.2, because 2.2.1 refuses to load a v3 ELF. Get the IDL from `scripts/idl-build.sh`, which runs the same print test as `anchor idl build` without switching the machine's Solana release through `Anchor.toml [toolchain]`.

`cargo test` without features passes 200 tests. With `--features solcollege-devnet`, 20 swap and bitmap-extension tests fail with `AccountOwnedByWrongProgram`. Those tests build their mock accounts with the mainnet program id hard-coded, so they would fail the same way under any program id other than the mainnet one.

## Deployment (Devnet)

| | Address |
|---|---|
| Program | `5KN8JbNvmxriaGcuB1SnLjqFWekvY7Qt9Lebk187mLC4` |
| AMM config (index 0: tick spacing 60, 0.25% fee, 12% / 4% of it to protocol / fund) | `Ez7io3fPrW4xsfdxyyjY9AEvHTs3VSMm9fHgLxqdjpJR` |
| SOL/scUSDC pool | `4hAFVdJ94CNdSREjn376gCqbvKZ6UR8NGTnc7BsVaN3e` |
| Vault 0 (WSOL) / vault 1 (scUSDC) | `5TCQb4QuAnMf6yC8KQ3GVG8zMQ13cmKzut59GaPGENHs` / `4As7dcD7FVYeiqVBLBfdzQe9aN9C92qtE291rAYZzL9F` |
| Observation | `gvBvG7Z1t5Ce5HTyfJhhw1L9eEKULs4Ao8qVU4ZW8jk` |
| Tick-array bitmap extension | `D6WExsPVne5QEmXMoRsGGeuTRFqFBFPYR11kcEznUBX7` |
| scUSDC (practice quote token, shared with the Sol.College Orca and Raydium CPMM labs) | `8i2keWjdoHm1ZHzSqkrSXUHxRW1nxmhQZEitnmBAz5hb` |

The pool opened at 150 scUSDC per SOL (tick −18,973). The pool creator's seed position holds 10 Devnet SOL and 1,575.49 scUSDC over ticks −24,060 to −14,160 (about 90 to 243 scUSDC per SOL).

## Scripts (`scripts/`)

Run `npm install`, then `node bootstrap.mjs all`. Steps:

- **bootstrap:** creates the config, the pool and the seed position if they are missing.
- **student:** a practice identity opens a ±9% position, swaps exact-in and exact-out (each quote comes from simulating the same transaction), adds liquidity, collects fees and removes half.
- **limit:** it places a sell order one tick spacing above the price. A second identity swaps through that tick with a `sqrt_price_limit`, and the order is settled and closed.
- **negative:** three rejections land on chain: slippage, a non-admin `create_amm_config`, and `close_position` with liquidity left.
- **close** and **fees:** the position is closed, and the admin collects the protocol fee.

Each step appends a line to `scripts/logs/`. `state.json` holds public addresses only. Keys stay in `~/.config/solcollege-clmm/` and the Solana CLI keypair, and are never printed.

## App (`app/`)

Vite with plain TypeScript. Wallet Standard covers Phantom, Solflare and Backpack. Every instruction is built from `idl.json` with `@coral-xyz/anchor` 0.32.1 and `@solana/web3.js` 1.98.4. Every quote is a `simulateTransaction` of the exact instructions, and the app reads the token balances afterwards. In the app you can:

- swap both ways with a 1% floor;
- open a ±N% position as a Token-2022 NFT;
- collect fees, remove 50%, or remove everything and close;
- place a sell-SOL limit order above the price, then withdraw it after it fills.

`npm install && npm run build` writes `dist/` for `/dapps/raydium-clmm/`.
