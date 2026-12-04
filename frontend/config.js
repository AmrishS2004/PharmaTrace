/*
 * PharmaTrace frontend configuration.
 *
 * `activeNetwork` picks which chain the page talks to:
 *   "local" - Ganache on this computer (npm run chain, then npm run deploy:local)
 *   "amoy"  - Polygon Amoy testnet (deploy from Remix, then paste the address below)
 *
 * `npm run deploy:local` fills in the local contractAddress automatically.
 * `fromBlock` is where the page starts reading contract events for the
 * activity feed; set it to the deployment block on Amoy to keep lookups fast.
 */
window.PHARMATRACE_CONFIG = {
  activeNetwork: "local",

  networks: {
    local: {
      label: "Local Ganache chain",
      contractAddress: "0xe78A0F7E598Cc8b0Bb87894B0F60dD2a88d6a8Ab",
      fromBlock: 0,
      chain: {
        chainId: "0x539", // 1337
        chainName: "Ganache Local",
        nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
        rpcUrls: ["http://127.0.0.1:8545"],
      },
      explorerTx: null,
    },

    amoy: {
      label: "Polygon Amoy testnet",
      contractAddress: "0x0000000000000000000000000000000000000000",
      fromBlock: 0,
      chain: {
        chainId: "0x13882", // 80002
        chainName: "Polygon Amoy Testnet",
        nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
        rpcUrls: ["https://rpc-amoy.polygon.technology"],
        blockExplorerUrls: ["https://amoy.polygonscan.com"],
      },
      explorerTx: "https://amoy.polygonscan.com/tx/",
    },
  },
};
