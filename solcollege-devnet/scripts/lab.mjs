// Shared helpers for the Sol.College Devnet Raydium CLMM lab. Never prints keys or the RPC URL.
import fs from "node:fs";
import os from "node:os";
import * as anchor from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, NATIVE_MINT, getAccount, AccountLayout } from "@solana/spl-token";
import { TickUtils, SqrtPriceMath } from "@raydium-io/raydium-sdk-v2";

export const IDL = JSON.parse(fs.readFileSync(new URL("../idl.json", import.meta.url)));
export const PROGRAM = new PublicKey(IDL.address);
export const SCUSDC = new PublicKey("8i2keWjdoHm1ZHzSqkrSXUHxRW1nxmhQZEitnmBAz5hb"); // Sol.College practice quote token (shared with the Orca/Raydium CPMM labs)
export const WSOL = NATIVE_MINT;
export { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, anchor };
export const BN = anchor.BN;

const cfg = fs.readFileSync(os.homedir() + "/.config/solana/cli/config.yml", "utf8");
const RPC_URL = process.env.RPC_URL || cfg.match(/json_rpc_url:\s*"?([^"\n]+)"?/)[1];
export const conn = new Connection(RPC_URL, "confirmed");
const loadKp = (p) => Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(p))));
export const admin = loadKp(os.homedir() + "/.config/solana/id.json");
const KEYDIR = process.env.KEYDIR || os.homedir() + "/.config/solcollege-clmm";
export function keyFile(name) {
  const p = `${KEYDIR}/${name}.json`;
  if (!fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return loadKp(p);
}
const walletOf = (kp) => ({ publicKey: kp.publicKey, payer: kp,
  signTransaction: async (t) => { t.partialSign(kp); return t; }, signAllTransactions: async (ts) => ts.map((t) => (t.partialSign(kp), t)) });
export const program = (kp) => new anchor.Program(IDL, new anchor.AnchorProvider(conn, walletOf(kp), { commitment: "confirmed" }));

const STATE = new URL("./state.json", import.meta.url);
export const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : {};
export const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1) + "\n");
fs.mkdirSync(new URL("./logs/", import.meta.url), { recursive: true });
const LOG = new URL(`./logs/raydium-clmm-${new Date().toISOString().slice(0, 10)}.jsonl`, import.meta.url);
const J = (k, v) => (typeof v === "bigint" ? String(v) : v?.constructor?.name === "BN" ? v.toString() : v);
export const log = (o) => { const r = { t: new Date().toISOString(), ...o }; fs.appendFileSync(LOG, JSON.stringify(r, J) + "\n"); console.log(JSON.stringify(r, J)); };

const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const u16be = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const i32be = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
export const ammConfigPda = (i) => pda([Buffer.from("amm_config"), u16be(i)]);
export const poolPda = (cfgKey, m0, m1) => pda([Buffer.from("pool"), cfgKey.toBuffer(), m0.toBuffer(), m1.toBuffer()]);
export const vaultPda = (pool, mint) => pda([Buffer.from("pool_vault"), pool.toBuffer(), mint.toBuffer()]);
export const observationPda = (pool) => pda([Buffer.from("observation"), pool.toBuffer()]);
export const bitmapExtPda = (pool) => pda([Buffer.from("pool_tick_array_bitmap_extension"), pool.toBuffer()]);
export const tickArrayPda = (pool, start) => pda([Buffer.from("tick_array"), pool.toBuffer(), i32be(start)]);
export const protocolPositionPda = (pool, lo, hi) => pda([Buffer.from("protocol_position"), pool.toBuffer(), i32be(lo), i32be(hi)]);
export const personalPositionPda = (nftMint) => pda([Buffer.from("position"), nftMint.toBuffer()]);
export const limitNoncePda = (owner, idx) => pda([owner.toBuffer(), Buffer.from([idx])]);
export const limitOrderPda = (owner, noncePda, nonce) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(nonce)); return pda([owner.toBuffer(), noncePda.toBuffer(), b]); };
export const TICKS_PER_ARRAY = 60;
export const arrayStart = (tick, spacing) => Math.floor(tick / (spacing * TICKS_PER_ARRAY)) * spacing * TICKS_PER_ARRAY;
export const sqrtAtTick = (t) => SqrtPriceMath.getSqrtPriceX64FromTick(t);
export const ata = (owner, mint, tp = TOKEN_PROGRAM_ID) => getAssociatedTokenAddressSync(mint, owner, true, tp);
export const ataIx = (payer, owner, mint, tp = TOKEN_PROGRAM_ID) => createAssociatedTokenAccountIdempotentInstruction(payer, ata(owner, mint, tp), owner, mint, tp);
export const wrapIxs = (owner, lamports) => [ataIx(owner, owner, WSOL), SystemProgram.transfer({ fromPubkey: owner, toPubkey: ata(owner, WSOL), lamports }), createSyncNativeInstruction(ata(owner, WSOL))];
export const bal = async (acc) => { try { return (await getAccount(conn, acc)).amount; } catch { return 0n; } };
export { TickUtils };

const CU = (n) => [ComputeBudgetProgram.setComputeUnitLimit({ units: n }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 })];
export async function send(label, ixs, signers, extra = {}) {
  const tx = new Transaction().add(...CU(600_000), ...ixs);
  for (let attempt = 0; ; attempt++) {
    try {
      const sig = await anchor.web3.sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
      log({ label, ok: true, sig, ...extra }); return sig;
    } catch (e) {
      if (attempt < 2 && /blockhash|expired|timed out|429|fetch failed|TLS/i.test(String(e))) continue;
      log({ label, ok: false, err: String(e).slice(0, 400), logs: (e.logs || e.transactionLogs || []).slice(-6) }); throw e;
    }
  }
}
// Quote by simulation: run the exact transaction against the current cluster state and read the account's post balance.
export async function simulateTokenBalance(ixs, signers, account) {
  const tx = new Transaction().add(...CU(600_000), ...ixs);
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const r = await conn.simulateTransaction(tx, undefined, [account]);
  if (r.value.err) throw new Error("simulation failed: " + JSON.stringify(r.value.err) + " " + (r.value.logs || []).slice(-3).join(" | "));
  return AccountLayout.decode(Buffer.from(r.value.accounts[0].data[0], "base64")).amount;
}
// Negative case: skip preflight so the rejection lands on chain with its error and signature.
export async function sendExpectFail(label, ixs, signers) {
  const tx = new Transaction().add(...CU(400_000), ...ixs);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed").catch(() => {});
  let t; for (let i = 0; i < 20 && !t; i++) { t = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }); if (!t) await new Promise((r) => setTimeout(r, 1500)); }
  const logs = (t?.meta?.logMessages || []).filter((l) => /Error|failed/.test(l)).slice(0, 2);
  const rejected = !!t?.meta?.err;
  log({ label, ok: rejected, expected_failure: true, sig, err: t?.meta?.err, logs });
  if (!rejected) throw new Error("expected rejection did not happen: " + label);
  return sig;
}
