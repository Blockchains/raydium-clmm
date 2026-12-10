// Sol.College Devnet app for Raydium CLMM (raydium-clmm). Every instruction is built from the program's own IDL with Anchor;
// every quote is a simulation of the exact transaction against the current Devnet state.
import { Buffer } from "buffer";
(globalThis as any).Buffer = Buffer;
import "./style.css";
import { AnchorProvider, Program, BN } from "@coral-xyz/anchor";
import { Connection, PublicKey, Keypair, Transaction, SystemProgram, ComputeBudgetProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, createCloseAccountInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { getWallets } from "@wallet-standard/app";
import idl from "./idl.json";
import D from "./deployment.json";

const RPC = "https://api.devnet.solana.com", CHAIN = "solana:devnet";
const conn = new Connection(RPC, "confirmed");
const PROGRAM = new PublicKey(idl.address), POOL = new PublicKey(D.pool), CONFIG = new PublicKey(D.ammConfig), OBS = new PublicKey(D.observation), EXT = new PublicKey(D.tickArrayBitmapExtension);
const M0 = new PublicKey(D.token0Mint), M1 = new PublicKey(D.token1Mint), V0 = new PublicKey(D.token0Vault), V1 = new PublicKey(D.token1Vault);
const WSOL = NATIVE_MINT, USDC = M1, SPACING = D.tickSpacing, ARRAY = SPACING * 60;
const T22 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const U64_MAX = new BN("18446744073709551615");
const EXPLORER = (k: string, t = "address") => `https://explorer.solana.com/${t}/${k}?cluster=devnet`;
const $ = (id: string) => document.getElementById(id)!;
const tid = (t: string) => document.querySelector(`[data-testid="${t}"]`) as HTMLElement;
const short = (s: string) => s.slice(0, 4) + "…" + s.slice(-4);
const readOnly = { publicKey: PublicKey.default, signTransaction: async (t: any) => t, signAllTransactions: async (t: any) => t };
const program = new Program(idl as any, new AnchorProvider(conn, readOnly as any, { commitment: "confirmed" }));
const P: any = program.methods, ACC: any = program.account;
const ata = (o: PublicKey, m: PublicKey, tp = TOKEN_PROGRAM_ID) => getAssociatedTokenAddressSync(m, o, true, tp);
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const i32be = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n, 0); return b; };
const arrayStart = (t: number) => Math.floor(t / ARRAY) * ARRAY;
const tickArray = (start: number) => pda([Buffer.from("tick_array"), POOL.toBuffer(), i32be(start)]);
const protocolPos = (lo: number, hi: number) => pda([Buffer.from("protocol_position"), POOL.toBuffer(), i32be(lo), i32be(hi)]);
const personalPos = (nft: PublicKey) => pda([Buffer.from("position"), nft.toBuffer()]);
const noncePda = (o: PublicKey) => pda([o.toBuffer(), Buffer.from([0])]);
const orderPda = (o: PublicKey, n: PublicKey, nonce: bigint) => { const b = Buffer.alloc(8); (b as any).writeBigUInt64BE(nonce, 0); return pda([o.toBuffer(), n.toBuffer(), b]); };
// price (scUSDC per SOL) <-> tick: raw price = 1.0001^tick, in base units (SOL 9 decimals, scUSDC 6)
const tickToPrice = (t: number) => Math.pow(1.0001, t) * 1000;
const priceToTick = (p: number) => Math.log(p / 1000) / Math.log(1.0001);
const sqrtX64ToPrice = (s: any) => { const x = Number(BigInt(s.toString())) / 2 ** 64; return x * x * 1000; };

let me: PublicKey | null = null, wallet: any = null, account: any = null, busy = false, dirSolIn = true;
let pool: any = null, arrays: number[] = [], bal = { sol: 0n, usdc: 0n };
let positions: { nft: PublicKey; s: any }[] = [], orders: { key: PublicKey; s: any }[] = [];

function fmt(v: bigint, dec: number, max = dec) { const neg = v < 0n; if (neg) v = -v; const s = v.toString().padStart(dec + 1, "0"); const i = s.slice(0, s.length - dec); let d = s.slice(s.length - dec).slice(0, max).replace(/0+$/, ""); return (neg ? "-" : "") + i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (d ? "." + d : ""); }
function parse(str: string, dec: number): bigint | null {
  const t = str.trim(); if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return null;
  const [i, d = ""] = t.split("."); if (d.length > dec) return null;
  const v = BigInt(i || "0") * 10n ** BigInt(dec) + BigInt((d + "0".repeat(dec)).slice(0, dec) || "0"); return v > 0n ? v : null;
}
const tokenBal = async (a: PublicKey) => { try { return BigInt((await conn.getTokenAccountBalance(a)).value.amount); } catch { return 0n; } };

// ---------- chain state ----------
async function loadPool() {
  pool = await ACC.poolState.fetch(POOL);
  const cfg = await ACC.ammConfig.fetch(CONFIG);
  const [v0, v1] = await Promise.all([tokenBal(V0), tokenBal(V1)]);
  tid("price").textContent = `${sqrtX64ToPrice(pool.sqrtPriceX64).toFixed(4)} scUSDC per SOL`;
  tid("tick").textContent = String(pool.tickCurrent);
  tid("liquidity").textContent = BigInt(pool.liquidity.toString()).toLocaleString("en-US");
  tid("vault-sol").textContent = fmt(v0, 9, 4) + " SOL"; tid("vault-usdc").textContent = fmt(v1, 6, 2) + " scUSDC";
  tid("fee").textContent = `${cfg.tradeFeeRate / 10_000}% · ${cfg.tickSpacing}`;
  const tas = await ACC.tickArrayState.all([{ memcmp: { offset: 8, bytes: POOL.toBase58() } }]);
  arrays = tas.filter((a: any) => a.account.initializedTickCount > 0).map((a: any) => a.account.startTickIndex).sort((a: number, b: number) => a - b);
}
async function loadWallet() {
  if (!me) return;
  const [sol, usdc] = await Promise.all([conn.getBalance(me).then(BigInt), tokenBal(ata(me, USDC))]);
  bal = { sol, usdc }; tid("wallet").textContent = me.toBase58(); tid("bal-sol").textContent = fmt(sol, 9); tid("bal-usdc").textContent = fmt(usdc, 6);
  // positions: Token-2022 NFTs in the wallet whose personal-position PDA belongs to this pool
  const nfts = (await conn.getParsedTokenAccountsByOwner(me, { programId: T22 })).value.map((a: any) => a.account.data.parsed.info)
    .filter((i: any) => i.tokenAmount.amount === "1" && i.tokenAmount.decimals === 0).map((i: any) => new PublicKey(i.mint));
  const ps = nfts.length ? await ACC.personalPositionState.fetchMultiple(nfts.map(personalPos)) : [];
  positions = nfts.map((nft, k) => ({ nft, s: ps[k] })).filter((x) => x.s && x.s.poolId.equals(POOL));
  orders = (await ACC.limitOrderState.all([{ memcmp: { offset: 40, bytes: me.toBase58() } }])).filter((o: any) => o.account.poolId.equals(POOL)).map((o: any) => ({ key: o.publicKey, s: o.account }));
  await renderPositions(); await renderOrders();
}
const refresh = async () => { await loadPool(); await loadWallet(); quote(); lpQuote(); loQuote(); };

// ---------- simulation: run the exact instructions and read token balances afterwards ----------
async function simulate(ixs: TransactionInstruction[], accounts: PublicKey[]) {
  const msg = new TransactionMessage({ payerKey: me!, recentBlockhash: PublicKey.default.toBase58(), instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...ixs] }).compileToV0Message();
  const r = await conn.simulateTransaction(new VersionedTransaction(msg), { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: accounts.map((a) => a.toBase58()) } });
  if (r.value.err) { const l = (r.value.logs || []).find((x) => /Error Message/.test(x)) || JSON.stringify(r.value.err); throw new Error(l.replace(/.*Error Message: /, "")); }
  return r.value.accounts!.map((a): bigint => { if (!a) return 0n; const b = Buffer.from(a.data[0], "base64"); return b.length >= 72 ? (b.readBigUInt64LE(64) as unknown as bigint) : 0n; });
}

// ---------- instruction builders ----------
const wrap = (o: PublicKey, lamports: bigint) => [createAssociatedTokenAccountIdempotentInstruction(o, ata(o, WSOL), o, WSOL),
  ...(lamports > 0n ? [SystemProgram.transfer({ fromPubkey: o, toPubkey: ata(o, WSOL), lamports }), createSyncNativeInstruction(ata(o, WSOL))] : [])];
const unwrap = (o: PublicKey) => createCloseAccountInstruction(ata(o, WSOL), o, o);
const usdcAta = (o: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(o, ata(o, USDC), o, USDC);
function swapIx(solIn: boolean, amount: bigint, threshold: bigint) {
  const cur = arrayStart(pool.tickCurrent);
  const arr = solIn ? arrays.filter((x) => x <= cur).sort((a, b) => b - a) : arrays.filter((x) => x >= cur);
  const [inM, outM] = solIn ? [M0, M1] : [M1, M0];
  return P.swapV2(new BN(amount.toString()), new BN(threshold.toString()), new BN(0), true).accountsPartial({ payer: me, ammConfig: CONFIG, poolState: POOL,
    inputTokenAccount: ata(me!, inM), outputTokenAccount: ata(me!, outM), inputVault: solIn ? V0 : V1, outputVault: solIn ? V1 : V0, observationState: OBS, inputVaultMint: inM, outputVaultMint: outM })
    .remainingAccounts([EXT, ...arr.map(tickArray)].map((pubkey) => ({ pubkey, isWritable: true, isSigner: false }))).instruction();
}
const posAccts = (nft: PublicKey, lo: number, hi: number) => ({ poolState: POOL, protocolPosition: protocolPos(lo, hi), personalPosition: personalPos(nft),
  tickArrayLower: tickArray(arrayStart(lo)), tickArrayUpper: tickArray(arrayStart(hi)), tokenVault0: V0, tokenVault1: V1, vault0Mint: M0, vault1Mint: M1 });
const decIx = (nft: PublicKey, s: any, liq: BN) => P.decreaseLiquidityV2(liq, new BN(0), new BN(0)).accountsPartial({ nftOwner: me, nftAccount: ata(me!, nft, T22),
  ...posAccts(nft, s.tickLowerIndex, s.tickUpperIndex), recipientTokenAccount0: ata(me!, M0), recipientTokenAccount1: ata(me!, M1) }).instruction();
const closeIx = (nft: PublicKey) => P.closePosition().accountsPartial({ nftOwner: me, positionNftMint: nft, positionNftAccount: ata(me!, nft, T22), personalPosition: personalPos(nft), tokenProgram: T22 })
  .remainingAccounts([{ pubkey: POOL, isWritable: false, isSigner: false }]).instruction();
const loWithdrawIx = (o: { key: PublicKey; s: any }) => P.decreaseLimitOrder(U64_MAX, new BN(0)).accountsPartial({ owner: me, poolState: POOL, tickArray: tickArray(arrayStart(o.s.tickIndex)), limitOrder: o.key,
  inputTokenAccount: ata(me!, M0), outputTokenAccount: ata(me!, M1), inputVault: V0, outputVault: V1, inputVaultMint: M0, outputVaultMint: M1 })
  .remainingAccounts([{ pubkey: EXT, isWritable: true, isSigner: false }]).instruction();
const loCloseIx = (o: { key: PublicKey }) => P.closeLimitOrder().accountsPartial({ signer: me, rentReceiver: me, limitOrder: o.key }).instruction();

// ---------- quotes ----------
let swapQ: { amt: bigint; out: bigint } | null = null, qSeq = 0;
async function quote() {
  const el = $("quote"), raw = ($("swap-amt") as HTMLInputElement).value; swapQ = null;
  if (!pool || !raw) { el.textContent = "Enter an amount to see the quote."; return; }
  const amt = parse(raw, dirSolIn ? 9 : 6); if (!amt) { el.textContent = "Enter an amount greater than 0."; return; }
  const fee = (amt * 2500n + 999_999n) / 1_000_000n;
  if (!me) { el.textContent = `Connect a wallet to simulate the swap. Fee ${fmt(fee, dirSolIn ? 9 : 6)} ${dirSolIn ? "SOL" : "scUSDC"}.`; return; }
  const seq = ++qSeq; el.textContent = "Simulating…";
  try {
    const outAcc = ata(me, dirSolIn ? USDC : WSOL);
    const ixs = dirSolIn ? [...wrap(me, amt), usdcAta(me), await swapIx(true, amt, 0n)] : [...wrap(me, 0n), await swapIx(false, amt, 0n)];
    const before = dirSolIn ? bal.usdc : await tokenBal(outAcc);
    const [after] = await simulate(ixs, [outAcc]); if (seq !== qSeq) return;
    const out = after - before; swapQ = { amt, out };
    el.textContent = `You receive ${fmt(out, dirSolIn ? 6 : 9)} ${dirSolIn ? "scUSDC" : "SOL"} (at least ${fmt((out * 99n) / 100n, dirSolIn ? 6 : 9)}). Fee ${fmt(fee, dirSolIn ? 9 : 6)} ${dirSolIn ? "SOL" : "scUSDC"}, paid from the input.`;
  } catch (e: any) { if (seq === qSeq) el.textContent = "Simulation failed: " + e.message; }
}
function lpRange() {
  const sol = parse(($("lp-amt") as HTMLInputElement).value, 9), pct = Number(($("lp-range") as HTMLInputElement).value);
  if (!pool || !sol || !(pct >= 1 && pct <= 90)) return null;
  const p = sqrtX64ToPrice(pool.sqrtPriceX64);
  const lo = Math.floor(priceToTick(p * (1 - pct / 100)) / SPACING) * SPACING, hi = Math.ceil(priceToTick(p * (1 + pct / 100)) / SPACING) * SPACING;
  if (!(lo < pool.tickCurrent && pool.tickCurrent < hi)) return null;
  const s = Math.sqrt(p / 1000), sa = Math.sqrt(tickToPrice(lo) / 1000), sb = Math.sqrt(tickToPrice(hi) / 1000);
  const L = (Number(sol) * s * sb) / (sb - s), usdc = BigInt(Math.ceil(L * (s - sa)));
  return { sol, lo, hi, usdc, usdcMax: (usdc * 102n) / 100n + 1n };
}
function lpQuote() {
  const el = $("lp-quote"), q = lpRange();
  if (!q) { el.textContent = "Enter an amount and a range (1–90%) to see the ticks and the matching scUSDC."; return null; }
  el.textContent = `Ticks ${q.lo} to ${q.hi} (${tickToPrice(q.lo).toFixed(2)}–${tickToPrice(q.hi).toFixed(2)} scUSDC per SOL). Deposits ${fmt(q.sol, 9)} SOL + about ${fmt(q.usdc, 6, 4)} scUSDC (up to 2% more if the price moves).`;
  return q;
}
function loQuote() {
  const el = $("lo-quote"), amt = parse(($("lo-amt") as HTMLInputElement).value, 9), price = Number(($("lo-price") as HTMLInputElement).value);
  if (!pool || !amt || !(price > 0)) { el.textContent = "Enter an amount and a price above the market."; return null; }
  const tick = Math.ceil(priceToTick(price) / SPACING) * SPACING;
  if (tick <= pool.tickCurrent) { el.textContent = `That price is at or below the market (${sqrtX64ToPrice(pool.sqrtPriceX64).toFixed(4)}). A sell order must sit above it.`; return null; }
  const out = (Number(amt) / 1e9) * tickToPrice(tick);
  el.textContent = `Order on tick ${tick}: sells at ${tickToPrice(tick).toFixed(4)} scUSDC per SOL, about ${out.toFixed(4)} scUSDC when filled.`;
  return { amt, tick };
}

// ---------- rendering ----------
function amountsOf(s: any) {
  const L = Number(BigInt(s.liquidity.toString())), sp = Math.sqrt(sqrtX64ToPrice(pool.sqrtPriceX64) / 1000);
  const sa = Math.sqrt(tickToPrice(s.tickLowerIndex) / 1000), sb = Math.sqrt(tickToPrice(s.tickUpperIndex) / 1000), c = Math.min(Math.max(sp, sa), sb);
  return { sol: (L * (sb - c)) / (c * sb) / 1e9, usdc: (L * (c - sa)) / 1e6, inRange: sp > sa && sp < sb };
}
async function renderPositions() {
  const box = $("positions"); box.innerHTML = "";
  if (!positions.length) { box.innerHTML = '<p class="small">No positions in this pool yet.</p>'; return; }
  for (const p of positions) {
    const a = amountsOf(p.s); let fees = "–";
    try { const [f0, f1] = await simulate([...wrap(me!, 0n), usdcAta(me!), await decIx(p.nft, p.s, new BN(0))], [ata(me!, WSOL), ata(me!, USDC)]); fees = `${fmt(f0, 9)} SOL + ${fmt(f1 - bal.usdc, 6)} scUSDC`; } catch {}
    const d = document.createElement("div"); d.className = "pos";
    d.innerHTML = `<dl class="grid"><dt>Position NFT</dt><dd class="mono"><a href="${EXPLORER(p.nft.toBase58())}" target="_blank" rel="noopener">${short(p.nft.toBase58())}</a></dd>
      <dt>Range</dt><dd class="mono">${tickToPrice(p.s.tickLowerIndex).toFixed(2)}–${tickToPrice(p.s.tickUpperIndex).toFixed(2)}</dd>
      <dt>Status</dt><dd class="mono" data-testid="pos-status">${a.inRange ? "in range, earning" : "out of range"}</dd>
      <dt>Liquidity</dt><dd class="mono">${BigInt(p.s.liquidity.toString()).toLocaleString("en-US")}</dd>
      <dt>Holds</dt><dd class="mono">${a.sol.toFixed(6)} SOL + ${a.usdc.toFixed(4)} scUSDC</dd>
      <dt>Unclaimed fees</dt><dd class="mono" data-testid="pos-fees">${fees}</dd></dl>
      <div class="row"><button class="btn alt" data-act="fees">Collect fees</button><button class="btn alt" data-act="half">Remove 50%</button><button class="btn" data-act="close">Remove all &amp; close</button></div>`;
    (d.querySelector('[data-act="fees"]') as HTMLButtonElement).onclick = () => posAction(p, "fees");
    (d.querySelector('[data-act="half"]') as HTMLButtonElement).onclick = () => posAction(p, "half");
    (d.querySelector('[data-act="close"]') as HTMLButtonElement).onclick = () => posAction(p, "close");
    box.appendChild(d);
  }
}
async function renderOrders() {
  const box = $("orders"); box.innerHTML = "";
  for (const o of orders) {
    let preview = "–";
    try { const [s0, u1] = await simulate([...wrap(me!, 0n), usdcAta(me!), await loWithdrawIx(o)], [ata(me!, WSOL), ata(me!, USDC)]); preview = `${fmt(u1 - bal.usdc, 6)} scUSDC + ${fmt(s0, 9)} SOL`; } catch {}
    const d = document.createElement("div"); d.className = "pos";
    d.innerHTML = `<dl class="grid"><dt>Order</dt><dd class="mono"><a href="${EXPLORER(o.key.toBase58())}" target="_blank" rel="noopener">${short(o.key.toBase58())}</a></dd>
      <dt>Sells</dt><dd class="mono">${fmt(BigInt(o.s.totalAmount.toString()), 9)} SOL at ${tickToPrice(o.s.tickIndex).toFixed(4)}</dd>
      <dt>Status</dt><dd class="mono" data-testid="order-status">${pool.tickCurrent >= o.s.tickIndex ? "price crossed: filled" : "waiting for the price"}</dd>
      <dt>Withdraw now gives</dt><dd class="mono" data-testid="order-preview">${preview}</dd></dl>
      <div class="row"><button class="btn" data-act="wd">Withdraw &amp; close order</button></div>`;
    (d.querySelector('[data-act="wd"]') as HTMLButtonElement).onclick = () => orderWithdraw(o);
    box.appendChild(d);
  }
}

// ---------- sending ----------
function status(html: string, cls = "") { const s = $("status"); s.className = "break small " + cls; s.innerHTML = html; }
function setBusy(b: boolean) { document.querySelectorAll("main button.btn").forEach((x) => { if ((x as HTMLButtonElement).id !== "connect") (x as HTMLButtonElement).disabled = b; }); }
async function sendIxs(label: string, ixs: TransactionInstruction[], extra: Keypair[] = []) {
  if (!me || busy) return; busy = true; setBusy(true);
  try {
    status(`${label}: waiting for wallet…`);
    const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }), ...ixs);
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash; tx.feePayer = me; if (extra.length) tx.partialSign(...extra);
    const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    let sig: string; const st = wallet.features["solana:signTransaction"];
    if (st) { const [{ signedTransaction }] = await st.signTransaction({ account, chain: CHAIN, transaction: bytes }); sig = await conn.sendRawTransaction(signedTransaction, { skipPreflight: false }); }
    else { const [{ signature }] = await wallet.features["solana:signAndSendTransaction"].signAndSendTransaction({ account, chain: CHAIN, transaction: bytes }); sig = (await import("bs58")).default.encode(signature); }
    status(`${label}: sent, confirming… <a href="${EXPLORER(sig, "tx")}" target="_blank" rel="noopener">/tx/${short(sig)}</a>`);
    const r = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (r.value.err) throw new Error("transaction failed on chain: " + JSON.stringify(r.value.err));
    const before = JSON.stringify([bal, positions.length, orders.length], (_, v) => (typeof v === "bigint" ? String(v) : v));
    for (let i = 0; i < 10; i++) { await refresh(); if (JSON.stringify([bal, positions.length, orders.length], (_, v) => (typeof v === "bigint" ? String(v) : v)) !== before) break; await new Promise((r) => setTimeout(r, 1500)); }
    status(`${label} confirmed · <a href="${EXPLORER(sig, "tx")}" target="_blank" rel="noopener">/tx/${sig}</a>`, "ok");
  } catch (e: any) {
    const logs = (e?.logs || []).find((l: string) => /Error Message|Error:/.test(l)) || "";
    status(`${label} failed: ${String(e?.message || e).slice(0, 220)} ${logs}`, "err");
  } finally { busy = false; setBusy(false); }
}
async function doSwap() {
  if (!me) return; await loadPool(); await loadWallet(); await quote();
  if (!swapQ) { status("Enter a swap amount greater than 0 and wait for the quote.", "err"); return; }
  const { amt, out } = swapQ;
  if (dirSolIn ? amt > bal.sol : amt > bal.usdc) { status(`Not enough ${dirSolIn ? "SOL" : "scUSDC"} for that swap.`, "err"); return; }
  const min = (out * 99n) / 100n;
  const ixs = dirSolIn ? [...wrap(me, amt), usdcAta(me), await swapIx(true, amt, min), unwrap(me)] : [...wrap(me, 0n), await swapIx(false, amt, min), unwrap(me)];
  await sendIxs(`Swap ${fmt(amt, dirSolIn ? 9 : 6)} ${dirSolIn ? "SOL" : "scUSDC"}`, ixs);
}
async function doOpen() {
  if (!me) return; await loadPool(); const q = lpQuote(); if (!q) { status("Enter a SOL amount and a range between 1 and 90%.", "err"); return; }
  if (q.sol > bal.sol) { status("Not enough SOL for that position.", "err"); return; }
  if (q.usdc > bal.usdc) { status(`This range needs about ${fmt(q.usdc, 6, 4)} scUSDC; you hold ${fmt(bal.usdc, 6)}. Swap some SOL first.`, "err"); return; }
  const nft = Keypair.generate();
  const ix = await P.openPositionWithToken22Nft(q.lo, q.hi, arrayStart(q.lo), arrayStart(q.hi), new BN(0), new BN(q.sol.toString()), new BN((q.usdcMax > bal.usdc ? bal.usdc : q.usdcMax).toString()), false, true)
    .accountsPartial({ payer: me, positionNftOwner: me, positionNftMint: nft.publicKey, positionNftAccount: ata(me, nft.publicKey, T22), tokenAccount0: ata(me, M0), tokenAccount1: ata(me, M1), ...posAccts(nft.publicKey, q.lo, q.hi) }).instruction();
  await sendIxs(`Open position ${fmt(q.sol, 9)} SOL, ticks ${q.lo}..${q.hi}`, [...wrap(me, q.sol), usdcAta(me), ix, unwrap(me)], [nft]);
}
async function posAction(p: { nft: PublicKey; s: any }, act: "fees" | "half" | "close") {
  const L = new BN(p.s.liquidity.toString());
  const ixs = [...wrap(me!, 0n), usdcAta(me!)];
  if (act === "fees") ixs.push(await decIx(p.nft, p.s, new BN(0)));
  if (act === "half") { if (L.isZero()) { status("This position has no liquidity left.", "err"); return; } ixs.push(await decIx(p.nft, p.s, L.divn(2))); }
  if (act === "close") { ixs.push(await decIx(p.nft, p.s, L), await closeIx(p.nft)); }
  ixs.push(unwrap(me!));
  await sendIxs({ fees: "Collect fees", half: "Remove 50% of the liquidity", close: "Remove all and close the position" }[act], ixs);
}
async function doOrder() {
  if (!me) return; await loadPool(); const q = loQuote(); if (!q) { status("Enter a SOL amount and a sell price above the market.", "err"); return; }
  if (q.amt > bal.sol) { status("Not enough SOL for that order.", "err"); return; }
  const n = noncePda(me); let nonce = 0n; try { nonce = BigInt((await ACC.limitOrderNonce.fetch(n)).orderNonce.toString()); } catch {}
  const ix = await P.openLimitOrder(0, true, q.tick, new BN(q.amt.toString())).accountsPartial({ payer: me, poolState: POOL, tickArray: tickArray(arrayStart(q.tick)), limitOrderNonce: n, limitOrder: orderPda(me, n, nonce),
    inputTokenAccount: ata(me, M0), outputTokenAccount: ata(me, M1), inputVault: V0, outputVault: V1, inputVaultMint: M0, outputVaultMint: M1, inputTokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts([{ pubkey: EXT, isWritable: true, isSigner: false }]).instruction();
  await sendIxs(`Limit order: sell ${fmt(q.amt, 9)} SOL at ${tickToPrice(q.tick).toFixed(4)}`, [...wrap(me, q.amt), usdcAta(me), ix, unwrap(me)]);
}
async function orderWithdraw(o: { key: PublicKey; s: any }) {
  await sendIxs("Withdraw and close the limit order", [...wrap(me!, 0n), usdcAta(me!), await loWithdrawIx(o), await loCloseIx(o), unwrap(me!)]);
}

// ---------- wallet (Wallet Standard: Phantom, Solflare, Backpack…) ----------
const { get, on } = getWallets();
const solWallets = () => get().filter((w: any) => w.chains.some((c: string) => c.startsWith("solana:")) && w.features["standard:connect"] && (w.features["solana:signTransaction"] || w.features["solana:signAndSendTransaction"]));
function showList() {
  const list = $("wallet-list"); list.innerHTML = ""; list.hidden = false;
  const ws = solWallets();
  if (!ws.length) { list.innerHTML = '<p class="small">No Solana wallet found. Install Phantom or Solflare, switch it to Devnet, then reload.</p>'; return; }
  for (const w of ws) { const b = document.createElement("button"); b.innerHTML = `<img alt="" src="${w.icon}"> ${w.name}`; b.onclick = () => connect(w); list.appendChild(b); }
}
async function connect(w: any) {
  const { accounts } = await w.features["standard:connect"].connect(); if (!accounts?.length) return;
  wallet = w; account = accounts[0]; me = new PublicKey(account.address);
  $("connect-area").hidden = true; $("account").hidden = false;
  for (const id of ["swap-card", "lp-card", "pos-card", "lo-card"]) $(id).hidden = false;
  status(`Connected ${w.name} ${short(me.toBase58())} on Devnet.`); await refresh();
}
on("register", () => { if (!$("wallet-list").hidden) showList(); });
$("connect").onclick = showList;
const setDir = (sol: boolean) => { dirSolIn = sol; $("dir-sol").classList.toggle("on", sol); $("dir-usdc").classList.toggle("on", !sol); $("swap-unit").textContent = sol ? "You pay (SOL)" : "You pay (scUSDC)"; ($("swap-amt") as HTMLInputElement).placeholder = sol ? "e.g. 0.05" : "e.g. 2"; quote(); };
$("dir-sol").onclick = () => setDir(true); $("dir-usdc").onclick = () => setDir(false);
$("swap-amt").oninput = quote; $("lp-amt").oninput = lpQuote; $("lp-range").oninput = lpQuote; $("lo-amt").oninput = loQuote; $("lo-price").oninput = loQuote;
$("swap").onclick = doSwap; $("open-pos").onclick = doOpen; $("open-lo").onclick = doOrder;
const pl = $("prog-link") as HTMLAnchorElement; pl.href = EXPLORER(PROGRAM.toBase58()); pl.textContent = short(PROGRAM.toBase58());
const po = $("pool-link") as HTMLAnchorElement; po.href = EXPLORER(POOL.toBase58()); po.textContent = short(POOL.toBase58());
loadPool().catch((e) => status("Could not read the pool: " + e.message, "err"));
setInterval(() => { if (!busy) refresh().catch(() => {}); }, 30000);
