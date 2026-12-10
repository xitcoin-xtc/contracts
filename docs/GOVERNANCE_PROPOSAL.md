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

- limit increases, guardian changes and signer rotations are queued for
  `limitIncreaseDelay` (constructor value, at least 24 hours in production)
  and executed by anyone afterwards; decreases, `resume` and rescue stay
  immediate; the guardian can cancel a queued limit increase or rotation but
  not its own replacement; the recovery admin can cancel all three kinds,
  including a guardian change (cancel-only); a new guardian starts with no
  pending increase or rotation;
- on Cronos mainnet the constructor enforces `limitIncreaseDelay >= 3 days`
  and `recoveryDelay >= 7 days`, so that the recovery admin's own 48-hour
  timelock delay is shorter than both;
- the immutable `recoveryAdmin` (the XTC timelock) can propose a new signer
  set and guardian that become executable after `recoveryDelay` (30 days in
  production); the current quorum can veto it, the guardian can cancel at
  most one proposal per `2 * recoveryDelay` (reset when the guardian
  changes), and the recovery admin has no other power beyond cancelling
  queued actions;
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
full delay under the new guardian. It can still
resume after a pause (not delayed, for availability), veto a recovery and
release up to the limits in force each day. Recovery covers lost keys. The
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

Today `resume` needs the same quorum and is immediate.

- Delay `resume` (for example 24 to 48 hours): a compromised quorum cannot
  unpause and release at once after the guardian has paused; the guardian
  could also be allowed to cancel a pending resume.
- Against: lengthens every legitimate outage, including false alarms.
- Require an independent role to co-approve `resume`: stronger, with the same
  availability cost as option 2.
- Keep releases paused but allow deposits (or the reverse) after a partial
  resume: finer control, more states to test and to explain to users.

## Decision needed

For the mainnet vault the owner should confirm the delay values and the
recovery admin, and decide whether options 2 and 4 should also be included,
and which existing key set (if any) holds a separate role. Each choice needs its own design review, tests and relayer
changes before implementation.
