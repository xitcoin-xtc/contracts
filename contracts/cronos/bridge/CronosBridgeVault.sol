// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title CronosBridgeVault
/// @notice Locks canonical Cronos XTC and releases it after a quorum-signed
///         native Xitcoin burn attestation.
/// @dev This contract cannot mint or burn XTC and has no owner withdrawal.
///      Deposits are bounded by a per-deposit maximum, a daily limit and a
///      cap on the vault's total canonical balance. These limits are meant to
///      be configured no higher than the corresponding Xitcoin route limits
///      (`max_transfer_amount` and `max_outstanding_amount`), so that a
///      deposit the chain could not mint is rejected here instead of being
///      locked.
contract CronosBridgeVault is EIP712, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    string public constant EIP712_NAME = "Xitcoin Cronos Bridge Vault";
    string public constant EIP712_VERSION = "1";
    uint256 public constant SIGNATURE_THRESHOLD = 2;
    address public constant DEAD_ADDRESS =
        0x000000000000000000000000000000000000dEaD;

    bytes32 public constant RELEASE_TYPEHASH = keccak256(
        "Release(bytes32 sourceBurnId,address recipient,uint256 amount,uint64 signerSetVersion,uint256 deadline)"
    );
    bytes32 public constant CONTROL_TYPEHASH = keccak256(
        "Control(bytes32 action,bytes32 payloadHash,uint256 nonce,uint64 signerSetVersion,uint256 deadline)"
    );

    bytes32 public constant ACTION_RESUME = keccak256("RESUME");
    bytes32 public constant ACTION_ROTATE_SIGNERS =
        keccak256("ROTATE_SIGNERS");
    bytes32 public constant ACTION_UPDATE_LIMITS =
        keccak256("UPDATE_LIMITS");
    bytes32 public constant ACTION_CHANGE_GUARDIAN =
        keccak256("CHANGE_GUARDIAN");
    bytes32 public constant ACTION_RESCUE_FOREIGN_TOKEN =
        keccak256("RESCUE_FOREIGN_TOKEN");
    bytes32 public constant ACTION_UPDATE_DEPOSIT_LIMITS =
        keccak256("UPDATE_DEPOSIT_LIMITS");
    bytes32 public constant ACTION_CANCEL_RECOVERY =
        keccak256("CANCEL_RECOVERY");
    /// @notice Identifies recovery proposals in `QueuedActionCancelled`. It
    ///         is not a control action and is never signed.
    bytes32 public constant RECOVERY_ROTATION = keccak256("RECOVERY_ROTATION");

    /// @notice Window after `executableAt` in which a queued action can still
    ///         be executed. A queued action not executed in time lapses.
    uint256 public constant QUEUE_GRACE_PERIOD = 14 days;
    /// @notice Upper bound for the constructor delays.
    uint256 public constant MAX_DELAY = 365 days;
    /// @notice Cronos mainnet chain ID, on which the minimum delays apply.
    uint256 public constant CRONOS_MAINNET_CHAIN_ID = 25;
    /// @notice Minimum `limitIncreaseDelay` on Cronos mainnet. It must exceed
    ///         the recovery admin's own execution delay (48 hours for the XTC
    ///         timelock) so that the recovery admin can cancel in time.
    uint256 public constant MIN_MAINNET_LIMIT_INCREASE_DELAY = 3 days;
    /// @notice Minimum `recoveryDelay` on Cronos mainnet.
    uint256 public constant MIN_MAINNET_RECOVERY_DELAY = 7 days;

    /// @notice Where a queued action stands. `None`: nothing queued.
    ///         `Waiting`: delay not over. `Ready`: executable now (limit
    ///         increases also need the vault to be unpaused). `Expired`: the
    ///         grace period is over; it can only be replaced or cancelled.
    enum QueueState {
        None,
        Waiting,
        Ready,
        Expired
    }

    /// @notice Why a queued action was removed without being executed.
    ///         `Guardian`: cancelled by the guardian (`cancelledBy`).
    ///         `Superseded`: replaced by a later approval or proposal of the
    ///         same kind. `SignerSetChanged`: the signer set changed, so the
    ///         approval of the previous set no longer applies.
    ///         `RecoveryAdmin`: cancelled by the recovery admin
    ///         (`cancelledBy`). `GuardianChanged`: a new guardian took office,
    ///         and every pending increase or rotation restarts under it.
    enum CancelReason {
        Guardian,
        Superseded,
        SignerSetChanged,
        RecoveryAdmin,
        GuardianChanged
    }

    IERC20 public immutable asset;
    bytes32 public immutable routeId;
    /// @notice Minimum wait between a quorum approving a limit increase, a
    ///         guardian change or a signer rotation and its effect.
    uint256 public immutable limitIncreaseDelay;
    /// @notice Account allowed to propose a new signer set and guardian when
    ///         two signer keys are lost (intended: the XTC timelock controlled
    ///         by the 2-of-3 Safe). It can do nothing else: no release, no
    ///         limit, no pause. It is never a signer or the guardian.
    address public immutable recoveryAdmin;
    /// @notice Wait between a recovery proposal and its execution.
    uint256 public immutable recoveryDelay;

    /// @dev Constructor settings for the delays and the recovery path.
    ///      `limitIncreaseDelay` must be non-zero and `recoveryDelay` at least
    ///      as long; both at most `MAX_DELAY`.
    struct GovernanceConfig {
        uint256 limitIncreaseDelay;
        address recoveryAdmin;
        uint256 recoveryDelay;
    }

    /// @dev `id` is the governance nonce consumed by the approval that
    ///      queued the action, or the recovery proposal number.
    ///      `executableAt` is zero when the slot is empty.
    struct QueueSlot {
        uint256 id;
        uint64 signerSetVersion;
        uint256 executableAt;
    }

    struct QueuedReleaseLimits {
        QueueSlot slot;
        uint256 maxReleaseAmount;
        uint256 dailyReleaseLimit;
    }

    struct QueuedDepositLimits {
        QueueSlot slot;
        uint256 maxDepositAmount;
        uint256 dailyDepositLimit;
        uint256 maxLockedAmount;
    }

    struct QueuedGuardianChange {
        QueueSlot slot;
        address newGuardian;
    }

    struct QueuedSignerRotation {
        QueueSlot slot;
        address[3] newSigners;
    }

    struct QueuedRecovery {
        QueueSlot slot;
        address[3] newSigners;
        address newGuardian;
    }

    address[3] private _signers;
    mapping(address signer => bool enabled) public isSigner;
    uint64 public signerSetVersion;

    address public guardian;
    uint256 public governanceNonce;
    uint256 public depositNonce;

    uint256 public maxReleaseAmount;
    uint256 public dailyReleaseLimit;
    uint256 public releaseDay;
    uint256 public releasedToday;

    /// @notice Largest amount accepted by a single deposit. Never above
    ///         `maxReleaseAmount`, so any deposit can be refunded.
    uint256 public maxDepositAmount;
    /// @notice Largest total accepted by deposits within one UTC day
    ///         (`block.timestamp / 1 days`).
    uint256 public dailyDepositLimit;
    /// @notice Largest canonical balance the vault may hold after a deposit.
    /// @dev Compared with `asset.balanceOf(address(this))`, so direct
    ///      transfers (donations) and any bootstrap reserve count toward it.
    uint256 public maxLockedAmount;
    uint256 public depositDay;
    uint256 public depositedToday;

    mapping(bytes32 sourceBurnId => bool processed) public processedBurns;

    /// @notice Number of recovery proposals made so far; the latest one is
    ///         `recoveryProposalCount`.
    uint256 public recoveryProposalCount;
    /// @notice Last time the guardian cancelled a recovery proposal.
    uint256 public lastGuardianRecoveryCancelAt;

    QueuedReleaseLimits private _releaseQueue;
    QueuedDepositLimits private _depositQueue;
    QueuedGuardianChange private _guardianQueue;
    QueuedSignerRotation private _rotationQueue;
    QueuedRecovery private _recoveryQueue;

    error InvalidAddress();
    error InvalidAmount();
    error InvalidRoute();
    error InvalidSignerSet();
    error InvalidSignerSetVersion();
    error InvalidNonce();
    error SignatureExpired();
    error InsufficientSignatures();
    error DuplicateSignature();
    error UnauthorizedSigner();
    error UnauthorizedGuardian();
    error BurnAlreadyProcessed();
    error ReleaseLimitExceeded();
    error DailyLimitExceeded();
    error InsufficientLiquidity();
    error UnsupportedTokenBehavior();
    error CanonicalAssetRescueForbidden();
    error InvalidDepositLimits();
    error DepositLimitExceeded();
    error DailyDepositLimitExceeded();
    error LockedAmountCapExceeded();
    error GuardianIsSigner();
    error GuardianIsRecoveryAdmin();
    error RecoveryAdminIsSigner();
    error InvalidDelay();
    error NothingQueued();
    error QueuedNonceMismatch();
    error QueueDelayNotElapsed();
    error QueuedActionExpired();
    error QueuedActionStale();
    error UnauthorizedRecoveryAdmin();
    error GuardianCancelLimitReached();
    error UnauthorizedCanceller();

    event Deposited(
        bytes32 indexed depositId,
        bytes32 indexed routeId,
        address indexed depositor,
        address recipient,
        uint256 amount,
        uint256 nonce
    );
    event Released(
        bytes32 indexed sourceBurnId,
        address indexed recipient,
        uint256 amount,
        uint64 signerSetVersion
    );
    event VaultPaused(address indexed guardian);
    event VaultResumed(uint256 indexed governanceNonce);
    event ForeignTokenRescued(
        address indexed token,
        address indexed recipient,
        uint256 amount,
        uint256 governanceNonce
    );

    /// @notice Release limits applied by the approval that consumed
    ///         `governanceNonce`, in that same transaction.
    event LimitsUpdated(
        uint256 maxReleaseAmount,
        uint256 dailyReleaseLimit,
        uint256 governanceNonce
    );
    event LimitIncreaseQueued(
        uint256 maxReleaseAmount,
        uint256 dailyReleaseLimit,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    /// @notice Release limits applied from the queue; `queuedNonce` was
    ///         consumed earlier by the approval that queued them.
    event LimitIncreaseExecuted(
        uint256 maxReleaseAmount,
        uint256 dailyReleaseLimit,
        uint256 indexed queuedNonce
    );

    event DepositLimitsUpdated(
        uint256 maxDepositAmount,
        uint256 dailyDepositLimit,
        uint256 maxLockedAmount,
        uint256 governanceNonce
    );
    event DepositLimitIncreaseQueued(
        uint256 maxDepositAmount,
        uint256 dailyDepositLimit,
        uint256 maxLockedAmount,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    event DepositLimitIncreaseExecuted(
        uint256 maxDepositAmount,
        uint256 dailyDepositLimit,
        uint256 maxLockedAmount,
        uint256 indexed queuedNonce
    );

    event GuardianChangeQueued(
        address indexed newGuardian,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    /// @notice The approval that consumed `governanceNonce` named the current
    ///         guardian: nothing is queued.
    event GuardianChangeWithdrawn(uint256 indexed governanceNonce);
    event GuardianChangeExecuted(
        address indexed previousGuardian,
        address indexed newGuardian,
        uint256 indexed queuedNonce
    );

    event SignerRotationQueued(
        address signerOne,
        address signerTwo,
        address signerThree,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    event SignerRotationExecuted(
        uint64 indexed signerSetVersion,
        address signerOne,
        address signerTwo,
        address signerThree,
        uint256 indexed queuedNonce
    );

    event RecoveryRotationProposed(
        uint256 indexed proposalId,
        address signerOne,
        address signerTwo,
        address signerThree,
        address newGuardian,
        uint256 executableAt
    );
    /// @notice The current quorum cancelled `proposalId` with the approval
    ///         that consumed `governanceNonce`.
    event RecoveryRotationVetoed(
        uint256 indexed proposalId,
        uint256 indexed governanceNonce
    );
    /// @notice Signers and guardian replaced by a recovery proposal. No
    ///         governance nonce is consumed.
    event RecoveryRotationExecuted(
        uint256 indexed proposalId,
        uint64 indexed signerSetVersion,
        address signerOne,
        address signerTwo,
        address signerThree,
        address newGuardian
    );

    /// @notice A queued action was removed without being executed. `action`
    ///         is the control action that queued it (or `RECOVERY_ROTATION`),
    ///         `queuedId` its queuing nonce (or recovery proposal id).
    ///         `cancelledBy` is the guardian for `CancelReason.Guardian`, the
    ///         recovery admin for `CancelReason.RecoveryAdmin` and the zero
    ///         address for the automatic reasons.
    event QueuedActionCancelled(
        bytes32 indexed action,
        uint256 indexed queuedId,
        CancelReason reason,
        address cancelledBy
    );

    constructor(
        IERC20 canonicalAsset,
        bytes32 canonicalRouteId,
        address[3] memory initialSigners,
        address initialGuardian,
        uint256 initialMaxReleaseAmount,
        uint256 initialDailyReleaseLimit,
        uint256 initialMaxDepositAmount,
        uint256 initialDailyDepositLimit,
        uint256 initialMaxLockedAmount,
        bool startPaused,
        GovernanceConfig memory governance
    ) EIP712(EIP712_NAME, EIP712_VERSION) {
        if (address(canonicalAsset) == address(0)) revert InvalidAddress();
        if (canonicalRouteId == bytes32(0)) revert InvalidRoute();
        if (
            governance.limitIncreaseDelay == 0 ||
            governance.recoveryDelay < governance.limitIncreaseDelay ||
            governance.recoveryDelay > MAX_DELAY
        ) revert InvalidDelay();
        if (
            block.chainid == CRONOS_MAINNET_CHAIN_ID &&
            (governance.limitIncreaseDelay < MIN_MAINNET_LIMIT_INCREASE_DELAY ||
                governance.recoveryDelay < MIN_MAINNET_RECOVERY_DELAY)
        ) revert InvalidDelay();
        _validateLimits(initialMaxReleaseAmount, initialDailyReleaseLimit);
        _validateDepositLimits(
            initialMaxDepositAmount,
            initialDailyDepositLimit,
            initialMaxLockedAmount
        );
        if (initialMaxDepositAmount > initialMaxReleaseAmount) {
            revert InvalidDepositLimits();
        }

        asset = canonicalAsset;
        routeId = canonicalRouteId;
        limitIncreaseDelay = governance.limitIncreaseDelay;
        recoveryDelay = governance.recoveryDelay;
        // Validated after `asset` is set: the rule also refuses the asset.
        if (!_isValidRecipient(governance.recoveryAdmin)) {
            revert InvalidAddress();
        }
        recoveryAdmin = governance.recoveryAdmin;
        maxReleaseAmount = initialMaxReleaseAmount;
        dailyReleaseLimit = initialDailyReleaseLimit;
        maxDepositAmount = initialMaxDepositAmount;
        dailyDepositLimit = initialDailyDepositLimit;
        maxLockedAmount = initialMaxLockedAmount;

        _validateSigners(initialSigners);
        _requireSeparation(initialSigners, initialGuardian);
        guardian = initialGuardian;
        _setSigners(initialSigners);
        signerSetVersion = 1;
        if (startPaused) _pause();
    }

    /// @notice Returns the current bridge signer set.
    function signers() external view returns (address[3] memory) {
        return _signers;
    }

    /// @notice Burn identifier under which an unsettled deposit is refunded.
    /// @dev A deposit that Xitcoin cannot settle (for example a recipient the
    ///      chain refuses) is refunded through the ordinary `release`, signed
    ///      by the quorum with this value as `sourceBurnId`, the depositor as
    ///      recipient and the deposited amount. `processedBurns` then allows
    ///      at most one refund per deposit. The tag keeps these identifiers
    ///      apart from native burn identifiers. The vault cannot check the
    ///      recipient, the amount or that the deposit was never settled: the
    ///      signers enforce these off-chain and must sign a refund only once
    ///      Xitcoin has recorded the deposit as refunded and will never mint
    ///      it. Because `maxDepositAmount <= maxReleaseAmount` always holds,
    ///      any single deposit can be refunded without raising a limit.
    function refundBurnId(bytes32 depositId) external pure returns (bytes32) {
        return keccak256(abi.encode("XITCOIN_BRIDGE_REFUND_V1", depositId));
    }

    /// @notice Returns the canonical XTC currently available for releases.
    function availableLiquidity() external view returns (uint256) {
        return asset.balanceOf(address(this));
    }

    /// @notice Locks canonical Cronos XTC for a recipient on Xitcoin.
    /// @dev Reverts if `amount` exceeds `maxDepositAmount`, if the UTC-day
    ///      deposit total would exceed `dailyDepositLimit`, or if the vault's
    ///      canonical balance after the deposit would exceed `maxLockedAmount`.
    function deposit(
        uint256 amount,
        address recipient
    ) external whenNotPaused nonReentrant returns (bytes32 depositId) {
        if (amount == 0) revert InvalidAmount();
        if (!_isValidRecipient(recipient)) revert InvalidAddress();
        if (amount > maxDepositAmount) revert DepositLimitExceeded();

        uint256 balanceBefore = asset.balanceOf(address(this));
        // amount <= maxDepositAmount <= maxLockedAmount, so this cannot
        // underflow. The exact-delta check below guarantees that the balance
        // after the transfer equals balanceBefore + amount.
        if (balanceBefore > maxLockedAmount - amount) {
            revert LockedAmountCapExceeded();
        }
        _applyDailyDepositLimit(amount);

        asset.safeTransferFrom(msg.sender, address(this), amount);
        uint256 balanceAfter = asset.balanceOf(address(this));

        if (balanceAfter - balanceBefore != amount) {
            revert UnsupportedTokenBehavior();
        }

        uint256 nonce = ++depositNonce;
        depositId = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                routeId,
                msg.sender,
                recipient,
                amount,
                nonce
            )
        );

        emit Deposited(
            depositId,
            routeId,
            msg.sender,
            recipient,
            amount,
            nonce
        );
    }

    /// @notice Releases locked Cronos XTC after a quorum-signed Xitcoin burn.
    function release(
        bytes32 sourceBurnId,
        address recipient,
        uint256 amount,
        uint64 releaseSignerSetVersion,
        uint256 deadline,
        bytes[] calldata signatures
    ) external whenNotPaused nonReentrant {
        if (sourceBurnId == bytes32(0)) revert InvalidRoute();
        if (!_isValidRecipient(recipient)) revert InvalidAddress();
        if (amount == 0) revert InvalidAmount();
        if (processedBurns[sourceBurnId]) revert BurnAlreadyProcessed();
        if (releaseSignerSetVersion != signerSetVersion) {
            revert InvalidSignerSetVersion();
        }
        if (block.timestamp > deadline) revert SignatureExpired();
        if (amount > maxReleaseAmount) revert ReleaseLimitExceeded();

        _applyDailyLimit(amount);

        uint256 vaultBalanceBefore = asset.balanceOf(address(this));
        if (vaultBalanceBefore < amount) {
            revert InsufficientLiquidity();
        }
        uint256 recipientBalanceBefore = asset.balanceOf(recipient);

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    RELEASE_TYPEHASH,
                    sourceBurnId,
                    recipient,
                    amount,
                    releaseSignerSetVersion,
                    deadline
                )
            )
        );
        _verifyQuorum(digest, signatures);

        processedBurns[sourceBurnId] = true;
        asset.safeTransfer(recipient, amount);
        uint256 vaultBalanceAfter = asset.balanceOf(address(this));
        uint256 recipientBalanceAfter = asset.balanceOf(recipient);
        // A successful ERC20 return value alone does not establish exact delivery.
        // Revert the replay marker, daily accounting and token effects together.
        if (
            vaultBalanceAfter > vaultBalanceBefore ||
            vaultBalanceBefore - vaultBalanceAfter != amount ||
            recipientBalanceAfter < recipientBalanceBefore ||
            recipientBalanceAfter - recipientBalanceBefore != amount
        ) revert UnsupportedTokenBehavior();

        emit Released(
            sourceBurnId,
            recipient,
            amount,
            releaseSignerSetVersion
        );
    }

    /// @notice Allows the guardian to stop deposits and releases immediately.
    function pause() external {
        if (msg.sender != guardian) revert UnauthorizedGuardian();
        _pause();
        emit VaultPaused(msg.sender);
    }

    /// @notice Resumes the vault after current bridge signer approval.
    function resume(
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external whenPaused {
        uint256 consumedNonce = _authorizeControl(
            ACTION_RESUME,
            bytes32(0),
            nonce,
            deadline,
            signatures
        );
        _unpause();
        emit VaultResumed(consumedNonce);
    }


    // ------------------------------------------------------------------
    // Governance: delays and containment
    //
    // A quorum approval that raises a limit, replaces the guardian or rotates
    // the signers is queued for `limitIncreaseDelay` and can be executed by
    // anyone afterwards. During the delay the guardian can cancel a queued
    // limit increase or signer rotation and pause, and the recovery admin can
    // cancel any of the three, including a guardian change. When a new
    // guardian takes office, every pending increase and rotation is dropped,
    // so the new guardian (and the recovery admin) always have a full delay.
    // Stolen signer keys are therefore contained by the delays, the guardian
    // and the recovery admin, not prevented: two stolen keys can still
    // release up to the limits in force, resume after a pause and veto a
    // recovery proposal. Recovery covers lost keys.
    // ------------------------------------------------------------------

    /// @notice Queues a rotation of all three bridge signers approved by the
    ///         current quorum.
    /// @dev Executed with `executeSignerRotation` after `limitIncreaseDelay`.
    ///      The guardian can cancel it; a later rotation approval replaces
    ///      it; a recovery voids it. The new set must keep the guardian and
    ///      the recovery admin outside the signers.
    function rotateSigners(
        address[3] calldata newSigners,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _validateSigners(newSigners);
        _requireSeparation(newSigners, guardian);
        uint256 consumedNonce = _authorizeControl(
            ACTION_ROTATE_SIGNERS,
            keccak256(abi.encode(newSigners)),
            nonce,
            deadline,
            signatures
        );
        _queueSignerRotation(newSigners, consumedNonce);
    }

    /// @notice Applies a queued signer rotation once its delay has passed.
    ///         Anyone may call it, also while the vault is paused.
    /// @param queuedNonce Governance nonce that queued the rotation.
    function executeSignerRotation(uint256 queuedNonce) external {
        QueuedSignerRotation memory queued = _rotationQueue;
        _checkQueued(queued.slot, queuedNonce);
        _requireSeparation(queued.newSigners, guardian);
        delete _rotationQueue;
        _replaceSigners(queued.newSigners);
        emit SignerRotationExecuted(
            signerSetVersion,
            queued.newSigners[0],
            queued.newSigners[1],
            queued.newSigners[2],
            queuedNonce
        );
    }

    /// @notice Lets the guardian or the recovery admin cancel a queued signer
    ///         rotation.
    function cancelSignerRotation() external {
        CancelReason reason = _cancellerReason();
        if (_rotationQueue.slot.executableAt == 0) revert NothingQueued();
        _dropRotation(reason);
    }

    /// @notice Updates per-release and daily release limits by signer quorum.
    /// @dev A change that raises neither value takes effect immediately. A
    ///      change that raises either value is queued for `limitIncreaseDelay`
    ///      and executed with `executeLimitIncrease`; meanwhile the lower of
    ///      the current and requested value applies to each limit, so the
    ///      decreasing part never waits. Any later call replaces a queued
    ///      increase, and the guardian can cancel it. `newMaxReleaseAmount`
    ///      must not be below `maxDepositAmount`.
    function updateLimits(
        uint256 newMaxReleaseAmount,
        uint256 newDailyReleaseLimit,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _validateLimits(newMaxReleaseAmount, newDailyReleaseLimit);
        if (newMaxReleaseAmount < maxDepositAmount) revert InvalidAmount();
        uint256 consumedNonce = _authorizeControl(
            ACTION_UPDATE_LIMITS,
            keccak256(
                abi.encode(newMaxReleaseAmount, newDailyReleaseLimit)
            ),
            nonce,
            deadline,
            signatures
        );
        _applyOrQueueReleaseLimits(
            newMaxReleaseAmount,
            newDailyReleaseLimit,
            consumedNonce
        );
    }

    /// @notice Applies a queued release limit increase once its delay has
    ///         passed. Anyone may call it; the values were approved by quorum.
    /// @param queuedNonce Governance nonce that queued the increase.
    function executeLimitIncrease(uint256 queuedNonce) external whenNotPaused {
        QueuedReleaseLimits memory queued = _releaseQueue;
        _checkQueued(queued.slot, queuedNonce);
        if (queued.maxReleaseAmount < maxDepositAmount) revert InvalidAmount();
        delete _releaseQueue;
        maxReleaseAmount = queued.maxReleaseAmount;
        dailyReleaseLimit = queued.dailyReleaseLimit;
        emit LimitIncreaseExecuted(
            queued.maxReleaseAmount,
            queued.dailyReleaseLimit,
            queuedNonce
        );
    }

    /// @notice Lets the guardian or the recovery admin cancel a queued release
    ///         limit increase.
    function cancelLimitIncrease() external {
        CancelReason reason = _cancellerReason();
        if (_releaseQueue.slot.executableAt == 0) revert NothingQueued();
        _dropRelease(reason);
    }

    /// @notice Updates per-deposit, daily deposit and total locked limits by
    ///         signer quorum.
    /// @dev A change that raises none of the three values takes effect
    ///      immediately; one that raises any of them is queued exactly like
    ///      `updateLimits` and executed with `executeDepositLimitIncrease`.
    ///      Neither path resets the current day's deposit total. A cap below
    ///      the current balance is accepted and blocks deposits until releases
    ///      bring the balance back under it. `newMaxDepositAmount` must not
    ///      exceed `maxReleaseAmount`, at approval and at execution.
    function updateDepositLimits(
        uint256 newMaxDepositAmount,
        uint256 newDailyDepositLimit,
        uint256 newMaxLockedAmount,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _validateDepositLimits(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount
        );
        if (newMaxDepositAmount > maxReleaseAmount) {
            revert InvalidDepositLimits();
        }
        uint256 consumedNonce = _authorizeControl(
            ACTION_UPDATE_DEPOSIT_LIMITS,
            keccak256(
                abi.encode(
                    newMaxDepositAmount,
                    newDailyDepositLimit,
                    newMaxLockedAmount
                )
            ),
            nonce,
            deadline,
            signatures
        );
        _applyOrQueueDepositLimits(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount,
            consumedNonce
        );
    }

    /// @notice Applies a queued deposit limit increase once its delay has
    ///         passed. Anyone may call it.
    /// @param queuedNonce Governance nonce that queued the increase.
    function executeDepositLimitIncrease(
        uint256 queuedNonce
    ) external whenNotPaused {
        QueuedDepositLimits memory queued = _depositQueue;
        _checkQueued(queued.slot, queuedNonce);
        if (queued.maxDepositAmount > maxReleaseAmount) {
            revert InvalidDepositLimits();
        }
        delete _depositQueue;
        maxDepositAmount = queued.maxDepositAmount;
        dailyDepositLimit = queued.dailyDepositLimit;
        maxLockedAmount = queued.maxLockedAmount;
        emit DepositLimitIncreaseExecuted(
            queued.maxDepositAmount,
            queued.dailyDepositLimit,
            queued.maxLockedAmount,
            queuedNonce
        );
    }

    /// @notice Lets the guardian or the recovery admin cancel a queued deposit
    ///         limit increase.
    function cancelDepositLimitIncrease() external {
        CancelReason reason = _cancellerReason();
        if (_depositQueue.slot.executableAt == 0) revert NothingQueued();
        _dropDeposit(reason);
    }

    /// @notice Lets the recovery admin cancel a queued guardian change. The
    ///         guardian itself cannot: a lost or hostile guardian must stay
    ///         replaceable by the quorum.
    function cancelGuardianChange() external {
        if (msg.sender != recoveryAdmin) revert UnauthorizedCanceller();
        if (_guardianQueue.slot.executableAt == 0) revert NothingQueued();
        _dropGuardianChange(CancelReason.RecoveryAdmin);
    }

    /// @notice Queues a guardian change approved by signer quorum.
    /// @dev The change takes effect through `executeGuardianChange` after
    ///      `limitIncreaseDelay`, so a quorum cannot replace the guardian and
    ///      raise limits before the current guardian can react. Any later call
    ///      replaces the queued change; approving the current guardian
    ///      withdraws it. The guardian cannot cancel its own replacement, so
    ///      a lost or hostile guardian can always be replaced by the quorum;
    ///      the recovery admin can cancel it (`cancelGuardianChange`). When it
    ///      executes, queued limit increases and signer rotations are dropped
    ///      and the guardian's recovery-cancel allowance is reset.
    function changeGuardian(
        address newGuardian,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _requireSeparation(_signers, newGuardian);
        uint256 consumedNonce = _authorizeControl(
            ACTION_CHANGE_GUARDIAN,
            keccak256(abi.encode(newGuardian)),
            nonce,
            deadline,
            signatures
        );

        _dropGuardianChange(CancelReason.Superseded);
        if (newGuardian == guardian) {
            emit GuardianChangeWithdrawn(consumedNonce);
            return;
        }
        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        _guardianQueue = QueuedGuardianChange({
            slot: QueueSlot(consumedNonce, signerSetVersion, executableAt),
            newGuardian: newGuardian
        });
        emit GuardianChangeQueued(newGuardian, consumedNonce, executableAt);
    }

    /// @notice Applies a queued guardian change once its delay has passed.
    ///         Anyone may call it, also while the vault is paused.
    /// @param queuedNonce Governance nonce that queued the change.
    function executeGuardianChange(uint256 queuedNonce) external {
        QueuedGuardianChange memory queued = _guardianQueue;
        _checkQueued(queued.slot, queuedNonce);
        _requireSeparation(_signers, queued.newGuardian);
        delete _guardianQueue;

        address previousGuardian = guardian;
        _installGuardian(queued.newGuardian);
        emit GuardianChangeExecuted(
            previousGuardian,
            queued.newGuardian,
            queuedNonce
        );
    }

    // ------------------------------------------------------------------
    // Recovery of lost signer keys
    // ------------------------------------------------------------------

    /// @notice Proposes a new signer set and guardian without the signer
    ///         quorum, for the case where two signer keys are lost.
    /// @dev Only `recoveryAdmin`. Executable by anyone after `recoveryDelay`,
    ///      within `QUEUE_GRACE_PERIOD`. The current quorum can veto it at any
    ///      time; the guardian can cancel at most one proposal per
    ///      `2 * recoveryDelay` (reset when the guardian changes), so a hostile
    ///      guardian can delay a recovery but not block it, and the proposal
    ///      replaces that guardian. The recovery admin's own execution delay
    ///      must be shorter than `recoveryDelay`. Against a compromised
    ///      recovery admin, the defence is the quorum veto. A signer
    ///      rotation executed in between voids it. A new proposal replaces the
    ///      previous one and restarts the delay.
    function proposeRecoveryRotation(
        address[3] calldata newSigners,
        address newGuardian
    ) external {
        if (msg.sender != recoveryAdmin) revert UnauthorizedRecoveryAdmin();
        _validateSigners(newSigners);
        _requireSeparation(newSigners, newGuardian);

        _dropRecovery(CancelReason.Superseded);
        uint256 proposalId = ++recoveryProposalCount;
        uint256 executableAt = block.timestamp + recoveryDelay;
        _recoveryQueue = QueuedRecovery({
            slot: QueueSlot(proposalId, signerSetVersion, executableAt),
            newSigners: newSigners,
            newGuardian: newGuardian
        });
        emit RecoveryRotationProposed(
            proposalId,
            newSigners[0],
            newSigners[1],
            newSigners[2],
            newGuardian,
            executableAt
        );
    }

    /// @notice Applies a recovery proposal once its delay has passed: the
    ///         signers and the guardian are replaced. Anyone may call it, also
    ///         while the vault is paused, so the new quorum can then resume.
    function executeRecoveryRotation(uint256 proposalId) external {
        QueuedRecovery memory queued = _recoveryQueue;
        _checkQueued(queued.slot, proposalId);
        _requireSeparation(queued.newSigners, queued.newGuardian);
        delete _recoveryQueue;

        _replaceSigners(queued.newSigners);
        _installGuardian(queued.newGuardian);
        emit RecoveryRotationExecuted(
            proposalId,
            signerSetVersion,
            queued.newSigners[0],
            queued.newSigners[1],
            queued.newSigners[2],
            queued.newGuardian
        );
    }

    /// @notice Lets the guardian cancel a recovery proposal, at most once per
    ///         `2 * recoveryDelay`.
    function cancelRecoveryRotation() external {
        _onlyGuardian();
        if (_recoveryQueue.slot.executableAt == 0) revert NothingQueued();
        uint256 last = lastGuardianRecoveryCancelAt;
        if (last != 0 && block.timestamp < last + 2 * recoveryDelay) {
            revert GuardianCancelLimitReached();
        }
        lastGuardianRecoveryCancelAt = block.timestamp;
        _dropRecovery(CancelReason.Guardian);
    }

    /// @notice Lets the current signer quorum cancel the pending recovery
    ///         proposal. The approval binds the proposal id:
    ///         `payloadHash = keccak256(abi.encode(proposalId))`.
    function vetoRecoveryRotation(
        uint256 proposalId,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        QueueSlot memory slot = _recoveryQueue.slot;
        if (slot.executableAt == 0) revert NothingQueued();
        if (slot.id != proposalId) revert QueuedNonceMismatch();
        uint256 consumedNonce = _authorizeControl(
            ACTION_CANCEL_RECOVERY,
            keccak256(abi.encode(proposalId)),
            nonce,
            deadline,
            signatures
        );
        delete _recoveryQueue;
        emit RecoveryRotationVetoed(proposalId, consumedNonce);
    }

    // ------------------------------------------------------------------
    // Queue views. `state` is computed now; entries voided by a signer-set
    // change are removed when the set changes.
    // ------------------------------------------------------------------

    /// @notice Queued release limit increase.
    function queuedReleaseLimits()
        external
        view
        returns (
            uint256 newMaxReleaseAmount,
            uint256 newDailyReleaseLimit,
            uint256 queuedNonce,
            uint256 executableAt,
            QueueState state
        )
    {
        QueuedReleaseLimits memory q = _releaseQueue;
        return (
            q.maxReleaseAmount,
            q.dailyReleaseLimit,
            q.slot.id,
            q.slot.executableAt,
            _queueState(q.slot)
        );
    }

    /// @notice Queued deposit limit increase.
    function queuedDepositLimits()
        external
        view
        returns (
            uint256 newMaxDepositAmount,
            uint256 newDailyDepositLimit,
            uint256 newMaxLockedAmount,
            uint256 queuedNonce,
            uint256 executableAt,
            QueueState state
        )
    {
        QueuedDepositLimits memory q = _depositQueue;
        return (
            q.maxDepositAmount,
            q.dailyDepositLimit,
            q.maxLockedAmount,
            q.slot.id,
            q.slot.executableAt,
            _queueState(q.slot)
        );
    }

    /// @notice Queued guardian change.
    function queuedGuardianChange()
        external
        view
        returns (
            address newGuardian,
            uint256 queuedNonce,
            uint256 executableAt,
            QueueState state
        )
    {
        QueuedGuardianChange memory q = _guardianQueue;
        return (
            q.newGuardian,
            q.slot.id,
            q.slot.executableAt,
            _queueState(q.slot)
        );
    }

    /// @notice Queued signer rotation.
    function queuedSignerRotation()
        external
        view
        returns (
            address[3] memory newSigners,
            uint256 queuedNonce,
            uint256 executableAt,
            QueueState state
        )
    {
        QueuedSignerRotation memory q = _rotationQueue;
        return (
            q.newSigners,
            q.slot.id,
            q.slot.executableAt,
            _queueState(q.slot)
        );
    }

    /// @notice Pending recovery proposal.
    function queuedRecovery()
        external
        view
        returns (
            uint256 proposalId,
            address[3] memory newSigners,
            address newGuardian,
            uint256 executableAt,
            QueueState state
        )
    {
        QueuedRecovery memory q = _recoveryQueue;
        return (
            q.slot.id,
            q.newSigners,
            q.newGuardian,
            q.slot.executableAt,
            _queueState(q.slot)
        );
    }

    /// @notice Earliest time the guardian may cancel a recovery proposal.
    function guardianRecoveryCancelAvailableAt()
        external
        view
        returns (uint256)
    {
        uint256 last = lastGuardianRecoveryCancelAt;
        return last == 0 ? 0 : last + 2 * recoveryDelay;
    }

    /// @notice Recovers an unrelated ERC-20 sent to the vault by mistake.
    /// @dev Canonical XTC can never be transferred through this function: the
    ///      canonical address is refused, and the call reverts if the vault's
    ///      canonical balance changes, which also covers a token address that
    ///      shares the canonical asset's balance ledger.
    function rescueForeignToken(
        IERC20 token,
        address recipient,
        uint256 amount,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant {
        if (address(token) == address(asset)) {
            revert CanonicalAssetRescueForbidden();
        }
        if (address(token) == address(0) || !_isValidRecipient(recipient)) {
            revert InvalidAddress();
        }
        if (amount == 0) revert InvalidAmount();

        uint256 consumedNonce = _authorizeControl(
            ACTION_RESCUE_FOREIGN_TOKEN,
            keccak256(abi.encode(address(token), recipient, amount)),
            nonce,
            deadline,
            signatures
        );

        uint256 canonicalBalanceBefore = asset.balanceOf(address(this));
        token.safeTransfer(recipient, amount);
        if (asset.balanceOf(address(this)) != canonicalBalanceBefore) {
            revert CanonicalAssetRescueForbidden();
        }
        emit ForeignTokenRescued(
            address(token),
            recipient,
            amount,
            consumedNonce
        );
    }

    function _onlyGuardian() internal view {
        if (msg.sender != guardian) revert UnauthorizedGuardian();
    }

    /// @dev The guardian and the recovery admin may cancel queued limit
    ///      increases and signer rotations.
    function _cancellerReason() internal view returns (CancelReason) {
        if (msg.sender == guardian) return CancelReason.Guardian;
        if (msg.sender == recoveryAdmin) return CancelReason.RecoveryAdmin;
        revert UnauthorizedCanceller();
    }

    /// @dev A new guardian gets a full delay on every pending increase and
    ///      rotation, and its own recovery-cancel allowance.
    function _installGuardian(address newGuardian) internal {
        guardian = newGuardian;
        lastGuardianRecoveryCancelAt = 0;
        _dropRelease(CancelReason.GuardianChanged);
        _dropDeposit(CancelReason.GuardianChanged);
        _dropRotation(CancelReason.GuardianChanged);
    }

    function _queueState(QueueSlot memory slot) internal view returns (QueueState) {
        if (slot.executableAt == 0 || slot.signerSetVersion != signerSetVersion) {
            return QueueState.None;
        }
        if (block.timestamp < slot.executableAt) return QueueState.Waiting;
        if (block.timestamp > slot.executableAt + QUEUE_GRACE_PERIOD) {
            return QueueState.Expired;
        }
        return QueueState.Ready;
    }

    /// @dev A queued action runs only with the id that queued it, after its
    ///      delay, within the grace period, and while the signer set that
    ///      approved it is still the current one.
    function _checkQueued(QueueSlot memory slot, uint256 expectedId) internal view {
        if (slot.executableAt == 0) revert NothingQueued();
        if (slot.id != expectedId) revert QueuedNonceMismatch();
        if (slot.signerSetVersion != signerSetVersion) {
            revert QueuedActionStale();
        }
        if (block.timestamp < slot.executableAt) revert QueueDelayNotElapsed();
        if (block.timestamp > slot.executableAt + QUEUE_GRACE_PERIOD) {
            revert QueuedActionExpired();
        }
    }

    function _emitCancelled(
        bytes32 action,
        uint256 queuedId,
        CancelReason reason
    ) internal {
        emit QueuedActionCancelled(
            action,
            queuedId,
            reason,
            reason == CancelReason.Guardian ||
                reason == CancelReason.RecoveryAdmin
                ? msg.sender
                : address(0)
        );
    }

    function _dropRelease(CancelReason reason) internal {
        if (_releaseQueue.slot.executableAt == 0) return;
        uint256 id = _releaseQueue.slot.id;
        delete _releaseQueue;
        _emitCancelled(ACTION_UPDATE_LIMITS, id, reason);
    }

    function _dropDeposit(CancelReason reason) internal {
        if (_depositQueue.slot.executableAt == 0) return;
        uint256 id = _depositQueue.slot.id;
        delete _depositQueue;
        _emitCancelled(ACTION_UPDATE_DEPOSIT_LIMITS, id, reason);
    }

    function _dropGuardianChange(CancelReason reason) internal {
        if (_guardianQueue.slot.executableAt == 0) return;
        uint256 id = _guardianQueue.slot.id;
        delete _guardianQueue;
        _emitCancelled(ACTION_CHANGE_GUARDIAN, id, reason);
    }

    function _dropRotation(CancelReason reason) internal {
        if (_rotationQueue.slot.executableAt == 0) return;
        uint256 id = _rotationQueue.slot.id;
        delete _rotationQueue;
        _emitCancelled(ACTION_ROTATE_SIGNERS, id, reason);
    }

    function _dropRecovery(CancelReason reason) internal {
        if (_recoveryQueue.slot.executableAt == 0) return;
        uint256 id = _recoveryQueue.slot.id;
        delete _recoveryQueue;
        _emitCancelled(RECOVERY_ROTATION, id, reason);
    }

    /// @dev Installs a new signer set and removes every queued action, since
    ///      they were approved or proposed under the previous set.
    function _replaceSigners(address[3] memory newSigners) internal {
        _setSigners(newSigners);
        ++signerSetVersion;
        _dropRelease(CancelReason.SignerSetChanged);
        _dropDeposit(CancelReason.SignerSetChanged);
        _dropGuardianChange(CancelReason.SignerSetChanged);
        _dropRotation(CancelReason.SignerSetChanged);
        _dropRecovery(CancelReason.SignerSetChanged);
    }

    function _queueSignerRotation(
        address[3] calldata newSigners,
        uint256 consumedNonce
    ) internal {
        _dropRotation(CancelReason.Superseded);
        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        _rotationQueue = QueuedSignerRotation({
            slot: QueueSlot(consumedNonce, signerSetVersion, executableAt),
            newSigners: newSigners
        });
        emit SignerRotationQueued(
            newSigners[0],
            newSigners[1],
            newSigners[2],
            consumedNonce,
            executableAt
        );
    }

    function _applyOrQueueReleaseLimits(
        uint256 newMaxReleaseAmount,
        uint256 newDailyReleaseLimit,
        uint256 consumedNonce
    ) internal {
        _dropRelease(CancelReason.Superseded);

        uint256 currentMax = maxReleaseAmount;
        uint256 currentDaily = dailyReleaseLimit;
        if (
            newMaxReleaseAmount <= currentMax &&
            newDailyReleaseLimit <= currentDaily
        ) {
            _setReleaseLimits(
                newMaxReleaseAmount,
                newDailyReleaseLimit,
                consumedNonce
            );
            return;
        }

        // The component-wise minimum of two valid pairs is itself valid, and
        // both pairs keep the per-release maximum >= maxDepositAmount.
        uint256 tightenedMax = _min(currentMax, newMaxReleaseAmount);
        uint256 tightenedDaily = _min(currentDaily, newDailyReleaseLimit);
        if (tightenedMax != currentMax || tightenedDaily != currentDaily) {
            _setReleaseLimits(tightenedMax, tightenedDaily, consumedNonce);
        }

        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        _releaseQueue = QueuedReleaseLimits({
            slot: QueueSlot(consumedNonce, signerSetVersion, executableAt),
            maxReleaseAmount: newMaxReleaseAmount,
            dailyReleaseLimit: newDailyReleaseLimit
        });
        emit LimitIncreaseQueued(
            newMaxReleaseAmount,
            newDailyReleaseLimit,
            consumedNonce,
            executableAt
        );
    }

    function _applyOrQueueDepositLimits(
        uint256 newMaxDepositAmount,
        uint256 newDailyDepositLimit,
        uint256 newMaxLockedAmount,
        uint256 consumedNonce
    ) internal {
        _dropDeposit(CancelReason.Superseded);

        uint256 currentMax = maxDepositAmount;
        uint256 currentDaily = dailyDepositLimit;
        uint256 currentLocked = maxLockedAmount;
        if (
            newMaxDepositAmount <= currentMax &&
            newDailyDepositLimit <= currentDaily &&
            newMaxLockedAmount <= currentLocked
        ) {
            _setDepositLimits(
                newMaxDepositAmount,
                newDailyDepositLimit,
                newMaxLockedAmount,
                consumedNonce
            );
            return;
        }

        uint256 tightenedMax = _min(currentMax, newMaxDepositAmount);
        uint256 tightenedDaily = _min(currentDaily, newDailyDepositLimit);
        uint256 tightenedLocked = _min(currentLocked, newMaxLockedAmount);
        if (
            tightenedMax != currentMax ||
            tightenedDaily != currentDaily ||
            tightenedLocked != currentLocked
        ) {
            _setDepositLimits(
                tightenedMax,
                tightenedDaily,
                tightenedLocked,
                consumedNonce
            );
        }

        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        _depositQueue = QueuedDepositLimits({
            slot: QueueSlot(consumedNonce, signerSetVersion, executableAt),
            maxDepositAmount: newMaxDepositAmount,
            dailyDepositLimit: newDailyDepositLimit,
            maxLockedAmount: newMaxLockedAmount
        });
        emit DepositLimitIncreaseQueued(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount,
            consumedNonce,
            executableAt
        );
    }

    function _setReleaseLimits(
        uint256 newMaxReleaseAmount,
        uint256 newDailyReleaseLimit,
        uint256 consumedNonce
    ) internal {
        maxReleaseAmount = newMaxReleaseAmount;
        dailyReleaseLimit = newDailyReleaseLimit;
        emit LimitsUpdated(
            newMaxReleaseAmount,
            newDailyReleaseLimit,
            consumedNonce
        );
    }

    function _setDepositLimits(
        uint256 newMaxDepositAmount,
        uint256 newDailyDepositLimit,
        uint256 newMaxLockedAmount,
        uint256 consumedNonce
    ) internal {
        maxDepositAmount = newMaxDepositAmount;
        dailyDepositLimit = newDailyDepositLimit;
        maxLockedAmount = newMaxLockedAmount;
        emit DepositLimitsUpdated(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount,
            consumedNonce
        );
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    /// @dev Separation rules for every signer set and guardian the vault
    ///      may hold: a valid guardian, outside the signers, distinct from the
    ///      recovery admin, and the recovery admin outside the signers.
    function _requireSeparation(
        address[3] memory candidateSigners,
        address candidateGuardian
    ) internal view {
        if (!_isValidRecipient(candidateGuardian)) revert InvalidAddress();
        if (candidateGuardian == recoveryAdmin) revert GuardianIsRecoveryAdmin();
        for (uint256 i = 0; i < candidateSigners.length; ++i) {
            if (candidateSigners[i] == candidateGuardian) {
                revert GuardianIsSigner();
            }
            if (candidateSigners[i] == recoveryAdmin) {
                revert RecoveryAdminIsSigner();
            }
        }
    }

    function _authorizeControl(
        bytes32 action,
        bytes32 payloadHash,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) internal returns (uint256 consumedNonce) {
        if (nonce != governanceNonce) revert InvalidNonce();
        if (block.timestamp > deadline) revert SignatureExpired();

        bytes32 digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    CONTROL_TYPEHASH,
                    action,
                    payloadHash,
                    nonce,
                    signerSetVersion,
                    deadline
                )
            )
        );
        _verifyQuorum(digest, signatures);

        consumedNonce = nonce;
        governanceNonce = nonce + 1;
    }

    function _verifyQuorum(
        bytes32 digest,
        bytes[] calldata signatures
    ) internal view {
        if (signatures.length < SIGNATURE_THRESHOLD) {
            revert InsufficientSignatures();
        }

        address[] memory recovered = new address[](signatures.length);
        uint256 approvals = 0;

        for (uint256 i = 0; i < signatures.length; ++i) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (!isSigner[signer]) revert UnauthorizedSigner();

            for (uint256 j = 0; j < i; ++j) {
                if (recovered[j] == signer) revert DuplicateSignature();
            }

            recovered[i] = signer;
            ++approvals;
        }

        if (approvals < SIGNATURE_THRESHOLD) {
            revert InsufficientSignatures();
        }
    }

    function _applyDailyLimit(uint256 amount) internal {
        uint256 today = block.timestamp / 1 days;
        if (today != releaseDay) {
            releaseDay = today;
            releasedToday = 0;
        }

        uint256 updatedReleasedToday = releasedToday + amount;
        if (updatedReleasedToday > dailyReleaseLimit) {
            revert DailyLimitExceeded();
        }
        releasedToday = updatedReleasedToday;
    }

    function _applyDailyDepositLimit(uint256 amount) internal {
        uint256 today = block.timestamp / 1 days;
        if (today != depositDay) {
            depositDay = today;
            depositedToday = 0;
        }

        uint256 updatedDepositedToday = depositedToday + amount;
        if (updatedDepositedToday > dailyDepositLimit) {
            revert DailyDepositLimitExceeded();
        }
        depositedToday = updatedDepositedToday;
    }

    function _setSigners(address[3] memory newSigners) internal {
        _validateSigners(newSigners);

        for (uint256 i = 0; i < _signers.length; ++i) {
            if (_signers[i] != address(0)) {
                isSigner[_signers[i]] = false;
            }
        }

        _signers = newSigners;
        for (uint256 i = 0; i < newSigners.length; ++i) {
            isSigner[newSigners[i]] = true;
        }
    }

    function _validateSigners(address[3] memory candidateSigners) internal view {
        for (uint256 i = 0; i < candidateSigners.length; ++i) {
            if (!_isValidRecipient(candidateSigners[i])) {
                revert InvalidSignerSet();
            }
            for (uint256 j = i + 1; j < candidateSigners.length; ++j) {
                if (candidateSigners[i] == candidateSigners[j]) {
                    revert InvalidSignerSet();
                }
            }
        }
    }

    function _validateLimits(
        uint256 candidateMaxReleaseAmount,
        uint256 candidateDailyReleaseLimit
    ) internal pure {
        if (
            candidateMaxReleaseAmount == 0 ||
            candidateDailyReleaseLimit == 0 ||
            candidateMaxReleaseAmount > candidateDailyReleaseLimit
        ) {
            revert InvalidAmount();
        }
    }

    function _validateDepositLimits(
        uint256 candidateMaxDepositAmount,
        uint256 candidateDailyDepositLimit,
        uint256 candidateMaxLockedAmount
    ) internal pure {
        if (
            candidateMaxDepositAmount == 0 ||
            candidateDailyDepositLimit == 0 ||
            candidateMaxLockedAmount == 0 ||
            candidateMaxDepositAmount > candidateDailyDepositLimit ||
            candidateMaxDepositAmount > candidateMaxLockedAmount
        ) {
            revert InvalidDepositLimits();
        }
    }

    /// @dev Shared by deposits, releases and every configured address. The
    ///      vault itself and the canonical asset contract are refused, as the
    ///      Xitcoin side refuses them: XTC sent to either would be stuck.
    function _isValidRecipient(address account) internal view returns (bool) {
        return
            account != address(0) &&
            account != DEAD_ADDRESS &&
            account != address(this) &&
            account != address(asset);
    }
}
