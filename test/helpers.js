/*
 * Shared test setup: an in-memory Ganache chain, the compiled contract,
 * and small helpers for checking custom errors and events.
 *
 * Tests run with Node's built-in test runner (`npm test`), so there is no
 * extra framework to install. Every test deploys a fresh contract, which
 * keeps tests independent of each other.
 */
const assert = require("node:assert/strict");
const { ethers } = require("ethers");

// Ganache tries to load an optional native networking module and prints a
// long "Cannot find module ... falling back" message when it is missing. The
// fallback works fine for tests, so silence that message while loading.
const ganache = (() => {
  const { error, warn } = console;
  console.error = console.warn = () => {};
  try {
    return require("ganache");
  } finally {
    console.error = error;
    console.warn = warn;
  }
})();
const { compile } = require("../scripts/compile");

const Role = { None: 0, Manufacturer: 1, Distributor: 2, Pharmacy: 3 };
const Status = { None: 0, Registered: 1, InTransit: 2, Received: 3, Dispensed: 4, Recalled: 5 };

const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;

const { abi, bytecode } = compile();
const iface = new ethers.Interface(abi);

/** Starts a fresh in-memory chain and returns named signers. */
async function startChain() {
  const chain = ganache.provider({
    logging: { quiet: true },
    wallet: { deterministic: true, totalAccounts: 8 },
    chain: { chainId: 1337 },
  });
  // cacheTimeout -1 turns off ethers' request cache, which would otherwise
  // return a stale result when the same call is repeated within 250 ms.
  const provider = new ethers.BrowserProvider(chain, undefined, { cacheTimeout: -1 });
  const signers = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7].map((i) => provider.getSigner(i)));
  const [admin, manufacturer, distributor, pharmacy, outsider, manufacturer2, distributor2, pharmacy2] = signers;
  return {
    provider,
    chain,
    admin,
    manufacturer,
    distributor,
    pharmacy,
    outsider,
    manufacturer2,
    distributor2,
    pharmacy2,
  };
}

/** Deploys PharmaTrace from the admin and grants the standard roles. */
async function deployWithRoles(ctx) {
  const factory = new ethers.ContractFactory(abi, bytecode, ctx.admin);
  const contract = await factory.deploy();
  await contract.waitForDeployment();
  const grants = [
    [ctx.manufacturer, Role.Manufacturer],
    [ctx.distributor, Role.Distributor],
    [ctx.pharmacy, Role.Pharmacy],
    [ctx.manufacturer2, Role.Manufacturer],
    [ctx.distributor2, Role.Distributor],
    [ctx.pharmacy2, Role.Pharmacy],
  ];
  for (const [signer, role] of grants) {
    await (await contract.grantRole(signer.address, role)).wait();
  }
  return contract;
}

/** Current block timestamp of the chain. */
async function now(provider) {
  const block = await provider.getBlock("latest");
  return block.timestamp;
}

/** Moves chain time forward and mines a block. */
async function increaseTime(provider, seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

/** Registers a batch that expires a year from now. */
async function register(contract, signer, batchId, drugName = "Amoxicillin 500mg", lifetime = YEAR) {
  const t = await now(contract.runner.provider);
  return (await contract.connect(signer).registerBatch(batchId, drugName, t - DAY, t + lifetime)).wait();
}

/** Ships a batch and has the receiver confirm it. */
async function handOff(contract, from, to, batchId, note = "") {
  await (await contract.connect(from).shipBatch(batchId, to.address, note)).wait();
  await (await contract.connect(to).receiveBatch(batchId)).wait();
}

/**
 * Finds the revert data inside an error. Ganache, ethers and MetaMask nest it
 * in different places, so search the whole error object for a hex string
 * that decodes as one of the contract's custom errors.
 */
function findCustomError(err) {
  const seen = new Set();
  const stack = [err];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined || seen.has(value)) continue;
    if (typeof value === "string") {
      if (/^0x[0-9a-fA-F]{8}/.test(value)) {
        try {
          const parsed = iface.parseError(value);
          if (parsed) return parsed;
        } catch {
          // Not one of our errors, keep looking.
        }
      }
      continue;
    }
    if (typeof value === "object") {
      seen.add(value);
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return null;
}

/**
 * Asserts that a transaction or call reverts with a specific custom error.
 * `args`, when given, is compared against the error's arguments.
 */
async function expectRevert(promiseOrFn, errorName, args) {
  let error;
  try {
    const result = typeof promiseOrFn === "function" ? await promiseOrFn() : await promiseOrFn;
    if (result && typeof result.wait === "function") await result.wait();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `Expected revert with ${errorName}, but the call succeeded`);
  const parsed = findCustomError(error);
  assert.ok(parsed, `Expected ${errorName}, but no custom error was found in: ${error.message}`);
  assert.equal(parsed.name, errorName);
  if (args !== undefined) {
    const actual = parsed.args.map((a) => (typeof a === "bigint" ? Number(a) : a));
    assert.deepEqual(actual, args);
  }
}

/** Returns the decoded events with a given name from a receipt. */
function eventsNamed(receipt, name) {
  return receipt.logs
    .map((log) => {
      try {
        return iface.parseLog(log);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.name === name);
}

module.exports = {
  abi,
  Role,
  Status,
  DAY,
  YEAR,
  startChain,
  deployWithRoles,
  now,
  increaseTime,
  register,
  handOff,
  expectRevert,
  eventsNamed,
  findCustomError,
};
