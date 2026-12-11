# Bridge governance options

> **Partly implemented.** Option 1 (delayed limit increases, extended to
> guardian changes), delayed vault signer rotations and a recovery path for
> lost signer keys (option 3, vault part) are now in `CronosBridgeVault`; the vault is not yet deployed on Cronos
> mainnet. Options 2 and 4 and the escrow part of option 3 remain proposals
> that require an owner decision. Current behavior is documented in
> [`BRIDGE_VAULT.md`](BRIDGE_VAULT.md) and
> [`BOOTSTRAP_ESCROW.md`](BOOTSTRAP_ESCROW.md).

## Current state

In `CronosBridgeVault`, the same 2-of-3 signer quorum that approves releases
also approves every control action (resume, signer rotation, release limits,
deposit limits, guardian change and foreign-token rescue). Since the audit
fixes:

- limit increases, guardian changes, signer rotations and quorum resumes are
  queued for `limitIncreaseDelay` (constructor value, at least 3 days on
  mainnet) and executed by anyone afterwards; decreases and rescue stay
  immediate; the guardian can lift its own pause at once (`unpause`) and
  cancel a queued limit increase, rotation or resume, but not its own
  replacement; the recovery admin can cancel every kind, including a
  guardian change (cancel-only), at most once per kind every
  `2 * limitIncreaseDelay`; a new guardian starts with no pending increase
  or resume; a queued rotation and a queued guardian change are independent;
- on Cronos mainnet the constructor enforces `limitIncreaseDelay >= 3 days`
  and `recoveryDelay >= 7 days`, so that the recovery admin's own 48-hour
  timelock delay is shorter than both;
- the immutable `recoveryAdmin` (the XTC timelock) can propose a new signer
  set and guardian that become executable after `recoveryDelay` (30 days in
  production); the current quorum can veto it except while the guardian holds
  the pause, a veto or a guardian cancel bars new proposals for
  `recoveryDelay`, the guardian can cancel at most one proposal per
  `2 * recoveryDelay + limitIncreaseDelay` (reset when the
  guardian changes), rotations and guardian changes cannot execute while a
  recovery is under way during a guardian pause, and the recovery admin has
  no other power beyond rate-limited cancels;
- the guardian, the signers and the recovery admin are always distinct;
- `maxDepositAmount <= maxReleaseAmount`, and an unsettled deposit is
  refunded with an ordinary release under `refundBurnId(depositId)`;
- each step (applied, queued, executed, cancelled with a reason) has its own
  event, and the queue views report whether an entry is executable.

Stolen keys are contained, not prevented. A compromised quorum can no longer
raise limits, replace the guardian or rotate the signers in the same block as
a release: the guardian and the recovery admin have the whole delay to
cancel, and the guardian can pause. Replacing the guardian first does not
help: the recovery admin can cancel the change, and any increase restarts a
full delay under the new guardian. Once the guardian pauses, the stolen
quorum can neither lift the pause (its resume waits and is cancelled) nor
veto the recovery that replaces it. Before the pause it can release up to the
limits in force. The guardian and the recovery admin together could replace
the signers, so they must stay separate parties, and no Safe owner behind the
recovery admin may be a bridge signer key. The
pause deliberately stops deposits and releases together (see
`BRIDGE_VAULT.md`, Pause scope).

In `CronosBootstrapEscrow`, the three decision signers are immutable. The
180-day timeout refund guarantees that the reserve can leave, but only to the
fixed refund recipient.

The vault is not upgradeable, so any of the remaining options applies only to
a new deployment and changes its constructor and control interface. The
off-chain relayer depends on the release signature, the `Deposited` event and
the existing control encodings; the implemented changes kept all three and
added one action (`CANCEL_RECOVERY`), but changed the events and the meaning
of `rotateSigners` and `changeGuardian` (queued); further options should
also add rather than change.

## Options

### 1. Delay before limit increases take effect (implemented)

Implemented as described below, with the guardian change delayed too and a
per-deployment delay. Kept for the record of the trade-offs.

Increases to release or deposit limits are queued for a fixed delay (for
example 48 hours, matching the XTC timelock) and executed by anyone after it;
decreases and `pause` stay immediate.

- For: a compromised quorum cannot raise limits and drain faster within the
  delay; the guardian and watchers have time to pause.
- For: decreases, the defensive direction, keep working instantly.
- Against: legitimate increases (for example after higher demand) are slower;
  queued actions need cancellation rules and monitoring.
- Against: only useful if someone watches the queue and the guardian is
  independent of the quorum; the quorum can still change the guardian unless
  that change is delayed too.

### 2. Separate key or role for raising limits

Raising limits requires approval from a key or role distinct from the release
signers (for example the existing XTC Safe or timelock), while the signers
keep the ability to lower limits.

- For: compromise of the release signers alone no longer raises the exposure
  ceiling.
- For: combines well with option 1 (the separate role acts through a delay).
- Against: one more key set to secure, rotate and keep available; if it is
  lost, limits can never be raised again in that deployment.
- Against: adds a cross-system dependency (Safe or timelock availability)
  to routine operations.

### 3. Signer rotation

A vault rotation by the current quorum now waits `limitIncreaseDelay` and the
guardian can cancel it (implemented). When the quorum is lost, the recovery
admin's delayed rotation (implemented) restores it; escrow signers cannot be
rotated at all.

- Delay rotations in the vault (implemented): protects against a quorum
  handing control to new keys instantly, at the cost of slowing the response
  when one key is known to be compromised; the guardian can pause meanwhile.
- Require an independent role (option 2) to co-approve rotations: limits a
  compromised quorum, but makes recovery depend on that role.
- Escrow rotation: adding a quorum-approved rotation to a future escrow would
  help if one signer is lost, but not if two are lost, and it widens the
  escrow's attack surface during the private launch window. The 180-day
  timeout refund already covers loss of the quorum; a shorter timeout, or a
  rotation path controlled by the funding account, are alternatives with
  their own trust trade-offs.

### 4. Resume after pause

Implemented: a quorum `resume` is queued for `limitIncreaseDelay` and can be
cancelled by the guardian and the recovery admin; the guardian lifts its own
pause at once, so a false alarm costs no delay. Remaining options:

- Require an independent role to co-approve `resume`: stronger, with the same
  availability cost as option 2.
- Keep releases paused but allow deposits (or the reverse) after a partial
  resume: finer control, more states to test and to explain to users.

## Decision needed

For the mainnet vault the owner should confirm the delay values and the
recovery admin, and decide whether option 2 should also be included,
and which existing key set (if any) holds a separate role. Each choice needs its own design review, tests and relayer
changes before implementation.
