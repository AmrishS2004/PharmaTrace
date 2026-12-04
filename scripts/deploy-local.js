/*
 * Deploys PharmaTrace to the local Ganache chain, grants the three demo roles,
 * and points the frontend at the new contract.
 *
 *   npm run chain          (terminal 1, leave running)
 *   npm run deploy:local   (terminal 2)
 *
 * It writes the address into frontend/config.js and refreshes the ABI, so the
 * page works right away. The keys below are Ganache's public test keys from
 * `--wallet.deterministic`. Never send real funds to them.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { compile } = require("./compile");

const ROOT = path.join(__dirname, "..");
const RPC_URL = "http://127.0.0.1:8545";

const ADMIN_KEY = "0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d";
const ROLES = [
  { name: "Manufacturer", role: 1, address: "0xFFcf8FDEE72ac11b5c542428B35EEF5769C409f0" },
  { name: "Distributor", role: 2, address: "0x22d491Bde2303f2f43325b2108D26f1eAbA1e32b" },
  { name: "Pharmacy", role: 3, address: "0xE11BA2b4D45Eaed5996Cd0823791E0C93114882d" },
];

/** Replaces the contract address for one network inside frontend/config.js. */
function writeAddress(network, address) {
  const configPath = path.join(ROOT, "frontend", "config.js");
  const config = fs.readFileSync(configPath, "utf8");
  const pattern = new RegExp(`(${network}:\\s*\\{[^}]*?contractAddress:\\s*")0x[0-9a-fA-F]{40}(")`);
  if (!pattern.test(config)) {
    throw new Error(`Could not find the ${network} contractAddress in frontend/config.js`);
  }
  fs.writeFileSync(configPath, config.replace(pattern, `$1${address}$2`));
}

async function main() {
  const { abi, bytecode } = compile();
  fs.writeFileSync(path.join(ROOT, "frontend", "abi", "PharmaTrace.json"), JSON.stringify(abi, null, 2) + "\n");

  const provider = new ethers.JsonRpcProvider(RPC_URL, undefined, { cacheTimeout: -1 });
  try {
    await provider.getBlockNumber();
  } catch {
    console.error(`Can't reach a chain at ${RPC_URL}. Start one first with:  npm run chain`);
    process.exit(1);
  }

  const admin = new ethers.Wallet(ADMIN_KEY, provider);
  console.log(`Deploying PharmaTrace from admin ${admin.address}...`);
  const contract = await new ethers.ContractFactory(abi, bytecode, admin).deploy();
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`Deployed at ${address}`);

  for (const r of ROLES) {
    await (await contract.grantRole(r.address, r.role)).wait();
    console.log(`Granted ${r.name} to ${r.address}`);
  }

  writeAddress("local", address);
  console.log("Updated frontend/config.js. Refresh the page (Cmd/Ctrl + Shift + R) and connect MetaMask.");
}

main().catch((err) => {
  console.error(err.shortMessage || err.message);
  process.exit(1);
});
