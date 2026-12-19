"use strict";

const MAINNET_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const $ = id => document.getElementById(id);
const say = text => {
  $("status").textContent = text;
  if (text) $("status").scrollIntoView({ block: "nearest" });
};

let pending = null; // the plan shown on the review card
let busy = false;

const tw = () => window.tronWeb;
const me = () => tw().defaultAddress.base58;
const host = () => tw().fullNode.host;
const isMainnet = () => /^https?:\/\/api\.trongrid\.io/.test(host());

// Amounts are BigInt in the smallest unit, so no rounding errors.
function toUnits(text, decimals) {
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) throw new Error("Enter a valid amount.");
  const [whole, frac = ""] = text.split(".");
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimal places.`);
  return BigInt((whole || "0") + frac.padEnd(decimals, "0"));
}
function fromUnits(units, decimals) {
  const s = units.toString().padStart(decimals + 1, "0");
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return s.slice(0, s.length - decimals) + (frac ? "." + frac : "");
}
const trx = sun => fromUnits(sun, 6) + " TRX";

function recipient() {
  const to = $("to").value.trim();
  if (!tw().isAddress(to) || !to.startsWith("T")) throw new Error("Recipient address is not valid.");
  if (to === me()) throw new Error("Recipient is your own address.");
  return to;
}
function tokenAddress() {
  const address = isMainnet() ? MAINNET_USDT : $("token").value.trim();
  if (!tw().isAddress(address)) throw new Error("Enter a test token contract address.");
  return address;
}

async function read(contract, signature, params) {
  const r = await tw().transactionBuilder.triggerConstantContract(contract, signature, {}, params, me());
  if (!r.constant_result?.[0]) throw new Error("Could not read the token contract.");
  return BigInt("0x" + r.constant_result[0]);
}
async function tokenInfo() {
  const contract = tokenAddress();
  const balance = await read(contract, "balanceOf(address)", [{ type: "address", value: me() }]);
  const decimals = Number(await read(contract, "decimals()", []));
  return { contract, balance, decimals };
}
const trxBalance = async () => BigInt(await tw().trx.getBalance(me()));

// TRX that must stay behind to pay for a plain TRX transfer.
async function trxReserve(to) {
  const target = await tw().trx.getAccount(to);
  if (!target || !Object.keys(target).length) return 1_100_000n; // new account fee
  const r = await tw().trx.getAccountResources(me());
  const free = (r.freeNetLimit || 0) - (r.freeNetUsed || 0);
  const staked = (r.NetLimit || 0) - (r.NetUsed || 0);
  return free >= 300 || staked >= 300 ? 0n : 300_000n;
}

const transferParams = (to, units) => [
  { type: "address", value: to },
  { type: "uint256", value: units.toString() },
];

// Estimate the TRX burned by a token transfer. A failed transfer still costs TRX.
async function tokenFee(contract, to, units) {
  const sim = await tw().transactionBuilder.triggerConstantContract(
    contract, "transfer(address,uint256)", {}, transferParams(to, units), me());
  if (!sim.result?.result || !sim.energy_used || sim.transaction?.ret?.[0]?.ret === "FAILED") {
    throw new Error("The token transfer would fail. Nothing was sent.");
  }
  const chain = await tw().trx.getChainParameters();
  const price = chain.find(p => p.key === "getEnergyFee")?.value;
  if (!price) throw new Error("Could not read the energy price.");
  const r = await tw().trx.getAccountResources(me());
  const haveEnergy = Math.max(0, (r.EnergyLimit || 0) - (r.EnergyUsed || 0));
  const burn = BigInt(Math.max(0, sim.energy_used - haveEnergy)) * BigInt(price) + 400_000n; // + bandwidth
  let limit = BigInt(sim.energy_used) * BigInt(price) * 13n / 10n;
  if (limit < 30_000_000n) limit = 30_000_000n;
  return { burn, limit: Number(limit) };
}

async function planToken(to, units, info) {
  if (units <= 0n) throw new Error("Amount must be more than zero.");
  if (units > info.balance) throw new Error("Not enough USDT.");
  const fee = await tokenFee(info.contract, to, units);
  const have = await trxBalance();
  if (have < fee.burn) throw new Error(`You need about ${trx(fee.burn)} for the network fee, but have ${trx(have)}.`);
  return { asset: "USDT", units, decimals: info.decimals, contract: info.contract, ...fee };
}

async function planTrx(to, units) {
  if (units <= 0n) throw new Error("Amount must be more than the network fee.");
  const reserve = await trxReserve(to);
  const have = await trxBalance();
  if (units + reserve > have) {
    throw new Error(`Not enough TRX. You have ${trx(have)}` + (reserve ? `, and ${trx(reserve)} of it is needed for fees.` : "."));
  }
  return { asset: "TRX", units };
}

async function maxTrx(to) {
  const units = await trxBalance() - await trxReserve(to);
  return units > 0n ? units : 0n;
}

async function waitFor(txid) {
  for (let i = 0; i < 40; i++) {
    await new Promise(done => setTimeout(done, 3000));
    const info = await tw().trx.getTransactionInfo(txid);
    if (info?.blockNumber) {
      if (info.result === "FAILED" || (info.receipt?.result && info.receipt.result !== "SUCCESS")) {
        throw new Error("Transaction failed on chain: " + txid);
      }
      return;
    }
  }
  throw new Error("Not confirmed yet. Check this ID on Tronscan before retrying: " + txid);
}

async function signAndSend(step, to) {
  let tx;
  if (step.asset === "TRX") {
    tx = await tw().transactionBuilder.sendTrx(to, Number(step.units), me());
  } else {
    const built = await tw().transactionBuilder.triggerSmartContract(
      step.contract, "transfer(address,uint256)", { feeLimit: step.limit }, transferParams(to, step.units), me());
    if (!built.result?.result) throw new Error("Could not build the token transfer.");
    tx = built.transaction;
  }
  const signed = await tw().trx.sign(tx); // TronLink asks you to approve here
  const sent = await tw().trx.sendRawTransaction(signed);
  if (!sent.result) throw new Error("Network rejected the transaction: " + (sent.code || "unknown"));
  say(`${step.asset} sent, waiting for confirmation...\n${sent.txid}`);
  await waitFor(sent.txid);
  return sent.txid;
}

function showReview(plan) {
  pending = plan;
  const lines = plan.steps.map(s => s.asset === "TRX"
    ? (s.all ? "All remaining TRX after fees" : trx(s.units))
    : `${fromUnits(s.units, s.decimals)} USDT (network fee about ${trx(s.burn)})`);
  $("summary").textContent = "";
  for (const text of ["Network: " + (isMainnet() ? "MAINNET (real money)" : host()),
                      "To: " + plan.to, ...lines.map(l => "Send: " + l),
                      "Transfers cannot be reversed."]) {
    const p = document.createElement("p");
    p.textContent = text;
    $("summary").append(p);
  }
  $("last").value = "";
  $("sendBtn").disabled = true;
  $("review").hidden = false;
  say("");
  $("review").scrollIntoView({ block: "nearest" });
}

function reset() {
  pending = null;
  $("review").hidden = true;
}

// Runs one action at a time and shows any error.
async function run(action) {
  if (busy) return;
  busy = true;
  say("Working...");
  try { await action(); }
  catch (e) { say(e?.message || String(e)); }
  finally { busy = false; }
}

async function refresh() {
  $("tokenRow").hidden = isMainnet();
  let text = `${me()}\n${isMainnet() ? "Mainnet" : "Testnet: " + host()}\nTRX: ${fromUnits(await trxBalance(), 6)}`;
  try {
    const t = await tokenInfo();
    text += `\nUSDT: ${fromUnits(t.balance, t.decimals)}`;
  } catch { text += "\nUSDT: unavailable"; }
  $("account").style.whiteSpace = "pre-line";
  $("account").textContent = text;
}

$("connect").onclick = () => run(async () => {
  if (!window.tronLink && !window.tronWeb) throw new Error("TronLink was not found. Install it, then reload.");
  if (window.tronLink) await window.tronLink.request({ method: "tron_requestAccounts" });
  if (!tw()?.defaultAddress?.base58) throw new Error("Unlock TronLink and approve the connection.");
  await showApp();
});

async function showApp() {
  $("connect").hidden = true;
  $("connectTrust").hidden = true;
  $("app").hidden = false;
  say("");
  await refresh();
}

for (const key of ["1","2","3","4","5","6","7","8","9",".","0","⌫"]) {
  const b = document.createElement("button");
  b.textContent = key;
  b.onclick = () => {
    const a = $("amount");
    if (key === "⌫") a.value = a.value.slice(0, -1);
    else if (key !== "." || !a.value.includes(".")) a.value += key;
    reset();
  };
  $("keys").append(b);
}

for (const id of ["to", "amount", "asset", "token"]) $(id).addEventListener("input", reset);

$("reviewBtn").onclick = () => run(async () => {
  reset();
  const to = recipient();
  const from = me(), node = host();
  const steps = [];
  if (isMainnet() || $("token").value.trim()) {
    const t = await tokenInfo();
    if (t.balance > 0n) steps.push(await planToken(to, t.balance, t));
  }
  // The TRX amount is worked out after the USDT fee has been paid.
  if (steps.length || await maxTrx(to) > 0n) steps.push({ asset: "TRX", all: true });
  if (!steps.length) throw new Error("Nothing to sweep.");
  showReview({ to, from, node, steps });
});

$("last").oninput = () => { $("sendBtn").disabled = !pending || $("last").value !== pending.to.slice(-6); };
$("cancelBtn").onclick = () => { if (!busy) reset(); };

$("sendBtn").onclick = () => run(async () => {
  const plan = pending;
  if (!plan) return;
  reset();
  const done = [];
  try {
    for (const step of plan.steps) {
      if (me() !== plan.from || host() !== plan.node) throw new Error("Wallet or network changed. Review again.");
      if (step.all) {
        step.units = await maxTrx(plan.to);
        if (step.units <= 0n) break; // fees used up the TRX
      }
      say(`Approve the ${step.asset} transfer in TronLink...`);
      done.push(`${step.asset}: ${await signAndSend(step, plan.to)}`);
    }
    say("Confirmed.\n" + done.join("\n"));
  } catch (e) {
    throw new Error([e?.message || String(e), ...(done.length ? ["Already sent:", ...done] : [])].join("\n"));
  } finally {
    await refresh();
  }
});

// Reload if the wallet's account or network changes.
window.addEventListener("message", e => {
  const action = e.source === window && e.data?.message?.action;
  if ((action === "setAccount" || action === "setNode") && !$("app").hidden && !busy) {
    reset();
    refresh().catch(err => say(err.message));
  }
});

// Remember the recipient on this device only.
$("to").value = localStorage.getItem("recipient") || "";
$("to").addEventListener("change", () => localStorage.setItem("recipient", $("to").value.trim()));
