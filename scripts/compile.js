/*
 * Compiles contracts/PharmaTrace.sol with the same settings everywhere
 * (tests, local deployment and the ABI the frontend loads).
 *
 *   npm run compile   ->  writes frontend/abi/PharmaTrace.json
 *
 * Settings: Solidity 0.8.24, EVM version "shanghai", optimizer on (200 runs).
 * Shanghai is used because the local Ganache chain does not support the newer
 * Cancun instructions that later compiler defaults emit. Polygon Amoy accepts
 * Shanghai bytecode too, so one build works on both networks.
 */
const fs = require("fs");
const path = require("path");
const solc = require("solc");

const ROOT = path.join(__dirname, "..");
const CONTRACTS_DIR = path.join(ROOT, "contracts");
const ABI_PATH = path.join(ROOT, "frontend", "abi", "PharmaTrace.json");

const SETTINGS = {
  evmVersion: "shanghai",
  optimizer: { enabled: true, runs: 200 },
  outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
};

/** Compiles every .sol file in contracts/ and returns { abi, bytecode } for PharmaTrace. */
function compile() {
  const sources = {};
  for (const file of fs.readdirSync(CONTRACTS_DIR).filter((f) => f.endsWith(".sol"))) {
    sources[file] = { content: fs.readFileSync(path.join(CONTRACTS_DIR, file), "utf8") };
  }

  // Imports are written as "./IPharmaTrace.sol", so resolve them by file name.
  const findImport = (importPath) => {
    const file = path.join(CONTRACTS_DIR, path.basename(importPath));
    return fs.existsSync(file) ? { contents: fs.readFileSync(file, "utf8") } : { error: `Not found: ${importPath}` };
  };

  const output = JSON.parse(
    solc.compile(JSON.stringify({ language: "Solidity", sources, settings: SETTINGS }), { import: findImport })
  );

  const problems = output.errors || [];
  const errors = problems.filter((e) => e.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  }
  // Warnings are printed but do not stop the build.
  problems.filter((e) => e.severity !== "error").forEach((w) => console.warn(w.formattedMessage));

  const contract = output.contracts["PharmaTrace.sol"].PharmaTrace;
  return { abi: contract.abi, bytecode: "0x" + contract.evm.bytecode.object };
}

module.exports = { compile, SETTINGS };

// Run directly: compile and write the ABI the frontend uses.
if (require.main === module) {
  console.log(`Compiling with solc ${solc.version()}...`);
  const { abi } = compile();
  fs.writeFileSync(ABI_PATH, JSON.stringify(abi, null, 2) + "\n");
  console.log(`Wrote ${path.relative(ROOT, ABI_PATH)} (${abi.length} entries).`);
}
