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

    /// @notice Window after `executableAt` in which a queued action can still
    ///         be executed. A queued action not executed in time lapses.
    uint256 public constant QUEUE_GRACE_PERIOD = 14 days;
    /// @notice Upper bound for the constructor delays.
    uint256 public constant MAX_DELAY = 365 days;

    IERC20 public immutable asset;
    bytes32 public immutable routeId;
    /// @notice Minimum wait between a quorum approving a limit increase or a
    ///         guardian change and that change taking effect.
    uint256 public immutable limitIncreaseDelay;
    /// @notice Account allowed to propose a signer rotation when the quorum is
    ///         lost (intended: the XTC timelock controlled by the 2-of-3 Safe).
    ///         It can do nothing else: no release, no limit, no guardian.
    address public immutable recoveryAdmin;
    /// @notice Wait between a recovery proposal and its execution.
    uint256 public immutable recoveryDelay;

    /// @dev A quorum action waiting for `limitIncreaseDelay`. `executableAt`
    ///      is zero when nothing is queued. `governanceNonce` is the nonce the
    ///      approval consumed and `signerSetVersion` the set that signed it.
    struct QueuedReleaseLimits {
        uint256 maxReleaseAmount;
        uint256 dailyReleaseLimit;
        uint256 governanceNonce;
        uint64 signerSetVersion;
        uint256 executableAt;
    }

    struct QueuedDepositLimits {
        uint256 maxDepositAmount;
        uint256 dailyDepositLimit;
        uint256 maxLockedAmount;
        uint256 governanceNonce;
        uint64 signerSetVersion;
        uint256 executableAt;
    }

    /// @dev Constructor settings for the delays and the recovery path.
    ///      `limitIncreaseDelay` must be non-zero and `recoveryDelay` at least
    ///      as long; both at most `MAX_DELAY`.
    struct GovernanceConfig {
        uint256 limitIncreaseDelay;
        address recoveryAdmin;
        uint256 recoveryDelay;
    }

    struct QueuedRecovery {
        address[3] newSigners;
        uint64 signerSetVersion;
        uint256 executableAt;
    }

    struct QueuedGuardianChange {
        address newGuardian;
        uint64 signerSetVersion;
        uint256 governanceNonce;
        uint256 executableAt;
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

    /// @notice Largest amount accepted by a single deposit.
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

    /// @notice Release limit increase waiting for its delay, if any.
    QueuedReleaseLimits public queuedReleaseLimits;
    /// @notice Deposit limit increase waiting for its delay, if any.
    QueuedDepositLimits public queuedDepositLimits;
    /// @notice Guardian change waiting for its delay, if any.
    QueuedGuardianChange public queuedGuardianChange;
    QueuedRecovery private _queuedRecovery;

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
    error InvalidDelay();
    error NothingQueued();
    error QueuedNonceMismatch();
    error QueueDelayNotElapsed();
    error QueuedActionExpired();
    error QueuedActionStale();
    error UnauthorizedRecoveryAdmin();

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
    event SignersRotated(
        uint64 indexed signerSetVersion,
        address signerOne,
        address signerTwo,
        address signerThree,
        uint256 governanceNonce
    );
    event LimitsUpdated(
        uint256 maxReleaseAmount,
        uint256 dailyReleaseLimit,
        uint256 governanceNonce
    );
    event GuardianChanged(
        address indexed previousGuardian,
        address indexed newGuardian,
        uint256 governanceNonce
    );
    event ForeignTokenRescued(
        address indexed token,
        address indexed recipient,
        uint256 amount,
        uint256 governanceNonce
    );
    event DepositLimitsUpdated(
        uint256 maxDepositAmount,
        uint256 dailyDepositLimit,
        uint256 maxLockedAmount,
        uint256 governanceNonce
    );
    event LimitIncreaseQueued(
        uint256 maxReleaseAmount,
        uint256 dailyReleaseLimit,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    event LimitIncreaseCancelled(
        uint256 indexed governanceNonce,
        address indexed cancelledBy
    );
    event DepositLimitIncreaseQueued(
        uint256 maxDepositAmount,
        uint256 dailyDepositLimit,
        uint256 maxLockedAmount,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    event DepositLimitIncreaseCancelled(
        uint256 indexed governanceNonce,
        address indexed cancelledBy
    );
    event GuardianChangeQueued(
        address indexed newGuardian,
        uint256 indexed governanceNonce,
        uint256 executableAt
    );
    event RecoveryRotationProposed(
        address signerOne,
        address signerTwo,
        address signerThree,
        uint64 indexed signerSetVersion,
        uint256 executableAt
    );
    event RecoveryRotationCancelled(address indexed cancelledBy);
    event RecoveryRotationExecuted(uint64 indexed signerSetVersion);
    event GuardianChangeCancelled(
        uint256 indexed governanceNonce,
        address indexed cancelledBy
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
        _validateLimits(initialMaxReleaseAmount, initialDailyReleaseLimit);
        _validateDepositLimits(
            initialMaxDepositAmount,
            initialDailyDepositLimit,
            initialMaxLockedAmount
        );

        asset = canonicalAsset;
        routeId = canonicalRouteId;
        limitIncreaseDelay = governance.limitIncreaseDelay;
        recoveryDelay = governance.recoveryDelay;
        // Validated after `asset` is set: the rule also refuses the asset.
        if (!_isValidRecipient(initialGuardian)) revert InvalidAddress();
        guardian = initialGuardian;
        maxReleaseAmount = initialMaxReleaseAmount;
        dailyReleaseLimit = initialDailyReleaseLimit;
        maxDepositAmount = initialMaxDepositAmount;
        dailyDepositLimit = initialDailyDepositLimit;
        maxLockedAmount = initialMaxLockedAmount;

        _setSigners(initialSigners);
        if (isSigner[initialGuardian]) revert GuardianIsSigner();
        if (
            !_isValidRecipient(governance.recoveryAdmin) ||
            isSigner[governance.recoveryAdmin]
        ) revert InvalidAddress();
        recoveryAdmin = governance.recoveryAdmin;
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
    ///      apart from native burn identifiers. Signers must sign a refund only
    ///      once Xitcoin has recorded the deposit as refunded and will never
    ///      mint it.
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

    /// @notice Rotates all three bridge signers after current signer approval.
    function rotateSigners(
        address[3] calldata newSigners,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _validateSigners(newSigners);
        _requireGuardianOutside(guardian, newSigners);
        uint256 consumedNonce = _authorizeControl(
            ACTION_ROTATE_SIGNERS,
            keccak256(abi.encode(newSigners)),
            nonce,
            deadline,
            signatures
        );

        _setSigners(newSigners);
        ++signerSetVersion;

        emit SignersRotated(
            signerSetVersion,
            newSigners[0],
            newSigners[1],
            newSigners[2],
            consumedNonce
        );
    }

    /// @notice Returns the pending recovery rotation, if any. `executableAt`
    ///         is zero when none is pending. The proposal is void once the
    ///         signer set moves past `signerSetVersion`.
    function queuedRecovery()
        external
        view
        returns (
            address[3] memory newSigners,
            uint64 basedOnSignerSetVersion,
            uint256 executableAt
        )
    {
        QueuedRecovery memory queued = _queuedRecovery;
        return (
            queued.newSigners,
            queued.signerSetVersion,
            queued.executableAt
        );
    }

    /// @notice Proposes a full signer rotation without the signer quorum, for
    ///         the case where two signer keys are lost.
    /// @dev Only `recoveryAdmin`. Executable after `recoveryDelay`, within
    ///      `QUEUE_GRACE_PERIOD`, and only if no other rotation happened in
    ///      between. The guardian or the current quorum can cancel it. A new
    ///      proposal replaces the previous one and restarts the delay.
    function proposeRecoveryRotation(address[3] calldata newSigners) external {
        if (msg.sender != recoveryAdmin) revert UnauthorizedRecoveryAdmin();
        _validateSigners(newSigners);
        _requireGuardianOutside(guardian, newSigners);

        uint256 executableAt = block.timestamp + recoveryDelay;
        _queuedRecovery = QueuedRecovery({
            newSigners: newSigners,
            signerSetVersion: signerSetVersion,
            executableAt: executableAt
        });
        emit RecoveryRotationProposed(
            newSigners[0],
            newSigners[1],
            newSigners[2],
            signerSetVersion,
            executableAt
        );
    }

    /// @notice Applies a pending recovery rotation once its delay has passed.
    ///         Anyone may call it, also while the vault is paused.
    function executeRecoveryRotation() external {
        QueuedRecovery memory queued = _queuedRecovery;
        if (queued.executableAt == 0) revert NothingQueued();
        if (queued.signerSetVersion != signerSetVersion) {
            revert QueuedActionStale();
        }
        _checkTiming(queued.executableAt);
        // The guardian may have changed since the proposal.
        _requireGuardianOutside(guardian, queued.newSigners);
        delete _queuedRecovery;

        _setSigners(queued.newSigners);
        ++signerSetVersion;

        emit SignersRotated(
            signerSetVersion,
            queued.newSigners[0],
            queued.newSigners[1],
            queued.newSigners[2],
            governanceNonce
        );
        emit RecoveryRotationExecuted(signerSetVersion);
    }

    /// @notice Lets the guardian cancel a pending recovery rotation.
    function cancelRecoveryRotation() external {
        if (msg.sender != guardian) revert UnauthorizedGuardian();
        if (_queuedRecovery.executableAt == 0) revert NothingQueued();
        delete _queuedRecovery;
        emit RecoveryRotationCancelled(msg.sender);
    }

    /// @notice Lets the current signer quorum cancel a pending recovery
    ///         rotation. The approval binds the proposed signer set.
    function vetoRecoveryRotation(
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        if (_queuedRecovery.executableAt == 0) revert NothingQueued();
        _authorizeControl(
            ACTION_CANCEL_RECOVERY,
            keccak256(abi.encode(_queuedRecovery.newSigners)),
            nonce,
            deadline,
            signatures
        );
        delete _queuedRecovery;
        emit RecoveryRotationCancelled(msg.sender);
    }

    /// @notice Updates per-release and daily release limits by signer quorum.
    /// @dev A change that raises neither value takes effect immediately. A
    ///      change that raises either value is queued for `limitIncreaseDelay`
    ///      and executed with `executeLimitIncrease`; meanwhile the lower of
    ///      the current and requested value applies to each limit, so the
    ///      decreasing part never waits. Any later call replaces a queued
    ///      increase, and the guardian can cancel it.
    function updateLimits(
        uint256 newMaxReleaseAmount,
        uint256 newDailyReleaseLimit,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        _validateLimits(newMaxReleaseAmount, newDailyReleaseLimit);
        uint256 consumedNonce = _authorizeControl(
            ACTION_UPDATE_LIMITS,
            keccak256(
                abi.encode(newMaxReleaseAmount, newDailyReleaseLimit)
            ),
            nonce,
            deadline,
            signatures
        );

        _clearQueuedReleaseLimits();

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

        // The component-wise minimum of two valid pairs is itself valid.
        uint256 tightenedMax = _min(currentMax, newMaxReleaseAmount);
        uint256 tightenedDaily = _min(currentDaily, newDailyReleaseLimit);
        if (tightenedMax != currentMax || tightenedDaily != currentDaily) {
            _setReleaseLimits(tightenedMax, tightenedDaily, consumedNonce);
        }

        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        queuedReleaseLimits = QueuedReleaseLimits({
            maxReleaseAmount: newMaxReleaseAmount,
            dailyReleaseLimit: newDailyReleaseLimit,
            governanceNonce: consumedNonce,
            signerSetVersion: signerSetVersion,
            executableAt: executableAt
        });
        emit LimitIncreaseQueued(
            newMaxReleaseAmount,
            newDailyReleaseLimit,
            consumedNonce,
            executableAt
        );
    }

    /// @notice Applies a queued release limit increase once its delay has
    ///         passed. Anyone may call it; the values were approved by quorum.
    /// @param queuedNonce Governance nonce that queued the increase.
    function executeLimitIncrease(uint256 queuedNonce) external whenNotPaused {
        QueuedReleaseLimits memory queued = queuedReleaseLimits;
        _checkQueued(
            queued.executableAt,
            queued.governanceNonce,
            queued.signerSetVersion,
            queuedNonce
        );
        delete queuedReleaseLimits;
        _setReleaseLimits(
            queued.maxReleaseAmount,
            queued.dailyReleaseLimit,
            queuedNonce
        );
    }

    /// @notice Lets the guardian cancel a queued release limit increase.
    function cancelLimitIncrease() external {
        if (msg.sender != guardian) revert UnauthorizedGuardian();
        if (queuedReleaseLimits.executableAt == 0) revert NothingQueued();
        _clearQueuedReleaseLimits();
    }

    /// @notice Updates per-deposit, daily deposit and total locked limits by
    ///         signer quorum.
    /// @dev A change that raises none of the three values takes effect
    ///      immediately; one that raises any of them is queued exactly like
    ///      `updateLimits` and executed with `executeDepositLimitIncrease`.
    ///      Neither path resets the current day's deposit total. A cap below
    ///      the current balance is accepted and blocks deposits until releases
    ///      bring the balance back under it.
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

    function _applyOrQueueDepositLimits(
        uint256 newMaxDepositAmount,
        uint256 newDailyDepositLimit,
        uint256 newMaxLockedAmount,
        uint256 consumedNonce
    ) internal {
        _clearQueuedDepositLimits();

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
        queuedDepositLimits = QueuedDepositLimits({
            maxDepositAmount: newMaxDepositAmount,
            dailyDepositLimit: newDailyDepositLimit,
            maxLockedAmount: newMaxLockedAmount,
            governanceNonce: consumedNonce,
            signerSetVersion: signerSetVersion,
            executableAt: executableAt
        });
        emit DepositLimitIncreaseQueued(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount,
            consumedNonce,
            executableAt
        );
    }

    /// @notice Applies a queued deposit limit increase once its delay has
    ///         passed. Anyone may call it.
    /// @param queuedNonce Governance nonce that queued the increase.
    function executeDepositLimitIncrease(
        uint256 queuedNonce
    ) external whenNotPaused {
        QueuedDepositLimits memory queued = queuedDepositLimits;
        _checkQueued(
            queued.executableAt,
            queued.governanceNonce,
            queued.signerSetVersion,
            queuedNonce
        );
        delete queuedDepositLimits;
        _setDepositLimits(
            queued.maxDepositAmount,
            queued.dailyDepositLimit,
            queued.maxLockedAmount,
            queuedNonce
        );
    }

    /// @notice Lets the guardian cancel a queued deposit limit increase.
    function cancelDepositLimitIncrease() external {
        if (msg.sender != guardian) revert UnauthorizedGuardian();
        if (queuedDepositLimits.executableAt == 0) revert NothingQueued();
        _clearQueuedDepositLimits();
    }

    /// @notice Queues a guardian change approved by signer quorum.
    /// @dev The change takes effect through `executeGuardianChange` after
    ///      `limitIncreaseDelay`, so a quorum cannot replace the guardian and
    ///      raise limits before the current guardian can react. Any later call
    ///      replaces the queued change; the quorum cancels one by queuing the
    ///      current guardian. The guardian cannot cancel its own replacement.
    function changeGuardian(
        address newGuardian,
        uint256 nonce,
        uint256 deadline,
        bytes[] calldata signatures
    ) external {
        if (!_isValidRecipient(newGuardian)) revert InvalidAddress();
        if (isSigner[newGuardian]) revert GuardianIsSigner();
        uint256 consumedNonce = _authorizeControl(
            ACTION_CHANGE_GUARDIAN,
            keccak256(abi.encode(newGuardian)),
            nonce,
            deadline,
            signatures
        );

        _clearQueuedGuardianChange();
        if (newGuardian == guardian) return;
        uint256 executableAt = block.timestamp + limitIncreaseDelay;
        queuedGuardianChange = QueuedGuardianChange({
            newGuardian: newGuardian,
            signerSetVersion: signerSetVersion,
            governanceNonce: consumedNonce,
            executableAt: executableAt
        });
        emit GuardianChangeQueued(newGuardian, consumedNonce, executableAt);
    }

    /// @notice Applies a queued guardian change once its delay has passed.
    ///         Anyone may call it, also while the vault is paused.
    /// @param queuedNonce Governance nonce that queued the change.
    function executeGuardianChange(uint256 queuedNonce) external {
        QueuedGuardianChange memory queued = queuedGuardianChange;
        _checkQueued(
            queued.executableAt,
            queued.governanceNonce,
            queued.signerSetVersion,
            queuedNonce
        );
        delete queuedGuardianChange;

        address previousGuardian = guardian;
        guardian = queued.newGuardian;
        emit GuardianChanged(previousGuardian, queued.newGuardian, queuedNonce);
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

    /// @dev A queued action runs only with the nonce that queued it, after its
    ///      delay, within the grace period, and while the signer set that
    ///      approved it is still the current one.
    function _checkQueued(
        uint256 executableAt,
        uint256 queuedGovernanceNonce,
        uint64 queuedSignerSetVersion,
        uint256 expectedNonce
    ) internal view {
        if (executableAt == 0) revert NothingQueued();
        if (queuedGovernanceNonce != expectedNonce) {
            revert QueuedNonceMismatch();
        }
        if (queuedSignerSetVersion != signerSetVersion) {
            revert QueuedActionStale();
        }
        _checkTiming(executableAt);
    }

    function _checkTiming(uint256 executableAt) internal view {
        if (block.timestamp < executableAt) revert QueueDelayNotElapsed();
        if (block.timestamp > executableAt + QUEUE_GRACE_PERIOD) {
            revert QueuedActionExpired();
        }
    }

    function _clearQueuedReleaseLimits() internal {
        if (queuedReleaseLimits.executableAt == 0) return;
        uint256 queuedNonce = queuedReleaseLimits.governanceNonce;
        delete queuedReleaseLimits;
        emit LimitIncreaseCancelled(queuedNonce, msg.sender);
    }

    function _clearQueuedDepositLimits() internal {
        if (queuedDepositLimits.executableAt == 0) return;
        uint256 queuedNonce = queuedDepositLimits.governanceNonce;
        delete queuedDepositLimits;
        emit DepositLimitIncreaseCancelled(queuedNonce, msg.sender);
    }

    function _clearQueuedGuardianChange() internal {
        if (queuedGuardianChange.executableAt == 0) return;
        uint256 queuedNonce = queuedGuardianChange.governanceNonce;
        delete queuedGuardianChange;
        emit GuardianChangeCancelled(queuedNonce, msg.sender);
    }

    function _setReleaseLimits(
        uint256 newMaxReleaseAmount,
        uint256 newDailyReleaseLimit,
        uint256 governanceNonceUsed
    ) internal {
        maxReleaseAmount = newMaxReleaseAmount;
        dailyReleaseLimit = newDailyReleaseLimit;
        emit LimitsUpdated(
            newMaxReleaseAmount,
            newDailyReleaseLimit,
            governanceNonceUsed
        );
    }

    function _setDepositLimits(
        uint256 newMaxDepositAmount,
        uint256 newDailyDepositLimit,
        uint256 newMaxLockedAmount,
        uint256 governanceNonceUsed
    ) internal {
        maxDepositAmount = newMaxDepositAmount;
        dailyDepositLimit = newDailyDepositLimit;
        maxLockedAmount = newMaxLockedAmount;
        emit DepositLimitsUpdated(
            newMaxDepositAmount,
            newDailyDepositLimit,
            newMaxLockedAmount,
            governanceNonceUsed
        );
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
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

    function _requireGuardianOutside(
        address candidateGuardian,
        address[3] memory candidateSigners
    ) internal pure {
        for (uint256 i = 0; i < candidateSigners.length; ++i) {
            if (candidateSigners[i] == candidateGuardian) {
                revert GuardianIsSigner();
            }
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
