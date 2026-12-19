import { TronWeb } from "tronweb";
import { WalletConnectWallet } from "@tronweb3/walletconnect-tron";

const button = document.getElementById("connectTrust");
const status = document.getElementById("status");
let wallet;

// Presents a WalletConnect session to the page the same way TronLink does.
function makeTronWeb(address) {
  const web = new TronWeb({ fullHost: "https://api.trongrid.io" });
  web.setAddress(address);
  web.trx.sign = async tx => {
    const reply = await wallet.signTransaction(tx);
    const signed = reply?.transaction || reply;
    if (signed?.txID && signed.txID !== tx.txID) throw new Error("The wallet returned a different transaction.");
    return { ...tx, signature: signed?.signature };
  };
  const broadcast = web.trx.sendRawTransaction.bind(web.trx);
  web.trx.sendRawTransaction = async signed => {
    // Trust Wallet may have broadcast it already. The page still confirms it on chain.
    if (!signed.signature) return { result: true, txid: signed.txID };
    const sent = await broadcast(signed);
    return sent.code === "DUP_TRANSACTION_ERROR" ? { result: true, txid: signed.txID } : sent;
  };
  return web;
}

button.onclick = async () => {
  button.disabled = true;
  status.textContent = "Opening Trust Wallet...";
  try {
    wallet ||= new WalletConnectWallet({
      network: "tron:0x2b6653dc", // mainnet
      options: {
        projectId: "8a8b89700d5a54bd2c4d39859c61ead4",
        metadata: { name: "TRON Send", description: "Send from your own wallet", url: location.origin, icons: [] },
      },
      enableAnalytics: false,
    });
    const { address } = await wallet.connect();
    wallet.on("disconnect", () => location.reload());
    window.tronWeb = makeTronWeb(address);
    await window.showApp();
  } catch (e) {
    status.textContent = e?.message || String(e);
  } finally {
    button.disabled = false;
  }
};
