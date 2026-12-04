/*
 * PharmaTrace frontend logic.
 *
 * Two kinds of access:
 *   - Read-only, no wallet needed: the page talks to the chain's RPC directly
 *     (from config.js) to verify batches, list batches and show activity.
 *     This is how a consumer checks a package.
 *   - Writes through MetaMask: register, ship, receive, dispense, recall and
 *     role management. The page shows only the forms the wallet's role allows.
 *
 * Before every write, the page simulates the call against the chain. If the
 * contract would reject it, the user sees a plain-English reason and MetaMask
 * never opens. This also works around MetaMask hiding revert reasons.
 */

// ---------------------------------------------------------------------------
// Configuration and state
// ---------------------------------------------------------------------------

const CONFIG = window.PHARMATRACE_CONFIG;
const NETWORK = CONFIG.networks[CONFIG.activeNetwork];

// These must match the enums in contracts/IPharmaTrace.sol.
const ROLE_NAMES = ["None", "Manufacturer", "Distributor", "Pharmacy"];
const STATUS_NAMES = ["None", "Registered", "InTransit", "Received", "Dispensed", "Recalled"];
const STATUS_LABELS = ["Unknown", "Registered", "In transit", "Received", "Dispensed", "Recalled"];

const POLL_MS = 4000; // how often to check for new contract events
const MAX_BATCH_ROWS = 50;
const MAX_ACTIVITY_ROWS = 25;

let abi;             // loaded from abi/PharmaTrace.json
let iface;           // ethers.Interface, used to decode errors and events
let readContract;    // bound to the RPC in config.js, no wallet needed
let writeContract;   // bound to the MetaMask signer once connected
let account = null;  // connected wallet address
let accountRole = 0; // Role enum value of the connected wallet
let isAdmin = false;

const roleCache = new Map();      // address -> role number, for labels
const batchIdByKey = new Map();   // keccak256(batchId) -> batchId, for events
const blockTimeCache = new Map(); // block number -> timestamp
let lastLogBlock = null;
const activity = [];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const val = (id) => $(id).value.trim();
const shortAddr = (a) => (a && a !== ethers.ZeroAddress ? `${a.slice(0, 6)}...${a.slice(-4)}` : "none");
const sameAddr = (a, b) => a && b && a.toLowerCase() === b.toLowerCase();

/** Creates an element. Text is always set with textContent, never as HTML,
 *  because batch IDs, drug names and notes come from users. */
function el(tag, { text, className, title } = {}, children = []) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  if (title) node.title = title;
  for (const child of children) node.appendChild(child);
  return node;
}

/** "YYYY-MM-DD" from a date input, read as local midnight (not UTC), so the
 *  date shown later is the same one the user picked. */
function toUnix(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor(new Date(y, m - 1, d).getTime() / 1000);
}

function toInputDate(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const formatDate = (unix) => new Date(Number(unix) * 1000).toLocaleDateString();
const formatDateTime = (unix) => new Date(Number(unix) * 1000).toLocaleString();

function setStatus(message, kind = "info", txHash = null) {
  const status = $("txStatus");
  status.className = kind;
  status.textContent = message;
  if (txHash) {
    status.appendChild(document.createTextNode(" "));
    if (NETWORK.explorerTx) {
      const link = el("a", { text: "View transaction" });
      link.href = NETWORK.explorerTx + txHash;
      link.target = "_blank";
      link.rel = "noopener";
      status.appendChild(link);
    } else {
      status.appendChild(el("code", { text: `tx ${txHash}` }));
    }
  }
}

/** Role of an address, cached. Used to label wallets in the history. */
async function roleOf(address) {
  const key = address.toLowerCase();
  if (!roleCache.has(key)) roleCache.set(key, Number(await readContract.getRole(address)));
  return roleCache.get(key);
}

/** "Distributor 0x22d4...e32b", plus "(you)" for the connected wallet when
 *  `markYou` is set. The activity feed leaves it off, since it outlives account switches. */
async function labelOf(address, markYou = true) {
  if (!address || address === ethers.ZeroAddress) return "nobody";
  const role = await roleOf(address);
  const who = role === 0 ? "Wallet" : ROLE_NAMES[role];
  const you = markYou && sameAddr(address, account) ? " (you)" : "";
  return `${who} ${shortAddr(address)}${you}`;
}

// ---------------------------------------------------------------------------
// Turning contract errors into plain English
// ---------------------------------------------------------------------------

const INPUT_REASONS = {
  "zero address": "That address is the zero address, which nobody controls.",
  "use revokeRole": "To remove a role, use Revoke role instead.",
  "empty batchId": "Enter a batch ID.",
  "batchId too long": "Batch IDs can be at most 64 characters.",
  "empty drugName": "Enter a drug name.",
  "expiry before manufacture": "The expiry date must be after the manufacture date.",
  "already expired": "The expiry date has already passed.",
  "cannot ship to self": "You can't ship a batch to your own wallet.",
  "empty reason": "Give a reason for the recall.",
  "index out of range": "That batch number doesn't exist.",
};

const STATUS_HINTS = {
  Registered: "It hasn't been shipped yet.",
  InTransit: "It's in transit, waiting for the receiver to confirm delivery.",
  Received: "It has already been delivered.",
  Dispensed: "It has already been dispensed to patients.",
  Recalled: "It has been recalled by its manufacturer.",
};

/** Plain-English message for a decoded custom error. */
function describeContractError(parsed) {
  const a = parsed.args.map((x) => (typeof x === "bigint" ? Number(x) : x));
  switch (parsed.name) {
    case "NotAdmin":
      return "Only the admin can manage roles.";
    case "WrongRole": {
      const have = a[1] === 0 ? "has no role" : `is a ${ROLE_NAMES[a[1]]}`;
      return `This action needs the ${ROLE_NAMES[a[0]]} role, but your wallet ${have}.`;
    }
    case "BatchAlreadyExists":
      return `Batch "${a[0]}" is already registered. Use a new batch ID.`;
    case "BatchNotFound":
      return `There is no batch "${a[0]}". Check the ID.`;
    case "NotCustodian":
      return "Your wallet isn't holding this batch. If it was just shipped to you, confirm delivery first.";
    case "NotPendingReceiver":
      return "This batch wasn't shipped to your wallet, so you can't confirm its delivery.";
    case "NotManufacturer":
      return "Only the manufacturer that registered this batch can recall it.";
    case "InvalidStatus": {
      const name = STATUS_NAMES[a[0]];
      return `That can't be done right now. ${STATUS_HINTS[name] || ""}`.trim();
    }
    case "InvalidRoute": {
      if (a[0] === 3) return "Pharmacies dispense batches. They can't ship them onward.";
      if (a[0] === 0) return "Your wallet no longer has a role, so it can't ship batches.";
      const target = a[1] === 0 ? "a wallet with no role" : `a ${ROLE_NAMES[a[1]]}`;
      return `A ${ROLE_NAMES[a[0]]} can't ship to ${target}. Batches only move downstream: ` +
        "Manufacturer to Distributor, then Distributor to another Distributor or a Pharmacy.";
    }
    case "BatchExpired":
      return `This batch expired on ${formatDate(a[0])}. Expired batches can't be shipped or dispensed.`;
    case "InvalidInput":
      return INPUT_REASONS[a[0]] || `Invalid input: ${a[0]}.`;
    default:
      return `The contract rejected this (${parsed.name}).`;
  }
}

/** Finds and decodes a custom error anywhere inside an error object. RPC
 *  nodes, ethers and MetaMask each nest the revert data differently. */
function findContractError(err) {
  const seen = new Set();
  const stack = [err];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      if (/^0x[0-9a-fA-F]{8}/.test(value)) {
        try {
          const parsed = iface.parseError(value);
          if (parsed) return parsed;
        } catch {
          // Not one of our errors.
        }
      }
      continue;
    }
    if (typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return null;
}

/** Plain-English message for any error from a call or transaction. */
function explainError(err) {
  if (err && err.userMessage) return err.userMessage;
  const code = err?.code ?? err?.info?.error?.code;
  if (code === "ACTION_REJECTED" || code === 4001) return "You cancelled the request in MetaMask.";

  const parsed = findContractError(err);
  if (parsed) return describeContractError(parsed);

  const message = String(err?.shortMessage || err?.message || err);
  if (/insufficient funds/i.test(message)) return "This wallet doesn't have enough funds to pay the network fee.";
  if (/nonce/i.test(message)) {
    return "MetaMask's transaction count is out of sync with the chain (this happens after restarting a " +
      "local chain). In MetaMask, open Settings > Advanced > Clear activity tab data, then try again.";
  }
  return message;
}

/** An error that already carries a message for the user. */
function userError(message) {
  const err = new Error(message);
  err.userMessage = message;
  return err;
}

// ---------------------------------------------------------------------------
// Startup: read-only access, no wallet needed
// ---------------------------------------------------------------------------

async function init() {
  $("networkLabel").textContent = NETWORK.label;
  $("contractAddress").textContent = NETWORK.contractAddress;
  prefillDates();
  wireForms();

  if (NETWORK.contractAddress === ethers.ZeroAddress) {
    setStatus(
      "No contract address is set. Run `npm run deploy:local`, or paste your deployed address into frontend/config.js.",
      "error"
    );
    return;
  }

  abi = await (await fetch("abi/PharmaTrace.json")).json();
  iface = new ethers.Interface(abi);

  const rpcUrl = NETWORK.chain.rpcUrls[0];
  const network = ethers.Network.from(Number(NETWORK.chain.chainId));
  const readProvider = new ethers.JsonRpcProvider(rpcUrl, network, { staticNetwork: network, cacheTimeout: -1 });
  readContract = new ethers.Contract(NETWORK.contractAddress, abi, readProvider);

  try {
    const code = await readProvider.getCode(NETWORK.contractAddress);
    if (code === "0x") {
      setStatus(`No PharmaTrace contract found at this address on ${NETWORK.label}. Deploy it, then update config.js.`, "error");
      return;
    }
  } catch {
    setStatus(`Can't reach ${NETWORK.label} at ${rpcUrl}. If you're running locally, start it with \`npm run chain\`.`, "error");
    return;
  }

  await refreshBatches();
  await pollActivity();
  setInterval(() => pollActivity().catch(() => {}), POLL_MS);

  if (window.ethereum) {
    window.ethereum.on?.("accountsChanged", onAccountsChanged);
    window.ethereum.on?.("chainChanged", () => window.location.reload());
    // Reconnect silently if this site was already allowed to see an account.
    const accounts = await window.ethereum.request({ method: "eth_accounts" });
    if (accounts.length > 0) await connectWallet(false);
  }
}

function prefillDates() {
  const today = new Date();
  const inTwoYears = new Date(today.getFullYear() + 2, today.getMonth(), today.getDate());
  $("regMfgDate").value = toInputDate(today);
  $("regExpDate").value = toInputDate(inTwoYears);
}

// ---------------------------------------------------------------------------
// Wallet connection
// ---------------------------------------------------------------------------

/** Connects MetaMask, makes sure it is on the right chain, and loads the role.
 *  `prompt` is false when reconnecting after an account switch. */
async function connectWallet(prompt = true) {
  if (!window.ethereum) {
    setStatus("MetaMask not found. Install it to make changes. Verifying batches works without it.", "error");
    return;
  }
  if (!readContract) return;
  try {
    const method = prompt ? "eth_requestAccounts" : "eth_accounts";
    const accounts = await window.ethereum.request({ method });
    if (accounts.length === 0) return showDisconnected();

    await ensureNetwork();
    const provider = new ethers.BrowserProvider(window.ethereum);
    const signer = await provider.getSigner(accounts[0]);
    account = await signer.getAddress();
    writeContract = readContract.connect(signer);

    roleCache.delete(account.toLowerCase());
    accountRole = await roleOf(account);
    isAdmin = sameAddr(await readContract.admin(), account);

    const roleText = accountRole === 0 ? (isAdmin ? "Admin" : "no role") : ROLE_NAMES[accountRole];
    $("walletInfo").textContent = `Connected: ${account} | Role: ${roleText}`;
    if (accountRole === 0 && !isAdmin) {
      $("walletInfo").textContent += ". You can verify batches. Ask the admin to assign a role to do more.";
    }
    $("connectBtn").textContent = "Reconnect";
    showSectionsForRole();
  } catch (err) {
    setStatus(`Couldn't connect: ${explainError(err)}`, "error");
  }
}

/** Switches MetaMask to the configured chain, adding it if needed. */
async function ensureNetwork() {
  const current = await window.ethereum.request({ method: "eth_chainId" });
  if (current.toLowerCase() === NETWORK.chain.chainId.toLowerCase()) return;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: NETWORK.chain.chainId }] });
  } catch (err) {
    if (err.code !== 4902) throw err; // 4902: MetaMask doesn't know this chain yet
    await window.ethereum.request({ method: "wallet_addEthereumChain", params: [NETWORK.chain] });
  }
}

/** MetaMask account switch: refresh the role and forms without a page reload. */
async function onAccountsChanged(accounts) {
  if (accounts.length === 0) return showDisconnected();
  await connectWallet(false);
  setStatus(`Switched to ${shortAddr(account)}.`, "info");
}

function showDisconnected() {
  account = null;
  writeContract = null;
  accountRole = 0;
  isAdmin = false;
  $("walletInfo").textContent = "Not connected. You can still verify batches without a wallet.";
  $("connectBtn").textContent = "Connect MetaMask";
  showSectionsForRole();
}

/** Shows only the forms the connected role is allowed to use. */
function showSectionsForRole() {
  const show = (id, visible) => ($(id).hidden = !visible);
  show("adminSection", isAdmin);
  show("manufacturerSection", accountRole === 1);
  show("shipSection", accountRole === 1 || accountRole === 2);
  show("receiveSection", accountRole === 2 || accountRole === 3);
  show("pharmacySection", accountRole === 3);
  $("shipHint").textContent =
    accountRole === 1 ? "Manufacturers ship to distributors." :
    accountRole === 2 ? "Distributors ship to another distributor or to a pharmacy." : "";
}

// ---------------------------------------------------------------------------
// Write actions
// ---------------------------------------------------------------------------

/**
 * Runs one contract write:
 *   1. simulate it against the chain, so a rejection is explained before MetaMask opens
 *   2. send it through MetaMask and wait for it to be mined
 *   3. refresh the page and show the affected batch
 */
async function sendTx(label, fnName, args, batchIdToShow = null) {
  if (!writeContract) {
    setStatus("Connect MetaMask first.", "error");
    return;
  }
  try {
    setStatus(`${label}: checking...`, "pending");
    try {
      await readContract[fnName].staticCall(...args, { from: account });
    } catch (err) {
      throw userError(explainError(err));
    }

    setStatus(`${label}: confirm in MetaMask...`, "pending");
    const tx = await writeContract[fnName](...args);
    setStatus(`${label}: submitted, waiting for confirmation...`, "pending");
    await tx.wait();
    setStatus(`${label}: confirmed.`, "ok", tx.hash);

    roleCache.clear();
    await refreshBatches();
    await pollActivity();
    if (batchIdToShow) {
      $("verifyId").value = batchIdToShow;
      await verifyBatch();
    }
  } catch (err) {
    setStatus(`${label} failed: ${explainError(err)}`, "error");
  }
}

/** Throws a readable error if `value` is not a wallet address. */
function requireAddress(value) {
  if (!ethers.isAddress(value)) {
    throw userError("That doesn't look like a wallet address. It should start with 0x and be 42 characters long.");
  }
  return ethers.getAddress(value);
}

/** Wraps a form handler so validation errors show up in the status line. */
function onSubmit(formId, handler) {
  $(formId).addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await handler();
    } catch (err) {
      setStatus(explainError(err), "error");
    }
  });
}

function wireForms() {
  $("connectBtn").onclick = () => connectWallet(true);

  onSubmit("verifyForm", verifyBatch);

  onSubmit("roleForm", () =>
    sendTx("Grant role", "grantRole", [requireAddress(val("roleAddress")), Number(val("roleSelect"))])
  );
  $("revokeBtn").onclick = async () => {
    try {
      await sendTx("Revoke role", "revokeRole", [requireAddress(val("roleAddress"))]);
    } catch (err) {
      setStatus(explainError(err), "error");
    }
  };

  onSubmit("registerForm", () => {
    const id = val("regId");
    return sendTx("Register", "registerBatch",
      [id, val("regDrug"), toUnix(val("regMfgDate")), toUnix(val("regExpDate"))], id);
  });

  onSubmit("shipForm", () => {
    const id = val("shipId");
    return sendTx("Ship", "shipBatch", [id, requireAddress(val("shipTo")), val("shipNote")], id);
  });

  onSubmit("receiveForm", () => {
    const id = val("receiveId");
    return sendTx("Receive", "receiveBatch", [id], id);
  });

  onSubmit("dispenseForm", () => {
    const id = val("dispenseId");
    return sendTx("Dispense", "dispenseBatch", [id], id);
  });

  onSubmit("recallForm", () => {
    const id = val("recallId");
    return sendTx("Recall", "recallBatch", [id, val("recallReason")], id);
  });
}

// ---------------------------------------------------------------------------
// Verification (read-only, no wallet or gas needed)
// ---------------------------------------------------------------------------

/** Describes one history entry in plain words. */
async function describeStep(step) {
  const status = STATUS_NAMES[Number(step.status)];
  const actor = await labelOf(step.actor);
  const note = step.note && !["registered", "received", "dispensed"].includes(step.note) ? ` (${step.note})` : "";
  switch (status) {
    case "Registered": return `Registered by ${actor}`;
    case "InTransit": return `Shipped by ${actor} to ${await labelOf(step.to)}${note}`;
    case "Received": return `Delivery confirmed by ${actor}`;
    case "Dispensed": return `Dispensed to patients by ${actor}`;
    case "Recalled": return `Recalled by the manufacturer${note}`;
    default: return status;
  }
}

/** Looks up a batch and renders its status, details and custody history. */
async function verifyBatch() {
  const id = val("verifyId");
  const result = $("verifyResult");
  const list = $("historyList");
  result.replaceChildren();
  list.replaceChildren();
  if (!id || !readContract) return;

  const check = await readContract.verifyBatch(id);
  if (!check.isRegistered) {
    result.appendChild(el("p", {
      className: "alert",
      text: `Batch "${id}" is not registered on PharmaTrace. It may be counterfeit.`,
    }));
    return;
  }

  const batch = await readContract.getBatch(id);
  const status = Number(batch.status);
  const expired = Date.now() / 1000 >= Number(batch.expiryDate);

  const header = el("p", {}, [
    el("span", { className: `badge status-${STATUS_NAMES[status]}`, text: STATUS_LABELS[status] }),
    el("strong", { text: ` ${batch.drugName}` }),
    el("span", { text: ` (${batch.batchId})` }),
  ]);
  if (expired) header.appendChild(el("span", { className: "badge status-Recalled", text: "Expired" }));

  const rows = [
    ["Manufacturer", await labelOf(batch.manufacturer)],
    ["Current holder", await labelOf(batch.currentCustodian)],
    ["Manufactured", formatDate(batch.manufactureDate)],
    ["Expires", formatDate(batch.expiryDate) + (expired ? " (expired)" : "")],
  ];
  if (status === 2) rows.splice(2, 0, ["On its way to", await labelOf(batch.pendingCustodian)]);

  const details = el("dl", { className: "details" });
  for (const [term, value] of rows) {
    details.appendChild(el("dt", { text: term }));
    details.appendChild(el("dd", { text: value }));
  }
  result.append(header, details);

  if (status === 5) {
    result.appendChild(el("p", { className: "alert", text: "This batch has been recalled. Do not dispense or use it." }));
  }

  const history = await readContract.getBatchHistory(id);
  for (const step of history) {
    list.appendChild(el("li", {}, [
      el("span", { className: "when", text: formatDateTime(step.timestamp) }),
      el("span", { text: ` ${await describeStep(step)}`, title: `Wallet: ${step.actor}` }),
    ]));
  }
}

// ---------------------------------------------------------------------------
// Batch list and activity feed (read-only, refreshed automatically)
// ---------------------------------------------------------------------------

/** Rebuilds the "All batches" table, newest first. */
async function refreshBatches() {
  const total = Number(await readContract.totalBatches());
  const body = $("batchTable").querySelector("tbody");
  const rows = [];
  for (let i = total - 1; i >= Math.max(0, total - MAX_BATCH_ROWS); i--) {
    const id = await readContract.batchIdAt(i);
    batchIdByKey.set(ethers.id(id), id);
    const b = await readContract.getBatch(id);
    const status = Number(b.status);
    const expired = Date.now() / 1000 >= Number(b.expiryDate);
    const row = el("tr", { title: "Click to verify this batch" }, [
      el("td", { text: id }),
      el("td", { text: b.drugName }),
      el("td", {}, [el("span", { className: `badge status-${STATUS_NAMES[status]}`, text: STATUS_LABELS[status] })]),
      el("td", { text: await labelOf(b.currentCustodian) }),
      el("td", { text: formatDate(b.expiryDate) + (expired ? " (expired)" : "") }),
    ]);
    row.onclick = () => {
      $("verifyId").value = id;
      verifyBatch().catch((err) => setStatus(explainError(err), "error"));
      $("verifySection").scrollIntoView({ behavior: "smooth" });
    };
    rows.push(row);
  }
  body.replaceChildren(...rows);
  $("batchEmpty").hidden = total > 0;
}

async function blockTime(provider, blockNumber) {
  if (!blockTimeCache.has(blockNumber)) {
    blockTimeCache.set(blockNumber, (await provider.getBlock(blockNumber)).timestamp);
  }
  return blockTimeCache.get(blockNumber);
}

/** One line of the activity feed for a decoded event. */
async function describeEvent(ev) {
  const id = (key) => batchIdByKey.get(key) || "a batch";
  const label = (address) => labelOf(address, false);
  const a = ev.args;
  switch (ev.name) {
    case "RoleGranted": return `${shortAddr(a.account)} was made a ${ROLE_NAMES[Number(a.role)]}`;
    case "RoleRevoked": return `${shortAddr(a.account)} lost the ${ROLE_NAMES[Number(a.previousRole)]} role`;
    case "BatchRegistered":
      batchIdByKey.set(a.batchKey, a.batchId);
      return `${a.batchId} (${a.drugName}) registered by ${await label(a.manufacturer)}`;
    case "BatchShipped": return `${id(a.batchKey)} shipped from ${await label(a.from)} to ${await label(a.to)}`;
    case "BatchReceived": return `${id(a.batchKey)} delivered to ${await label(a.to)}`;
    case "BatchDispensed": return `${id(a.batchKey)} dispensed by ${await label(a.pharmacy)}`;
    case "BatchRecalled": return `${id(a.batchKey)} recalled: ${a.reason}`;
    default: return ev.name;
  }
}

/**
 * Reads new contract events since the last check. Polling with getLogs is used
 * instead of subscriptions because it behaves the same on Ganache and on
 * public RPC endpoints. When something changes, the batch list and any batch
 * on screen refresh by themselves, so other users' actions show up live.
 */
async function pollActivity() {
  const provider = readContract.runner;
  const latest = await provider.getBlockNumber();
  if (lastLogBlock === null) lastLogBlock = Math.max(NETWORK.fromBlock, latest - 5000) - 1;
  if (latest <= lastLogBlock) return;

  const logs = await provider.getLogs({
    address: NETWORK.contractAddress,
    fromBlock: lastLogBlock + 1,
    toBlock: latest,
  });
  lastLogBlock = latest;
  if (logs.length === 0) return;

  for (const log of logs) {
    const ev = iface.parseLog(log);
    if (!ev) continue;
    activity.unshift({
      when: await blockTime(provider, log.blockNumber),
      text: await describeEvent(ev),
    });
  }
  activity.length = Math.min(activity.length, MAX_ACTIVITY_ROWS);
  $("activityList").replaceChildren(
    ...activity.map((item) =>
      el("li", {}, [el("span", { className: "when", text: formatDateTime(item.when) }), el("span", { text: ` ${item.text}` })])
    )
  );
  $("activityEmpty").hidden = activity.length > 0;

  await refreshBatches();
  if (val("verifyId") && $("verifyResult").childElementCount > 0) await verifyBatch();
}

init().catch((err) => setStatus(`Startup failed: ${explainError(err)}`, "error"));
