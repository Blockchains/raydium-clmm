// Sol.College Devnet Raydium CLMM: bootstrap the lab deployment (amm config + SOL/scUSDC pool + a wide seed position)
// and run the proof flow. Usage: npm install && node bootstrap.mjs [all|bootstrap|student|limit|negative|fees|close].
// Idempotent where it can be; state.json holds public addresses only.
import Decimal from "decimal.js";
import { SystemProgram, Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMintToInstruction } from "@solana/spl-token";
import { SqrtPriceMath } from "@raydium-io/raydium-sdk-v2";
import * as L from "./lab.mjs";
const { BN, admin, state, save, log, send, sendExpectFail, ata, ataIx, WSOL, SCUSDC, TOKEN_PROGRAM_ID: TP, TOKEN_2022_PROGRAM_ID: T22 } = L;
const step = process.argv[2] || "all";
const A = L.program(admin);
const CONFIG_INDEX = 0, TICK_SPACING = 60, TRADE_FEE = 2500, PROTOCOL_FEE = 120000, FUND_FEE = 40000; // 0.25% fee; 12% / 4% of it to protocol / fund
const PRICE = new Decimal(150); // scUSDC per SOL
const cfgKey = L.ammConfigPda(CONFIG_INDEX);
const [m0, m1] = Buffer.compare(WSOL.toBuffer(), SCUSDC.toBuffer()) < 0 ? [WSOL, SCUSDC] : [SCUSDC, WSOL];
if (!m0.equals(WSOL)) throw new Error("this script assumes WSOL is token 0");
const pool = L.poolPda(cfgKey, m0, m1), v0 = L.vaultPda(pool, m0), v1 = L.vaultPda(pool, m1), obs = L.observationPda(pool), ext = L.bitmapExtPda(pool);
Object.assign(state, { program: L.PROGRAM.toBase58(), ammConfig: cfgKey.toBase58(), pool: pool.toBase58(), token0Mint: m0.toBase58(), token1Mint: m1.toBase58(),
  token0Vault: v0.toBase58(), token1Vault: v1.toBase58(), observation: obs.toBase58(), tickArrayBitmapExtension: ext.toBase58(), tickSpacing: TICK_SPACING });
state.tickArrays ||= []; save();
const fmt = (raw, mint) => (Number(raw) / (mint.equals(WSOL) ? 1e9 : 1e6)).toString();
const poolTick = async () => (await A.account.poolState.fetch(pool)).tickCurrent;
const markArrays = (...ticks) => { for (const t of ticks) { const s = L.arrayStart(t, TICK_SPACING); if (!state.tickArrays.includes(s)) state.tickArrays.push(s); } state.tickArrays.sort((a, b) => a - b); save(); };
// Every initialized tick array of the pool, read from chain (positions opened elsewhere, e.g. in the app, add arrays too).
const swapRemaining = async (zeroForOne, cur) => {
  const s = L.arrayStart(cur, TICK_SPACING);
  const all = (await A.account.tickArrayState.all([{ memcmp: { offset: 8, bytes: pool.toBase58() } }])).filter((a) => a.account.initializedTickCount > 0).map((a) => a.account.startTickIndex);
  const arr = zeroForOne ? all.filter((x) => x <= s).sort((a, b) => b - a) : all.filter((x) => x >= s).sort((a, b) => a - b);
  return [ext, ...arr.map((x) => L.tickArrayPda(pool, x))].map((pubkey) => ({ pubkey, isWritable: true, isSigner: false }));
};
const swapIx = async (P, payer, solIn, amount, threshold, isBaseInput, limitTick) => {
  const cur = await poolTick(); const zeroForOne = solIn; // SOL is token 0
  const [inM, outM] = solIn ? [m0, m1] : [m1, m0];
  const limit = limitTick !== undefined ? L.sqrtAtTick(limitTick) : new BN(0);
  return P.methods.swapV2(new BN(String(amount)), new BN(String(threshold)), limit, isBaseInput).accountsPartial({ payer, ammConfig: cfgKey, poolState: pool,
    inputTokenAccount: ata(payer, inM), outputTokenAccount: ata(payer, outM), inputVault: L.vaultPda(pool, inM), outputVault: L.vaultPda(pool, outM),
    observationState: obs, inputVaultMint: inM, outputVaultMint: outM }).remainingAccounts(await swapRemaining(zeroForOne, cur)).instruction();
};
const posAccts = (owner, nftMint, lo, hi) => ({ poolState: pool, protocolPosition: L.protocolPositionPda(pool, lo, hi), personalPosition: L.personalPositionPda(nftMint),
  tickArrayLower: L.tickArrayPda(pool, L.arrayStart(lo, TICK_SPACING)), tickArrayUpper: L.tickArrayPda(pool, L.arrayStart(hi, TICK_SPACING)),
  tokenVault0: v0, tokenVault1: v1, vault0Mint: m0, vault1Mint: m1 });
async function openPosition(label, P, kp, lo, hi, solBase, usdcMax) {
  const me = kp.publicKey, nft = Keypair.generate();
  const ix = await P.methods.openPositionWithToken22Nft(lo, hi, L.arrayStart(lo, TICK_SPACING), L.arrayStart(hi, TICK_SPACING), new BN(0), new BN(String(solBase)), new BN(String(usdcMax)), false, true)
    .accountsPartial({ payer: me, positionNftOwner: me, positionNftMint: nft.publicKey, positionNftAccount: ata(me, nft.publicKey, T22), tokenAccount0: ata(me, m0), tokenAccount1: ata(me, m1), ...posAccts(me, nft.publicKey, lo, hi) }).instruction();
  const s0 = await L.bal(ata(me, m0)), s1 = await L.bal(ata(me, m1));
  await send(label, [ix], [kp, nft]); markArrays(lo, hi);
  const p = await P.account.personalPositionState.fetch(L.personalPositionPda(nft.publicKey));
  const d0 = s0 - (await L.bal(ata(me, m0))), d1 = s1 - (await L.bal(ata(me, m1)));
  log({ label: "position opened", nftMint: nft.publicKey.toBase58(), tickLower: lo, tickUpper: hi, liquidity: p.liquidity.toString(), sol_in: fmt(d0, m0), scusdc_in: fmt(d1, m1), ok: d0 === BigInt(solBase) });
  return nft.publicKey;
}
const lpIxAccts = (me, nft, lo, hi) => ({ nftOwner: me, nftAccount: ata(me, nft, T22), ...posAccts(me, nft, lo, hi) });

// ---------- bootstrap ----------
const cur0 = SqrtPriceMath.getTickFromPrice(PRICE, 9, 6);
const r = (t) => Math.round(t / TICK_SPACING) * TICK_SPACING;
if (["all", "bootstrap"].includes(step)) {
  if (!(await L.conn.getAccountInfo(cfgKey)))
    await send(`create_amm_config index ${CONFIG_INDEX}: tick spacing ${TICK_SPACING}, trade fee 0.25%, protocol 12% / fund 4% of it`,
      [await A.methods.createAmmConfig(CONFIG_INDEX, TICK_SPACING, TRADE_FEE, PROTOCOL_FEE, FUND_FEE).accountsPartial({ owner: admin.publicKey, ammConfig: cfgKey }).instruction()], [admin]);
  if (!(await L.conn.getAccountInfo(pool))) {
    const creator = L.keyFile("pool-creator"), c = creator.publicKey; const C = L.program(creator);
    const want = 10.6 * LAMPORTS_PER_SOL, has = await L.conn.getBalance(c);
    const pre = [ataIx(admin.publicKey, c, SCUSDC), createMintToInstruction(SCUSDC, ata(c, SCUSDC), admin.publicKey, 5000n * 1_000_000n)];
    if (has < want) pre.push(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: c, lamports: Math.ceil(want - has) }));
    await send("Fund the pool-creator identity: 10.6 SOL + 5,000 scUSDC minted to it", pre, [admin]);
    const sqrt = SqrtPriceMath.priceToSqrtPriceX64(PRICE, 9, 6);
    await send(`create_pool: SOL/scUSDC at 150 scUSDC per SOL (sqrt_price_x64 ${sqrt.toString()}, tick ${cur0})`,
      [await C.methods.createPool(sqrt, new BN(0)).accountsPartial({ poolCreator: c, ammConfig: cfgKey, poolState: pool, tokenMint0: m0, tokenMint1: m1,
        tokenVault0: v0, tokenVault1: v1, observationState: obs, tickArrayBitmap: ext, tokenProgram0: TP, tokenProgram1: TP }).instruction()], [creator]);
    state.poolCreator = c.toBase58(); save();
    await send("pool-creator wraps 10 SOL", L.wrapIxs(c, 10 * LAMPORTS_PER_SOL), [creator]);
    const lo = r(cur0 - 5100), hi = r(cur0 + 4800);
    state.seedPosition = { lo, hi, nft: (await openPosition(`pool-creator opens the seed position: ticks ${lo}..${hi} (≈${SqrtPriceMath.sqrtPriceX64ToPrice(L.sqrtAtTick(lo), 9, 6).toFixed(2)}–${SqrtPriceMath.sqrtPriceX64ToPrice(L.sqrtAtTick(hi), 9, 6).toFixed(2)} scUSDC/SOL), 10 SOL base`, C, creator, lo, hi, 10n * 1_000_000_000n, 5000n * 1_000_000n)).toBase58() }; save();
  }
  const p = await A.account.poolState.fetch(pool);
  log({ label: "pool state", pool: pool.toBase58(), tickCurrent: p.tickCurrent, price: SqrtPriceMath.sqrtPriceX64ToPrice(p.sqrtPriceX64, 9, 6).toFixed(4), liquidity: p.liquidity.toString(), vault0: fmt(await L.bal(v0), m0), vault1: fmt(await L.bal(v1), m1) });
}

// ---------- student: narrow position, swaps both ways, add, collect fees, remove half ----------
const student = L.keyFile("student-1"), S = L.program(student), me = student.publicKey;
if (["all", "student"].includes(step)) {
  const need = 2.5 * LAMPORTS_PER_SOL, have = await L.conn.getBalance(me);
  const pre = [ataIx(admin.publicKey, me, SCUSDC), createMintToInstruction(SCUSDC, ata(me, SCUSDC), admin.publicKey, 500n * 1_000_000n)];
  if (have < need) pre.push(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: me, lamports: Math.ceil(need - have) }));
  await send("Fund practice identity student-1: SOL top-up to 2.5 + 500 scUSDC", pre, [admin]);
  await send("student-1 wraps 1.5 SOL", L.wrapIxs(me, 1.5 * LAMPORTS_PER_SOL), [student]);
  const cur = await poolTick(); const lo = r(cur - 900), hi = r(cur + 900);
  const nft = await openPosition(`student-1 opens a narrow position: ticks ${lo}..${hi} (≈±9%), 0.5 SOL base, Token-2022 position NFT`, S, student, lo, hi, 500_000_000n, 200n * 1_000_000n);
  state.studentPosition = { lo, hi, nft: nft.toBase58() }; save();
  // exact-in swap SOL -> scUSDC, quoted by simulation
  const amt = 200_000_000n; let ix = await swapIx(S, me, true, amt, 0, true);
  const before = await L.bal(ata(me, m1)); const q = (await L.simulateTokenBalance([ix], [student], ata(me, m1))) - before; const min = (q * 99n) / 100n;
  await send(`student-1 swap_v2 exact-in 0.2 SOL -> scUSDC (simulated quote ${fmt(q, m1)}, min ${fmt(min, m1)})`, [await swapIx(S, me, true, amt, min, true)], [student]);
  let got = (await L.bal(ata(me, m1))) - before; log({ label: "check exact-in", quote: q, received: got, ok: got === q });
  // exact-out swap: exactly 0.1 SOL out
  const want = 100_000_000n; const w0 = await L.bal(ata(me, m0)); const u0 = await L.bal(ata(me, m1));
  ix = await swapIx(S, me, false, want, 50n * 1_000_000n, false);
  const qIn = u0 - (await L.simulateTokenBalance([ix], [student], ata(me, m1))); const maxIn = (qIn * 101n) / 100n;
  await send(`student-1 swap_v2 exact-out: exactly 0.1 SOL out (simulated cost ${fmt(qIn, m1)} scUSDC, max ${fmt(maxIn, m1)})`, [await swapIx(S, me, false, want, maxIn, false)], [student]);
  got = (await L.bal(ata(me, m0))) - w0; log({ label: "check exact-out", wanted: want, received: got, paid: u0 - (await L.bal(ata(me, m1))), ok: got === want });
  // increase liquidity by 0.2 SOL base
  await send("student-1 increase_liquidity_v2: +0.2 SOL base at the pool ratio", [await S.methods.increaseLiquidityV2(new BN(0), new BN(200_000_000), new BN(100_000_000), true).accountsPartial({ ...lpIxAccts(me, nft, lo, hi), tokenAccount0: ata(me, m0), tokenAccount1: ata(me, m1) }).instruction()], [student]);
  // collect fees: decrease 0 liquidity
  const f0 = await L.bal(ata(me, m0)), f1 = await L.bal(ata(me, m1));
  const decIx = async (liq) => S.methods.decreaseLiquidityV2(new BN(String(liq)), new BN(0), new BN(0)).accountsPartial({ ...lpIxAccts(me, nft, lo, hi), recipientTokenAccount0: ata(me, m0), recipientTokenAccount1: ata(me, m1) }).instruction();
  await send("student-1 decrease_liquidity_v2 with liquidity 0: collect the position's swap fees", [await decIx(0)], [student]);
  log({ label: "fees collected", sol: fmt((await L.bal(ata(me, m0))) - f0, m0), scusdc: fmt((await L.bal(ata(me, m1))) - f1, m1) });
  const p = await S.account.personalPositionState.fetch(L.personalPositionPda(nft)); const half = BigInt(p.liquidity.toString()) / 2n;
  await send(`student-1 decrease_liquidity_v2: remove half (${half} of ${p.liquidity.toString()} liquidity)`, [await decIx(half)], [student]);
  const p2 = await S.account.personalPositionState.fetch(L.personalPositionPda(nft)); log({ label: "check decrease", liquidity_left: p2.liquidity.toString(), ok: BigInt(p2.liquidity.toString()) === BigInt(p.liquidity.toString()) - half });
}

// ---------- limit order: sell SOL above the market, a trader's swap crosses it, settle + close ----------
if (["all", "limit"].includes(step)) {
  const cur = await poolTick(); const tick = (Math.floor(cur / TICK_SPACING) + 2) * TICK_SPACING; // strictly above the current tick
  const nonceKey = L.limitNoncePda(me, 0); let nonce = 0n;
  try { nonce = BigInt((await S.account.limitOrderNonce.fetch(nonceKey)).orderNonce.toString()); } catch {}
  const order = L.limitOrderPda(me, nonceKey, nonce), ta = L.tickArrayPda(pool, L.arrayStart(tick, TICK_SPACING));
  const amt = 300_000_000n;
  await send(`student-1 open_limit_order: sell 0.3 SOL at tick ${tick} (≈${SqrtPriceMath.sqrtPriceX64ToPrice(L.sqrtAtTick(tick), 9, 6).toFixed(3)} scUSDC/SOL; pool at tick ${cur})`, [...L.wrapIxs(me, Number(amt)),
    await S.methods.openLimitOrder(0, true, tick, new BN(String(amt))).accountsPartial({ payer: me, poolState: pool, tickArray: ta, limitOrderNonce: nonceKey, limitOrder: order,
      inputTokenAccount: ata(me, m0), outputTokenAccount: ata(me, m1), inputVault: v0, outputVault: v1, inputVaultMint: m0, outputVaultMint: m1, inputTokenProgram: TP })
      .remainingAccounts([{ pubkey: ext, isWritable: true, isSigner: false }]).instruction()], [student]);
  markArrays(tick); state.limitOrder = { order: order.toBase58(), tick }; save();
  const trader = L.keyFile("trader-1"), T = L.program(trader), t = trader.publicKey;
  const pre = [ataIx(admin.publicKey, t, SCUSDC), ataIx(admin.publicKey, t, WSOL), createMintToInstruction(SCUSDC, ata(t, SCUSDC), admin.publicKey, 3000n * 1_000_000n)];
  if ((await L.conn.getBalance(t)) < 0.1 * LAMPORTS_PER_SOL) pre.push(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: t, lamports: 0.2 * LAMPORTS_PER_SOL }));
  await send("Fund practice identity trader-1: 0.2 SOL + 3,000 scUSDC", pre, [admin]);
  const ts0 = await L.bal(ata(t, m0)), tu0 = await L.bal(ata(t, m1));
  await send(`trader-1 swap_v2 buys SOL with up to 3,000 scUSDC, sqrt_price_limit at tick ${tick + 30} (just past the order)`, [await swapIx(T, t, false, 3000n * 1_000_000n, 0, true, tick + 30)], [trader]);
  log({ label: "trader swap result", sol_out: fmt((await L.bal(ata(t, m0))) - ts0, m0), scusdc_in: fmt(tu0 - (await L.bal(ata(t, m1))), m1), tickCurrent: await poolTick() });
  const lo = await S.account.limitOrderState.fetch(order); log({ label: "limit order after the cross", order: order.toBase58(), state: JSON.parse(JSON.stringify(lo)) });
  const u1 = await L.bal(ata(me, m1));
  await send("student-1 settle_limit_order: claim the scUSDC the filled order earned", [await S.methods.settleLimitOrder().accountsPartial({ signer: me, poolState: pool, tickArray: ta, limitOrder: order,
    outputTokenAccount: ata(me, m1), outputVault: v1, outputVaultMint: m1, outputTokenProgram: TP }).instruction()], [student]);
  const earned = (await L.bal(ata(me, m1))) - u1; log({ label: "check settle", scusdc_received: fmt(earned, m1), implied_price: (Number(earned) / 1e6 / 0.3).toFixed(4), ok: earned > 0n });
  await send("student-1 close_limit_order: rent back to the owner", [await S.methods.closeLimitOrder().accountsPartial({ signer: me, rentReceiver: me, limitOrder: order }).instruction()], [student]);
}

// ---------- negative cases ----------
if (["all", "negative"].includes(step)) {
  const amt = 10_000_000n; const ix = await swapIx(S, me, true, amt, 0, true);
  const before = await L.bal(ata(me, m1)); const q = (await L.simulateTokenBalance([ix], [student], ata(me, m1))) - before;
  await sendExpectFail(`Rejected: swap 0.01 SOL with other_amount_threshold 50% above the simulated quote (${fmt(q, m1)})`, [await swapIx(S, me, true, amt, (q * 3n) / 2n, true)], [student]);
  await sendExpectFail("Rejected: student-1 tries create_amm_config (only the admin key may)", [await S.methods.createAmmConfig(7, 10, 100, 0, 0).accountsPartial({ owner: me, ammConfig: L.ammConfigPda(7) }).instruction()], [student]);
  const { nft } = state.studentPosition; const n = new L.anchor.web3.PublicKey(nft);
  await sendExpectFail("Rejected: close_position while the position still holds liquidity", [await S.methods.closePosition().accountsPartial({ nftOwner: me, positionNftMint: n, positionNftAccount: ata(me, n, T22), personalPosition: L.personalPositionPda(n), tokenProgram: T22 })
    .remainingAccounts([{ pubkey: pool, isWritable: false, isSigner: false }]).instruction()], [student]);
}
// ---------- close the student position ----------
if (["all", "close"].includes(step)) {
  const { nft, lo, hi } = state.studentPosition; const n = new L.anchor.web3.PublicKey(nft);
  const p = await S.account.personalPositionState.fetch(L.personalPositionPda(n));
  await send(`student-1 decrease_liquidity_v2: remove the remaining ${p.liquidity.toString()} liquidity`, [await S.methods.decreaseLiquidityV2(p.liquidity, new BN(0), new BN(0)).accountsPartial({ ...lpIxAccts(me, n, lo, hi), recipientTokenAccount0: ata(me, m0), recipientTokenAccount1: ata(me, m1) }).instruction()], [student]);
  await send("student-1 close_position: burn the Token-2022 position NFT, rent back", [await S.methods.closePosition().accountsPartial({ nftOwner: me, positionNftMint: n, positionNftAccount: ata(me, n, T22), personalPosition: L.personalPositionPda(n), tokenProgram: T22 })
    .remainingAccounts([{ pubkey: pool, isWritable: false, isSigner: false }]).instruction()], [student]);
}
// ---------- protocol fees ----------
if (["all", "fees"].includes(step)) {
  const p = await A.account.poolState.fetch(pool);
  log({ label: "accrued protocol / fund fees", protocol0: p.protocolFeesToken0.toString(), protocol1: p.protocolFeesToken1.toString(), fund0: p.fundFeesToken0.toString(), fund1: p.fundFeesToken1.toString() });
  await send("collect_protocol_fee by the admin", [ataIx(admin.publicKey, admin.publicKey, m0), ataIx(admin.publicKey, admin.publicKey, m1),
    await A.methods.collectProtocolFee(new BN("18446744073709551615"), new BN("18446744073709551615")).accountsPartial({ owner: admin.publicKey, poolState: pool, ammConfig: cfgKey,
      tokenVault0: v0, tokenVault1: v1, vault0Mint: m0, vault1Mint: m1, recipientTokenAccount0: ata(admin.publicKey, m0), recipientTokenAccount1: ata(admin.publicKey, m1) }).instruction()], [admin]);
  const p2 = await A.account.poolState.fetch(pool);
  log({ label: "pool after the run", tickCurrent: p2.tickCurrent, price: SqrtPriceMath.sqrtPriceX64ToPrice(p2.sqrtPriceX64, 9, 6).toFixed(4), liquidity: p2.liquidity.toString(), vault0: fmt(await L.bal(v0), m0), vault1: fmt(await L.bal(v1), m1) });
}
// ---------- helpers for the browser click-through ----------
if (step === "fund-ui") {
  const t = L.keyFile("ui-tester").publicKey; const have = await L.conn.getBalance(t);
  if (have < 0.4 * LAMPORTS_PER_SOL) await send("Fund the UI tester with 0.5 SOL", [SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: t, lamports: Math.ceil(0.5 * LAMPORTS_PER_SOL - have) })], [admin]);
  console.log(JSON.stringify({ uiTester: t.toBase58() }));
}
if (step === "cross") { // trader-1 buys SOL up to just past the given tick, so a sell order resting there fills
  const tick = Number(process.argv[3]); const trader = L.keyFile("trader-1"), T = L.program(trader), t = trader.publicKey;
  await send(`trader-1 swap_v2 buys SOL up to tick ${tick + 30}, crossing the UI tester's limit order at tick ${tick}`, [await swapIx(T, t, false, 1000n * 1_000_000n, 0, true, tick + 30)], [trader]);
}
