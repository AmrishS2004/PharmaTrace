# PharmaTrace Architecture

## Components

| Layer | Component | Where it runs | Responsibility |
| --- | --- | --- | --- |
| Off-chain | Web interface (`frontend/`) | User's browser | Role-specific forms, batch verification, batch list, activity feed |
| Off-chain | MetaMask | User's browser | Holds keys, signs transactions |
| Off-chain | Read-only RPC connection | User's browser | Lets anyone verify batches without a wallet |
| On-chain | `PharmaTrace.sol` | Ganache (local) or Polygon Amoy | Roles, batch records, custody transfers, history, events |

Only provenance data is stored on-chain: batch ID, drug name, dates, status, custodian and the history of custody steps. Everything else (UI, convenience checks such as address format) stays off-chain.

## Contract components

| Component | Functions | Who can call |
| --- | --- | --- |
| Role management | `grantRole`, `revokeRole`, `getRole` | Admin (deployer); `getRole` is public |
| Batch registry | `registerBatch` | Manufacturer |
| Custody transfer | `shipBatch`, `receiveBatch` | Current custodian ships, named receiver confirms |
| Status updates | `dispenseBatch`, `recallBatch` | Pharmacy dispenses; original manufacturer recalls |
| Verification | `verifyBatch`, `getBatch`, `getBatchHistory`, `totalBatches`, `batchIdAt` | Anyone |

Access control is enforced by three modifiers in `PharmaTrace.sol`: `onlyAdmin`, `onlyRole(Role)` and `batchExists(batchId)`. Ownership checks that depend on the batch (current custodian, pending receiver, original manufacturer) are done inside each function.

## Batch lifecycle

```
registerBatch          shipBatch           receiveBatch        dispenseBatch
 (Manufacturer)  -->  (custodian)   -->   (receiver)    -->   (Pharmacy)
  Registered          InTransit           Received            Dispensed
                          ^                   |
                          |___ shipBatch _____|   (Distributor to Distributor or Pharmacy)

recallBatch (original Manufacturer): any state except Dispensed  -->  Recalled
```

| Action | Allowed from status | Extra conditions |
| --- | --- | --- |
| Ship | Registered, Received | Caller is custodian; route allowed; not expired; not to self |
| Receive | InTransit | Caller is the pending receiver (allowed after expiry) |
| Dispense | Received | Caller is a pharmacy and the custodian; not expired |
| Recall | Registered, InTransit, Received | Caller registered the batch; reason given |

## Allowed shipping routes

| From | To |
| --- | --- |
| Manufacturer | Distributor |
| Distributor | Distributor, Pharmacy |
| Pharmacy | (none, pharmacies dispense) |

A wallet whose role was revoked has `Role.None`, so it can no longer ship even if it still holds a batch.

## Why a two-step handoff

`shipBatch` alone does not move custody. The receiver has to call `receiveBatch`, so a sender cannot push responsibility onto someone who never got the goods, and the history shows both the shipment and the confirmed delivery.

## Expiry rule

Expired batches cannot be shipped or dispensed, because expired medicine must never reach a patient. Receiving is still allowed after expiry, so goods already on the road can be accepted and then held or recalled instead of being stuck in transit forever.

## Error handling

Every failure reverts with a custom error declared in `IPharmaTrace.sol` (for example `InvalidRoute(fromRole, toRole)` or `BatchExpired(expiryDate)`). Custom errors cost less gas than revert strings and carry structured data. The web page simulates each transaction before sending it, decodes the custom error if the call would fail, and shows a plain-English explanation instead of opening MetaMask.

## Frontend data flow

- **Reads** (verify, batch list, activity feed) go straight to the chain's RPC endpoint from `config.js`. No wallet is needed, which is how a consumer checks a package.
- **Writes** go through MetaMask. The page listens for `accountsChanged`, so switching accounts in MetaMask updates the role and forms immediately.
- **Live updates:** the page polls for new contract events every few seconds with `getLogs`, adds them to the activity feed, and refreshes the batch list and any batch on screen.

## Testing

`npm test` runs 60 tests with Node's built-in test runner against an in-memory Ganache chain. They cover each role's permissions, input validation, every shipping route, the two-step handoff, expiry (using chain time travel), recalls, verification and the full history after a complete supply-chain run. Failure tests check the exact custom error and its arguments.

## Possible extensions

- Store documents such as certificates of analysis off-chain (for example on IPFS) and keep only their hash on-chain.
- Replace the single admin key with a multisig or governance process.
- Split large batches into smaller lots that each keep a link to the parent batch.
