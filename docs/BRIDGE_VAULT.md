# Cronos bridge vault

## Purpose

`CronosBridgeVault` is the Cronos custody component of the canonical XTC route between Cronos and Xitcoin.

- Cronos to Xitcoin: a holder deposits canonical Cronos XTC into the vault. The corresponding native XTC settlement is performed by the Xitcoin bridge after its independent attestation checks.
- Xitcoin to Cronos: native XTC is burned on Xitcoin. The vault releases the corresponding locked Cronos XTC after two current bridge signers approve the burn record.

The vault does not mint or burn the Cronos token. Sending XTC to a dead address is not a bridge operation and does not reduce ERC-20 `totalSupply`.

## Canonical asset

Production construction must use the XTC proxy, not its implementation address:

```text
0xE45FE733BC8617FA6DAC8437FC44B5FFFA949991
```

The implementation address may change through the independently governed UUPS upgrade process. The proxy is the stable integration address.

## Security model

- every release and control approval is bound by EIP-712 to the Cronos chain ID and the deployed vault address;
- every release identifies one native Xitcoin burn and that identifier can be processed only once;
- two distinct approvals from the current three-member signer set are required;
- signer-set versions prevent approvals from silently crossing a signer rotation;
- signatures expire;
- per-release and daily release limits cap release exposure;
- per-deposit, daily deposit and total locked limits cap what can be locked;
- releases cannot exceed the vault's actual XTC balance;
- deposits and releases reject the zero and conventional dead addresses, the vault itself and the canonical asset contract, the same rule the Xitcoin side applies;
- the emergency guardian can pause immediately and lift its own pause (`unpause`); a quorum resume waits `limitIncreaseDelay` and the guardian or the recovery admin can cancel it;
- the guardian, the signers and the recovery admin are always distinct: the guardian is never a signer or the recovery admin, and the recovery admin is never a signer, at deployment and after every change;
- resumption, signer rotation, release and deposit limit changes, guardian changes and foreign-token rescue require signer quorum and a monotonic governance nonce;
- a limit increase, a guardian change, a signer rotation or a resume approved by the quorum waits `limitIncreaseDelay` before anyone can execute it; the guardian can cancel a queued limit increase, signer rotation or resume, and the recovery admin can cancel those and a queued guardian change, at most once per kind every `2 * limitIncreaseDelay`; when a new guardian takes office every pending increase and resume is dropped; decreases and rescue apply at once;
- if two signer keys are lost, the immutable `recoveryAdmin` can propose a new signer set and guardian that become executable after `recoveryDelay`; the current quorum can veto it unless the guardian holds the pause, the guardian can cancel at most one proposal per `2 * recoveryDelay + limitIncreaseDelay`, and a veto or a guardian cancel bars new proposals for `recoveryDelay`; the recovery admin has no other power;
- `maxDepositAmount` never exceeds `maxReleaseAmount`, so any single deposit can be refunded without raising a limit;
- no owner or administrative withdrawal of canonical XTC exists;
- a quorum-controlled rescue is restricted to unrelated ERC-20 assets; it reverts if the vault's XTC balance changes, so a token address that shares XTC's balance ledger cannot be used to move XTC.

The signer service must approve a release only after independently confirming finality, the native burn amount, the recipient, the route, the signer-set version and the absence of an earlier approval for the same burn identifier.

### Who can do what

| Actor | Can | Cannot |
|---|---|---|
| Anyone | `deposit` while not paused and within the deposit limits; submit a `release` or control action that carries valid quorum signatures (the submitter is not part of what is signed) | Move canonical XTC out of the vault without a valid release approval |
| Anyone | `executeLimitIncrease`, `executeDepositLimitIncrease`, `executeGuardianChange`, `executeSignerRotation`, `executeResume`, `executeRecoveryRotation` once the delay has passed | Execute anything that was not queued by the quorum or proposed by the recovery admin, or before its delay |
| Guardian | `pause` (stops `deposit` and `release` immediately) and `unpause`; `cancelLimitIncrease`, `cancelDepositLimitIncrease`, `cancelSignerRotation`, `cancelResume`; `cancelRecoveryRotation` at most once per `2 * recoveryDelay + limitIncreaseDelay` (allowance reset when the guardian changes) | Change limits, rotate signers, replace itself, cancel its own replacement, block a recovery indefinitely, rescue tokens or move funds |
| 2 of the 3 current signers | Approve `release`, `resume`, `rotateSigners`, `updateLimits` (release limits), `updateDepositLimits`, `changeGuardian`, `rescueForeignToken`, `vetoRecoveryRotation` | Rescue canonical XTC; raise a limit, replace the guardian or rotate the signers before the delay; reuse an approval after its nonce, signer-set version or deadline has passed |
| Recovery admin | `proposeRecoveryRotation` (not within `recoveryDelay` after a veto); cancel-only, at most once per kind every `2 * limitIncreaseDelay`: `cancelLimitIncrease`, `cancelDepositLimitIncrease`, `cancelSignerRotation`, `cancelGuardianChange`, `cancelResume` | Release, pause, resume, queue or approve anything, change limits, rescue tokens, execute its proposal early, become a signer or the guardian |

Control actions other than `resume` are accepted whether or not the vault is paused; `resume` requires the paused state. Decreases and foreign-token rescue take effect in the transaction that executes them. Limit increases, guardian changes, signer rotations and resumes are queued (see [Delays](#delays)).

Stolen keys are contained, not prevented. Two stolen signer keys can still release up to the limits in force until the guardian pauses. They cannot lift the guardian's pause, raise a limit, replace the guardian or rotate the signers without a full `limitIncreaseDelay` during which the guardian and the recovery admin can cancel, and while the guardian holds the pause they cannot veto a recovery proposal (see [Containing two stolen keys](#containing-two-stolen-keys)). Recovery covers lost keys, not stolen ones. The remaining options are described in [`GOVERNANCE_PROPOSAL.md`](GOVERNANCE_PROPOSAL.md).

### Pause scope

`pause` stops `deposit`, `release`, `executeLimitIncrease` and `executeDepositLimitIncrease` together. This is deliberate: the guardian pauses when it suspects that the signers, the relayer or the Xitcoin side are wrong, and in each of those cases neither direction can be trusted. Releases could pay out on false burn records, and deposits could lock XTC that the chain would never mint or that a later incident response would have to refund. A single switch is also easier to reason about and to monitor. Signer rotations, recovery, guardian changes and limit decreases still work (and execute) while paused, so the vault can be repaired before it resumes.

Only the guardian (`unpause`, immediate) or a queued quorum resume (`resume`, then `executeResume` after `limitIncreaseDelay`) lifts a pause. An honest quorum and an honest guardian keep full availability: the guardian unpauses. A hostile guardian cannot freeze the vault for good: the quorum replaces it with a delayed guardian change, which executes while paused, or the recovery admin proposes a recovery with a new guardian. `pausedByGuardian` is true while the guardian holds the pause; a vault deployed paused (`startPaused`) is not held by the guardian until the guardian calls `pause`, which it may do while already paused; that call also cancels a resume queued before it.

### What each signature binds

All signatures use the EIP-712 domain `name = "Xitcoin Cronos Bridge Vault"`, `version = "1"`, the Cronos chain ID and the vault address. Nothing else about the route is signed: the canonical asset and `routeId` are immutable per vault and are bound only through the vault address.

- `Release(bytes32 sourceBurnId,address recipient,uint256 amount,uint64 signerSetVersion,uint256 deadline)`. Replay is prevented by `processedBurns[sourceBurnId]`, not by a nonce. The approval does not bind the caller.
- `Control(bytes32 action,bytes32 payloadHash,uint256 nonce,uint64 signerSetVersion,uint256 deadline)`, where `nonce` must equal the single shared `governanceNonce` (incremented by every successful control action) and `payloadHash` is:

| Action (`keccak256` of) | Function | `payloadHash` |
|---|---|---|
| `RESUME` | `resume` | `bytes32(0)` |
| `ROTATE_SIGNERS` | `rotateSigners` | `keccak256(abi.encode(address[3] newSigners))` |
| `UPDATE_LIMITS` | `updateLimits` | `keccak256(abi.encode(maxReleaseAmount, dailyReleaseLimit))` |
| `UPDATE_DEPOSIT_LIMITS` | `updateDepositLimits` | `keccak256(abi.encode(maxDepositAmount, dailyDepositLimit, maxLockedAmount))` |
| `CHANGE_GUARDIAN` | `changeGuardian` | `keccak256(abi.encode(newGuardian))` |
| `RESCUE_FOREIGN_TOKEN` | `rescueForeignToken` | `keccak256(abi.encode(token, recipient, amount))` |
| `CANCEL_RECOVERY` | `vetoRecoveryRotation` | `keccak256(abi.encode(uint256 proposalId))` |

Because all control actions share one nonce, approvals are strictly ordered: two approvals signed for the same nonce can never both execute, and an approval left unused is invalidated by any other control action.

The signed messages are unchanged by the delays: a limit increase, guardian change or signer rotation is approved with the same `Control` message as before, and the approval queues the change instead of applying it.

Deposits are not signed. Each `Deposited` event carries `depositId = keccak256(abi.encode(block.chainid, vault, routeId, depositor, recipient, amount, depositNonce))`.

## Limits

All amounts are in the canonical token's base units (18 decimals). Day buckets are UTC days computed as `block.timestamp / 1 days`, so a new bucket starts at 00:00:00 UTC by block time. A failed transaction leaves every counter unchanged.

### Vault release limits

- `maxReleaseAmount`: a release above it reverts with `ReleaseLimitExceeded`;
- `dailyReleaseLimit`: `releasedToday` resets when the UTC day changes; a release that would take it above the limit reverts with `DailyLimitExceeded`;
- a release above the vault's current XTC balance reverts with `InsufficientLiquidity`.

### Vault deposit limits

- `maxDepositAmount`: a deposit above it reverts with `DepositLimitExceeded`;
- `dailyDepositLimit`: `depositedToday` resets when the UTC day changes (`depositDay` holds the day index); a deposit that would take it above the limit reverts with `DailyDepositLimitExceeded`;
- `maxLockedAmount`: a deposit reverts with `LockedAmountCapExceeded` if `asset.balanceOf(vault) + amount` would exceed it. The check uses the vault's real token balance, so direct transfers to the vault (donations) and the bootstrap reserve moved in by `CronosBootstrapEscrow` count toward the cap, although neither goes through `deposit` and neither is limited by it.

All three are set in the constructor and can be changed only by a quorum `updateDepositLimits` action. The constructor and the action require every value to be non-zero, `maxDepositAmount <= dailyDepositLimit`, `maxDepositAmount <= maxLockedAmount` and `maxDepositAmount <= maxReleaseAmount`; otherwise they revert with `InvalidDepositLimits`. The last rule is also checked when a queued deposit increase executes, and `updateLimits` (and a queued release increase) refuses a `maxReleaseAmount` below `maxDepositAmount` with `InvalidAmount`; it keeps every single deposit refundable without a delayed increase. A change that raises none of the three values applies immediately; one that raises any of them is queued (see [Delays](#delays)). Neither resets the current day's total. Lowering `dailyDepositLimit` below the day's total blocks deposits until the next UTC day; lowering `maxLockedAmount` below the current balance blocks deposits until releases bring the balance back under it. Deposit limits never affect releases.

Anyone can fill the locked cap with a direct transfer and so block deposits. Such a transfer cannot be withdrawn by its sender, so it is costly; the quorum can respond by raising the cap within the Xitcoin route limit (after the delay), and the guardian can pause.

### Xitcoin route limits

The Xitcoin bridge module enforces its own route configuration, independently of this vault. As implemented in the chain's `x/bridge` module at the time of writing (that repository is authoritative):

- `max_transfer_amount`: maximum amount of one inbound settlement or outbound burn;
- `daily_limit`: one bucket per route and UTC day of block time, shared by inbound settlements and outbound burns;
- `max_outstanding_amount`: an inbound settlement is rejected if the bridge's outstanding amount (the genesis value plus bridge mints minus bridge burns) would exceed it; an outbound burn cannot exceed the outstanding amount.

### Configuring the vault against the route

The deposit limits exist so that a deposit the chain could not mint is rejected on Cronos instead of being locked:

- set `maxDepositAmount` no higher than the route's `max_transfer_amount`; a larger deposit could never be settled on Xitcoin;
- set `maxLockedAmount` no higher than the route's `max_outstanding_amount`. Every outstanding native unit is backed by locked XTC, and locked XTC also includes deposits not yet settled and donations, so the vault balance is at least the chain's outstanding amount; capping the balance keeps every accepted deposit within the outstanding limit. This assumes the route's genesis outstanding amount matches the bootstrap reserve and that releases follow burns;
- size `maxLockedAmount` to include the bootstrap reserve, which counts toward the balance from activation onward;
- `dailyDepositLimit` cannot guarantee same-day settlement, because the chain's daily bucket is shared with outbound burns; an accepted deposit can be delayed until that bucket has room;
- compare the values on both sides in the same base units, and re-check the vault whenever the route configuration changes.

The contract cannot read the chain's configuration; keeping these values consistent is an operational responsibility of whoever approves the configuration on both sides.

## Delays

`limitIncreaseDelay` and `recoveryDelay` are immutable and set in the constructor through `GovernanceConfig`. `limitIncreaseDelay` must be non-zero, `recoveryDelay` at least as long, and both at most `MAX_DELAY` (365 days). Production values: `limitIncreaseDelay` longer than the recovery admin's own delay (at least 3 days with the 48-hour XTC timelock, enforced on chain ID 25) and `recoveryDelay` of 30 days (at least 7 days enforced on chain ID 25). Tests use shorter values.

### Queue rules

There is one queue slot per kind: release limits, deposit limits, guardian change, signer rotation, resume and recovery. Anyone can execute a queued entry with the id that queued it (the governance nonce consumed by the approval, or the recovery proposal id). Execution reverts unless something is queued (`NothingQueued`), the id matches (`QueuedNonceMismatch`), the delay has passed (`QueueDelayNotElapsed`) and the `QUEUE_GRACE_PERIOD` of 14 days after `executableAt` has not (`QueuedActionExpired`). Execution never consumes a governance nonce. A later approval of the same kind replaces the queued entry.

Every signer-set change (executed rotation or recovery) removes the queued limit increases, rotation, resume and recovery proposal, because they were approved or proposed under the previous set. A queued guardian change survives a rotation (it is removed by a recovery), and a queued rotation survives a guardian change: executing one never removes the other, and the separation rules are checked again when each executes. While `recoveryProtected()` is true (the guardian holds the pause and a recovery proposal is pending, or a veto happened less than `recoveryDelay + limitIncreaseDelay` ago), rotations and guardian changes cannot execute (`RecoveryInProgress`). The views `queuedReleaseLimits`, `queuedDepositLimits`, `queuedGuardianChange`, `queuedSignerRotation`, `queuedResume` and `queuedRecovery` return the entry and its `state`: `None` (0), `Waiting` (1), `Ready` (2) or `Expired` (3). Only `Ready` entries can execute (limit increases also need the vault unpaused, a resume needs it paused).

### Limit increases

`updateLimits` and `updateDepositLimits` compare each requested value with the one in force:

- if no value rises, the change applies at once and emits `LimitsUpdated` or `DepositLimitsUpdated`;
- if any value rises, the lower of the current and requested value applies at once to each limit (so the decreasing part never waits, emitting `LimitsUpdated` or `DepositLimitsUpdated` if anything changed), and the full requested set is queued with `executableAt = block.timestamp + limitIncreaseDelay` (`LimitIncreaseQueued` or `DepositLimitIncreaseQueued`).

`executeLimitIncrease(nonce)` and `executeDepositLimitIncrease(nonce)` apply the queued set and emit `LimitIncreaseExecuted` or `DepositLimitIncreaseExecuted`. They also require the vault to be unpaused. The quorum withdraws an increase by approving the current values; the guardian cancels with `cancelLimitIncrease` or `cancelDepositLimitIncrease`.

### Guardian changes

`changeGuardian` queues the new guardian (`GuardianChangeQueued`); `executeGuardianChange(nonce)` applies it, also while paused (`GuardianChangeExecuted`), drops queued increases and resumes, keeps a queued rotation, and resets the guardian's recovery-cancel allowance. The recovery admin can cancel a queued change with `cancelGuardianChange`. Approving the current guardian withdraws a queued change (`GuardianChangeWithdrawn`). The guardian cannot cancel its own replacement: otherwise a lost or hostile guardian could never be replaced. Because a new guardian, a limit increase and a rotation all wait the same delay, a quorum that queues them together still leaves the current guardian the whole delay to cancel the increase and the rotation and pause.

### Resume

`resume` queues a quorum resume (`ResumeQueued`); a later `pause` by the guardian cancels it; `executeResume(nonce)` lifts the pause after `limitIncreaseDelay` (`VaultResumed`). The guardian or the recovery admin can cancel it with `cancelResume`. When the guardian lifts the pause itself (`unpause`, `VaultUnpaused`) a queued resume is removed, so an old approval cannot lift a later pause. Stolen keys can therefore no longer resume and release in the same transaction.

### Signer rotations

`rotateSigners` queues the new set (`SignerRotationQueued`); `executeSignerRotation(nonce)` installs it, also while paused, increments `signerSetVersion` and emits `SignerRotationExecuted`. The guardian or the recovery admin can cancel with `cancelSignerRotation`. The separation rules are checked again at execution, since the guardian may have changed meanwhile; a queued guardian change is kept. Honest signers that want to retire a compromised key therefore wait the delay too; meanwhile the guardian can pause.

### Containing two stolen keys

The guardian alone cannot stop a stolen quorum: it cannot cancel its own replacement, and once an attacker-chosen guardian takes office nobody would cancel the next increase. The rules:

- the guardian pauses; only the guardian or a queued quorum resume lifts the pause, and the guardian cancels every queued resume, increase and rotation;
- while the guardian holds the pause, the quorum cannot veto a recovery proposal, so the recovery admin proposes new signers and a new guardian, and the proposal executes after `recoveryDelay`;
- while that recovery is under way (`recoveryProtected`), a rotation or a guardian change cannot execute, so the stolen quorum cannot replace the guardian or void the recovery;
- the recovery admin (the Safe through the XTC timelock) can cancel a queued guardian change, signer rotation, resume or limit increase, at most once per kind every `2 * limitIncreaseDelay` (`recoveryAdminCancelAvailableAt(action)`). It cannot queue, approve or execute anything with this power;
- when a guardian change executes, every queued limit increase and resume is dropped (`CancelReason.GuardianChanged`), so anything the quorum wants to raise under a new guardian waits a full delay that starts after the change.

Against a compromised recovery admin, the cancel limit means it can delay each kind of action by at most one delay per `2 * limitIncreaseDelay`, never block it; and a quorum veto cancels the vetoed proposal or any later one (a new proposal cannot dodge an approved veto) and bars new proposals for `recoveryDelay`. A guardian cancel bars new proposals for `recoveryDelay` too, so while the guardian holds the pause (veto disabled) a compromised recovery admin cannot re-propose right after the guardian's single cancel; when it proposes again after the bar, the guardian lifts the pause so that the honest quorum vetoes (which bars the admin again), then pauses again. A guardian cancel does not make `recoveryProtected` true: a quorum can still replace a guardian that cancels an honest recovery.

Order of operations for the honest side when two keys are stolen: the guardian pauses first, then the recovery admin proposes. A veto obtained before the pause still bars proposals for `recoveryDelay`, but `recoveryProtected` also covers that window plus `limitIncreaseDelay`, so the stolen quorum cannot replace the guardian before the recovery admin can propose again.

The guardian and the recovery admin together can replace the signers (pause, then an unvetoable recovery): they are two separate parties and must stay so.

This works only if the recovery admin can act within the vault's delays. Its own execution delay `T` (48 hours for the XTC `TimelockController`) must be shorter than `limitIncreaseDelay` (`L`), and therefore than `recoveryDelay` (`D`): `T < L <= D`. On Cronos mainnet (chain ID 25) the constructor enforces `L >= 3 days` (`MIN_MAINNET_LIMIT_INCREASE_DELAY`) and `D >= 7 days` (`MIN_MAINNET_RECOVERY_DELAY`); other chains accept any non-zero values so tests stay short. `T < L` is not checked on chain (the vault cannot read the timelock's delay): the testnet deployment plan enforces it (`BRIDGE_TESTNET_RECOVERY_ADMIN_DELAY`), and there is no mainnet deployment script in this repository, so it is a manual check of the mainnet deployment (see [Deployment controls](#deployment-controls)). The recovery admin's Safe owners must not be bridge signer keys (or the guardian key): the vault checks that the recovery admin address is not a signer, but it cannot see the owners behind a timelock and a Safe. Operationally, the Safe owners schedule the timelock cancel call as soon as an unexpected `GuardianChangeQueued`, `SignerRotationQueued`, `ResumeQueued` or `*IncreaseQueued` event appears; the cancel functions take no id and cancel whatever is queued when they execute.

#### Runbook

Watch, and alert on, every event below; each has a window of at least `limitIncreaseDelay` (or `recoveryDelay`) in which the guardian or the recovery admin can act:

| Event | Expected reaction if not planned |
|---|---|
| `LimitIncreaseQueued`, `DepositLimitIncreaseQueued` | guardian: `cancelLimitIncrease` / `cancelDepositLimitIncrease`, and `pause` |
| `SignerRotationQueued` | guardian: `cancelSignerRotation`, and `pause` |
| `ResumeQueued` | guardian: `cancelResume` (the guardian lifts its own pause with `unpause`) |
| `GuardianChangeQueued` | guardian: `pause`; recovery admin: `cancelGuardianChange` through the timelock, then `proposeRecoveryRotation` with new signers and guardian |
| `RecoveryRotationProposed` | if not planned by the Safe owners: the quorum vetoes (outside a guardian pause), or the guardian cancels (`cancelRecoveryRotation`) |
| `RecoveryRotationVetoed`, `QueuedActionCancelled` | check that the canceller is the expected party |
| `VaultPaused`, `VaultUnpaused`, `VaultResumed` | confirm with the guardian |

A pause by the guardian also cancels a resume queued before it (for example while the vault was deployed paused), so a quorum approval obtained before the incident cannot lift the guardian's pause.

### Events

Each step has its own event so that an off-chain relayer never sees the same event twice for one nonce:

| Step | Event | Nonce field |
|---|---|---|
| Applied by the approval | `LimitsUpdated`, `DepositLimitsUpdated`, `GuardianChangeWithdrawn`, `ForeignTokenRescued` | nonce consumed by this approval |
| Queued by the approval | `LimitIncreaseQueued`, `DepositLimitIncreaseQueued`, `GuardianChangeQueued`, `SignerRotationQueued`, `ResumeQueued` | nonce consumed by this approval |
| Executed from the queue | `LimitIncreaseExecuted`, `DepositLimitIncreaseExecuted`, `GuardianChangeExecuted`, `SignerRotationExecuted`, `VaultResumed` | `queuedNonce`, consumed earlier by the queuing approval |
| Recovery | `RecoveryRotationProposed`, `RecoveryRotationExecuted` | proposal id, no governance nonce |
| Recovery veto | `RecoveryRotationVetoed` | id of the proposal removed (the vetoed one or a later one) and nonce consumed by the veto |
| Guardian | `VaultPaused`, `VaultUnpaused` | none |
| Removed without execution | `QueuedActionCancelled(action, queuedId, reason, cancelledBy)` | `queuedId` of the removed entry |

`QueuedActionCancelled.reason` is `Guardian` (0, `cancelledBy` is the guardian), `Superseded` (1, replaced by a later approval or proposal of the same kind), `SignerSetChanged` (2, removed by a rotation or recovery), `RecoveryAdmin` (3, `cancelledBy` is the recovery admin) or `GuardianChanged` (4, removed because a new guardian took office). `cancelledBy` is zero for the automatic reasons 1, 2 and 4. `action` is the control action that queued the entry, or `RECOVERY_ROTATION` for recovery proposals. A mixed limit change emits `LimitsUpdated` (the part applied now) and `LimitIncreaseQueued` with the same nonce: two different events for the two parts of one approval. Watchers should alert on every `*Queued` and `RecoveryRotationProposed` event. Note for the relayer: `resume` now emits `ResumeQueued`, and `VaultResumed` carries the queuing nonce when `executeResume` runs.

## Recovery of lost signer keys

If two of the three signer keys are lost, no quorum can rotate the signers and the vault would stay frozen. The immutable `recoveryAdmin` (intended: the XTC `TimelockController` owned by the 2-of-3 Safe, see `deployments/cronos.json`) can call `proposeRecoveryRotation(newSigners, newGuardian)`:

- the new set follows the usual signer rules; the new guardian must not be one of them, and neither may be the recovery admin;
- the proposal gets an id (`recoveryProposalCount`) and becomes executable by anyone with `executeRecoveryRotation(proposalId)` after `recoveryDelay`, within `QUEUE_GRACE_PERIOD`; a new proposal replaces the previous one and restarts the delay;
- the current quorum can veto it with `vetoRecoveryRotation(proposalId, …)` (action `CANCEL_RECOVERY`, payload bound to the id; it removes the pending proposal if its id is `proposalId` or later), except while the guardian holds the pause (`VetoDisabledWhilePaused`); after a veto the recovery admin cannot propose before `recoveryProposalBlockedUntil` (`recoveryDelay` later); an executed signer rotation removes it, but cannot execute while `recoveryProtected()`;
- the guardian can cancel with `cancelRecoveryRotation`, but at most once per `2 * recoveryDelay + limitIncreaseDelay` (`guardianRecoveryCancelAvailableAt`); the allowance is reset when a new guardian takes office. A guardian cancel bars new proposals for `recoveryDelay` (`recoveryProposalBlockedUntil`). A hostile guardian can therefore delay a recovery, never block it: the admin proposes again within `limitIncreaseDelay` after the bar ends, and that proposal executes before the guardian may cancel again. This requires the admin's own delay `T` to be shorter than `limitIncreaseDelay`;
- execution installs the new signers and the new guardian, increments `signerSetVersion`, removes every queued entry, emits `RecoveryRotationExecuted` (no governance nonce is consumed) and works while paused, so the new guardian can then unpause.

The recovery admin cannot release, pause, resume, change limits, rescue tokens or become a signer or the guardian. The path also covers stolen keys once the guardian holds the pause, since the veto is then disabled. Against a compromised recovery admin the defence is the quorum veto (outside a guardian pause): a decoy proposal can use up the guardian's single cancel, but the honest quorum vetoes the next one. A stolen quorum can no longer void a proposal instantly by rotating, because its rotation waits `limitIncreaseDelay` and the guardian can cancel it.

## Refund of an unsettled deposit

A deposit that Xitcoin cannot settle (for example because the chain refuses the recipient) is refunded with an ordinary `release`, without new contract code:

- `sourceBurnId = refundBurnId(depositId) = keccak256(abi.encode("XITCOIN_BRIDGE_REFUND_V1", depositId))`;
- `recipient` is the depositor from the `Deposited` event and `amount` the deposited amount;
- the quorum signs the usual `Release` message.

`processedBurns` makes the refund payable once. The tag keeps refund identifiers apart from native burn identifiers, which are hashes of different data. A refund counts toward the release limits like any other release; because `maxDepositAmount <= maxReleaseAmount`, any single deposit fits within one release.

The vault enforces only the one-refund-per-deposit rule. The recipient, the amount and the fact that the deposit was never settled are enforced off-chain by the signers: they must sign a refund only to the depositor, for the deposited amount, and only after Xitcoin has recorded the deposit as refunded and can never mint it.

## Build and tests

The project deliberately uses two Solidity compilers:

- `0.8.4` for the exact historical V1 source;
- `0.8.30` with EVM target `paris` for V2 and the vault.

```bash
npm ci
npm run audit:production
npm run compile
npm run test:vault
npm test
```

`npm test` also runs the Solidity fuzz and invariant suites in `test/foundry/`, including stateful attack simulations of the vault and the escrow. The properties they enforce are listed in [`test/foundry/INVARIANTS.md`](../test/foundry/INVARIANTS.md). A nightly workflow repeats them with larger campaigns and a fresh seed; set `SOLIDITY_FUZZ_SEED`, `SOLIDITY_FUZZ_RUNS`, `SOLIDITY_INVARIANT_RUNS` and `SOLIDITY_INVARIANT_DEPTH` to reproduce a nightly run locally.

The package lock is authoritative. Do not apply an automated breaking dependency rewrite to deployment tooling.

## Deployment controls

Deployment is a separate reviewed operation. Before any Cronos transaction:

1. confirm the canonical XTC proxy from `deployments/cronos.json` and the Cronos Explorer;
2. define three distinct bridge signer addresses and a separate guardian;
3. define conservative initial release limits and deposit limits consistent with the Xitcoin route (see [Limits](#limits));
4. set `GovernanceConfig`: `recoveryAdmin` = the XTC timelock (distinct from the guardian and the signers), `limitIncreaseDelay` longer than the timelock's 48 hours (at least 3 days, enforced on mainnet), `recoveryDelay` = 30 days (at least 7 days, enforced on mainnet); check by hand that the timelock delay `T` is shorter than `limitIncreaseDelay` (there is no mainnet deployment script to enforce it) and that no Safe owner behind the timelock is a bridge signer key or the guardian key; see [Containing two stolen keys](#containing-two-stolen-keys);
5. derive and record the route identifier;
6. reproduce the build from `package-lock.json`;
7. test construction on Cronos testnet;
8. verify the exact source and constructor arguments in Cronos Explorer;
9. perform deposits and releases with low-value test assets before considering a production route.

No private key, mnemonic, API key or RPC credential belongs in this repository.

## Isolated Cronos testnet deployment

The repository provides a fail-closed testnet deployment command. It accepts
only Cronos EVM Testnet chain ID `338`, deploys the fixed-supply `tXTC` test
asset and the vault for route
`XTC:CRONOS-TESTNET:338:XITCOIN-TESTNET-V2-1`, and writes a new local deployment
record with mode `0600`. The vault starts paused; the guardian lifts the pause,
or a 2-of-3 signer approval queues a resume executable after the limit
increase delay. It refuses Cronos mainnet chain ID `25`, duplicate
signers, a signer used as guardian or recovery admin, a guardian used as
recovery admin, unsafe release or deposit limits (including a maximum deposit
above the maximum release) or delays, an unfunded tCRO deployer and overwriting an earlier record.
Deposit limits default to `BRIDGE_TESTNET_MAX_DEPOSIT=100`,
`BRIDGE_TESTNET_DAILY_DEPOSIT_LIMIT=500` and `BRIDGE_TESTNET_MAX_LOCKED=10000`
tXTC. `BRIDGE_TESTNET_RECOVERY_ADMIN` is required; the delays default to
`BRIDGE_TESTNET_LIMIT_INCREASE_DELAY=3600` and
`BRIDGE_TESTNET_RECOVERY_DELAY=86400` seconds. Set
`BRIDGE_TESTNET_RECOVERY_ADMIN_DELAY` to the recovery admin's own execution
delay (0 for a plain account); the plan refuses it unless it is shorter than
the limit increase delay.

The vault in service on Cronos testnet is
`0x69eAc16c379e4b088E17cA5781490d59DEd6114F` (`bridge_vault` in
`deployments/cronos-testnet.json`): the CREATE address of the deployer at
nonce 9, deployed on 2026-12-11 from the reviewed bytecode, with the deposit
limits, the delays, the recovery path, the guardian/signer separation and the
refusal of the vault and asset as recipients. The `xitcoin-testnet-v2-1`
chain refuses it and the tXTC token as outbound destinations
(`xitcoin-bridge-hardening-v3`).

The earlier vault `0x1c94273C0b199b139D82da3786C9eCbE189D5919`
(`previous_bridge_vaults`) was deployed from the earlier bytecode: no deposit
limits, a seven-argument constructor, no canonical-balance check in
`rescueForeignToken`, none of the delays, the recovery path, the
guardian/signer separation or the refusal of the vault and asset as
recipients. It is paused, holds no tXTC and is no longer used.

Use `.env.example` as a variable checklist, inject the values from a private
secret store, provide distinct test-only identities, and run only after an
independently reviewed transaction authorization:

```bash
npm ci
npm run test:testnet-deployment
npm run deploy:cronos-testnet
```

The generated record under `deployments/generated/` is intentionally ignored.
After explorer verification and review, publish a sanitized registry entry in a
separate pull request. A testnet deployment does not authorize route activation
or any mainnet operation.

## Explorer verification

Current Cronos Explorer endpoints are tracked separately from compilation because explorer APIs can change independently of contract source:

```text
Mainnet explorer: https://explorer.cronos.com
Mainnet API:      https://explorer-api.cronos.org/mainnet/api/v2
Testnet explorer: https://explorer.cronos.com/testnet
Testnet API:      https://explorer-api.cronos.org/testnet/api/v2
```

At deployment time, use the current supported Hardhat verification configuration and keep the explorer API key in an environment variable. If automated multi-source verification is rejected by the Explorer API, submit the identical standard compiler input through the Explorer interface and record the verified address and source hash in `deployments/cronos.json`.

No deployment address is canonical until it appears in the deployment registry on the default branch.
