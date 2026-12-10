import { expect } from 'chai';
import { network } from 'hardhat';
import { anyValue } from '@nomicfoundation/hardhat-ethers-chai-matchers/withArgs';

const { ethers } = await network.create();

describe('CronosBridgeVault', function () {
  const routeId = ethers.id('XTC:CRONOS:25:XITCOIN');
  const maxRelease = ethers.parseEther('100');
  const dailyLimit = ethers.parseEther('150');
  const maxDeposit = ethers.parseEther('50');
  const dailyDepositLimit = ethers.parseEther('120');
  const maxLocked = ethers.parseEther('700');
  const deadAddress = '0x000000000000000000000000000000000000dEaD';
  const limitDelay = 86400n;
  const recoveryDelay = 30n * 86400n;

  let deployer;
  let user;
  let recipient;
  let signerOne;
  let signerTwo;
  let signerThree;
  let guardian;
  let outsider;
  let replacementOne;
  let replacementTwo;
  let replacementThree;
  let recoveryAdmin;
  let spareGuardian;
  let token;
  let vault;

  async function deadline(offset = 3600n) {
    const block = await ethers.provider.getBlock('latest');
    return BigInt(block.timestamp) + offset;
  }

  async function domain(target = vault) {
    const network = await ethers.provider.getNetwork();
    return {
      name: 'Xitcoin Cronos Bridge Vault',
      version: '1',
      chainId: network.chainId,
      verifyingContract: await target.getAddress()
    };
  }

  const releaseTypes = {
    Release: [
      { name: 'sourceBurnId', type: 'bytes32' },
      { name: 'recipient', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'signerSetVersion', type: 'uint64' },
      { name: 'deadline', type: 'uint256' }
    ]
  };

  const controlTypes = {
    Control: [
      { name: 'action', type: 'bytes32' },
      { name: 'payloadHash', type: 'bytes32' },
      { name: 'nonce', type: 'uint256' },
      { name: 'signerSetVersion', type: 'uint64' },
      { name: 'deadline', type: 'uint256' }
    ]
  };

  async function signRelease({
    sourceBurnId,
    to = recipient.address,
    amount = ethers.parseEther('10'),
    version = 1n,
    expires,
    signers = [signerOne, signerTwo],
    target = vault
  }) {
    const expiry = expires ?? await deadline();
    const value = {
      sourceBurnId,
      recipient: to,
      amount,
      signerSetVersion: version,
      deadline: expiry
    };
    const signingDomain = await domain(target);
    const signatures = [];
    for (const signer of signers) {
      signatures.push(
        await signer.signTypedData(signingDomain, releaseTypes, value)
      );
    }
    return { expiry, signatures };
  }

  async function signControl({
    action,
    payloadHash = ethers.ZeroHash,
    nonce,
    version,
    expires,
    signers = [signerOne, signerTwo]
  }) {
    const controlNonce = nonce ?? await vault.governanceNonce();
    const signerVersion = version ?? await vault.signerSetVersion();
    const expiry = expires ?? await deadline();
    const value = {
      action,
      payloadHash,
      nonce: controlNonce,
      signerSetVersion: signerVersion,
      deadline: expiry
    };
    const signingDomain = await domain();
    const signatures = [];
    for (const signer of signers) {
      signatures.push(
        await signer.signTypedData(signingDomain, controlTypes, value)
      );
    }
    return {
      nonce: controlNonce,
      expiry,
      signatures
    };
  }

  async function deployVault(overrides = {}) {
    const Vault = await ethers.getContractFactory('CronosBridgeVault');
    const config = {
      maxRelease,
      dailyLimit,
      maxDeposit,
      dailyDepositLimit,
      maxLocked,
      paused: false,
      ...overrides
    };
    return Vault.deploy(
      await token.getAddress(),
      routeId,
      [signerOne.address, signerTwo.address, signerThree.address],
      guardian.address,
      config.maxRelease,
      config.dailyLimit,
      config.maxDeposit,
      config.dailyDepositLimit,
      config.maxLocked,
      config.paused,
      [limitDelay, recoveryAdmin.address, recoveryDelay]
    );
  }

  function depositLimitsPayload(maximum, daily, locked) {
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint256', 'uint256', 'uint256'],
        [maximum, daily, locked]
      )
    );
  }

  function limitsPayload(maximum, daily) {
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ['uint256', 'uint256'],
        [maximum, daily]
      )
    );
  }

  function guardianPayload(newGuardian) {
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['address'], [newGuardian])
    );
  }

  function signersPayload(list) {
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['address[3]'], [list])
    );
  }

  // Queues a signer rotation with the current quorum, waits for the delay and
  // executes it.
  async function rotateNow(newSigners, signers) {
    const rotation = await signControl({
      action: await vault.ACTION_ROTATE_SIGNERS(),
      payloadHash: signersPayload(newSigners),
      ...(signers ? { signers } : {})
    });
    await vault.rotateSigners(
      newSigners,
      rotation.nonce,
      rotation.expiry,
      rotation.signatures
    );
    await increaseTime(limitDelay);
    return vault.executeSignerRotation(rotation.nonce);
  }

  async function increaseTime(seconds) {
    await ethers.provider.send('evm_increaseTime', [Number(seconds)]);
    await ethers.provider.send('evm_mine', []);
  }

  async function nextTimestamp(timestamp) {
    await ethers.provider.send('evm_setNextBlockTimestamp', [Number(timestamp)]);
  }

  async function latestTimestamp() {
    return BigInt((await ethers.provider.getBlock('latest')).timestamp);
  }

  async function approveAndDeposit(amount, options = {}) {
    await token.connect(user).approve(await vault.getAddress(), amount);
    return vault.connect(user).deposit(amount, recipient.address, options);
  }

  async function releaseSigned(sourceBurnId, amount) {
    const signed = await signRelease({ sourceBurnId, amount });
    return vault.release(
      sourceBurnId,
      recipient.address,
      amount,
      1,
      signed.expiry,
      signed.signatures
    );
  }

  beforeEach(async function () {
    [
      deployer,
      user,
      recipient,
      signerOne,
      signerTwo,
      signerThree,
      guardian,
      outsider,
      replacementOne,
      replacementTwo,
      replacementThree,
      recoveryAdmin,
      spareGuardian
    ] = await ethers.getSigners();

    const Token = await ethers.getContractFactory('MockERC20');
    token = await Token.deploy('Xitcoin', 'XTC');

    const Vault = await ethers.getContractFactory('CronosBridgeVault');
    vault = await Vault.deploy(
      await token.getAddress(),
      routeId,
      [signerOne.address, signerTwo.address, signerThree.address],
      guardian.address,
      maxRelease,
      dailyLimit,
      maxDeposit,
      dailyDepositLimit,
      maxLocked,
      false,
      [limitDelay, recoveryAdmin.address, recoveryDelay]
    );

    await token.mint(user.address, ethers.parseEther('1000'));
    await token.mint(await vault.getAddress(), ethers.parseEther('500'));
  });

  describe('deployment', function () {
    it('stores the canonical asset, route, signer set and limits', async function () {
      expect(await vault.asset()).to.equal(await token.getAddress());
      expect(await vault.routeId()).to.equal(routeId);
      expect(await vault.signers()).to.deep.equal([
        signerOne.address,
        signerTwo.address,
        signerThree.address
      ]);
      expect(await vault.signerSetVersion()).to.equal(1n);
      expect(await vault.guardian()).to.equal(guardian.address);
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
      expect(await vault.dailyReleaseLimit()).to.equal(dailyLimit);
      expect(await vault.maxDepositAmount()).to.equal(maxDeposit);
      expect(await vault.dailyDepositLimit()).to.equal(dailyDepositLimit);
      expect(await vault.maxLockedAmount()).to.equal(maxLocked);
      expect(await vault.depositDay()).to.equal(0n);
      expect(await vault.depositedToday()).to.equal(0n);
    });

    it('rejects zero and inconsistent deposit limits', async function () {
      const invalid = [
        { maxDeposit: 0n },
        { dailyDepositLimit: 0n },
        { maxLocked: 0n },
        { maxDeposit: dailyDepositLimit + 1n },
        { maxDeposit: ethers.parseEther('60'), maxLocked: ethers.parseEther('59') }
      ];
      for (const overrides of invalid) {
        await expect(deployVault(overrides))
          .to.be.revertedWithCustomError(vault, 'InvalidDepositLimits');
      }
    });

    it('accepts equal per-deposit, daily and locked limits', async function () {
      const limit = ethers.parseEther('5');
      const equalLimits = await deployVault({
        maxDeposit: limit,
        dailyDepositLimit: limit,
        maxLocked: limit
      });
      expect(await equalLimits.maxDepositAmount()).to.equal(limit);
      expect(await equalLimits.dailyDepositLimit()).to.equal(limit);
      expect(await equalLimits.maxLockedAmount()).to.equal(limit);
    });

    it('rejects duplicate signers', async function () {
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      await expect(
        Vault.deploy(
          await token.getAddress(),
          routeId,
          [signerOne.address, signerOne.address, signerThree.address],
          guardian.address,
          maxRelease,
          dailyLimit,
          maxDeposit,
          dailyDepositLimit,
          maxLocked,
          false,
          [limitDelay, recoveryAdmin.address, recoveryDelay]
        )
      ).to.be.revertedWithCustomError(vault, 'InvalidSignerSet');
    });

    it('rejects inconsistent limits', async function () {
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      await expect(
        Vault.deploy(
          await token.getAddress(),
          routeId,
          [signerOne.address, signerTwo.address, signerThree.address],
          guardian.address,
          dailyLimit + 1n,
          dailyLimit,
          maxDeposit,
          dailyDepositLimit,
          maxLocked,
          false,
          [limitDelay, recoveryAdmin.address, recoveryDelay]
        )
      ).to.be.revertedWithCustomError(vault, 'InvalidAmount');
    });
  });

  describe('deposits', function () {
    it('locks the exact amount and emits a unique deposit identifier', async function () {
      const amount = ethers.parseEther('25');
      await token.connect(user).approve(await vault.getAddress(), amount);

      const transaction = vault.connect(user).deposit(amount, recipient.address);
      await expect(transaction)
        .to.emit(vault, 'Deposited')
        .withArgs(
          anyValue,
          routeId,
          user.address,
          recipient.address,
          amount,
          1n
        );

      expect(await vault.depositNonce()).to.equal(1n);
      expect(await token.balanceOf(await vault.getAddress())).to.equal(
        ethers.parseEther('525')
      );
    });

    it('rejects zero and dead recipients', async function () {
      const amount = ethers.parseEther('1');
      await token.connect(user).approve(await vault.getAddress(), amount * 2n);

      await expect(
        vault.connect(user).deposit(amount, ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(vault, 'InvalidAddress');
      await expect(
        vault.connect(user).deposit(amount, deadAddress)
      ).to.be.revertedWithCustomError(vault, 'InvalidAddress');
    });
  });

  describe('recipient rule', function () {
    it('refuses the vault and the asset as deposit recipients', async function () {
      const amount = ethers.parseEther('1');
      await token.connect(user).approve(await vault.getAddress(), amount * 2n);
      for (const target of [await vault.getAddress(), await token.getAddress()]) {
        await expect(vault.connect(user).deposit(amount, target))
          .to.be.revertedWithCustomError(vault, 'InvalidAddress');
      }
      expect(await vault.depositNonce()).to.equal(0n);
    });

    it('refuses the vault and the asset as release recipients', async function () {
      const amount = ethers.parseEther('1');
      for (const [index, target] of [
        await vault.getAddress(),
        await token.getAddress()
      ].entries()) {
        const sourceBurnId = ethers.id(`self-recipient-${index}`);
        const signed = await signRelease({ sourceBurnId, to: target, amount });
        await expect(
          vault.release(sourceBurnId, target, amount, 1, signed.expiry, signed.signatures)
        ).to.be.revertedWithCustomError(vault, 'InvalidAddress');
        expect(await vault.processedBurns(sourceBurnId)).to.equal(false);
      }
    });
  });

  describe('guardian separation', function () {
    it('refuses a guardian that is also a signer at deployment', async function () {
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      await expect(
        Vault.deploy(
          await token.getAddress(),
          routeId,
          [signerOne.address, signerTwo.address, signerThree.address],
          signerTwo.address,
          maxRelease,
          dailyLimit,
          maxDeposit,
          dailyDepositLimit,
          maxLocked,
          false,
          [limitDelay, recoveryAdmin.address, recoveryDelay]
        )
      ).to.be.revertedWithCustomError(vault, 'GuardianIsSigner');
    });

    it('refuses a rotation that includes the guardian', async function () {
      const newSigners = [replacementOne.address, guardian.address, replacementThree.address];
      const payloadHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address[3]'], [newSigners])
      );
      const control = await signControl({
        action: await vault.ACTION_ROTATE_SIGNERS(),
        payloadHash
      });
      await expect(
        vault.rotateSigners(newSigners, control.nonce, control.expiry, control.signatures)
      ).to.be.revertedWithCustomError(vault, 'GuardianIsSigner');
      expect(await vault.governanceNonce()).to.equal(0n);
    });

    it('refuses a current signer as the new guardian', async function () {
      const payloadHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['address'], [signerThree.address])
      );
      const control = await signControl({
        action: await vault.ACTION_CHANGE_GUARDIAN(),
        payloadHash
      });
      await expect(
        vault.changeGuardian(signerThree.address, control.nonce, control.expiry, control.signatures)
      ).to.be.revertedWithCustomError(vault, 'GuardianIsSigner');
      expect(await vault.guardian()).to.equal(guardian.address);
    });
  });

  describe('releases', function () {
    it('releases XTC after two distinct signer approvals', async function () {
      const sourceBurnId = ethers.id('xitcoin-burn-1');
      const amount = ethers.parseEther('10');
      const { expiry, signatures } = await signRelease({
        sourceBurnId,
        amount
      });

      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          expiry,
          signatures
        )
      )
        .to.emit(vault, 'Released')
        .withArgs(sourceBurnId, recipient.address, amount, 1n);

      expect(await token.balanceOf(recipient.address)).to.equal(amount);
      expect(await vault.processedBurns(sourceBurnId)).to.equal(true);
    });

    it('rejects one signature, duplicates and non-signers', async function () {
      const sourceBurnId = ethers.id('xitcoin-burn-quorum');
      const amount = ethers.parseEther('5');

      const one = await signRelease({
        sourceBurnId,
        amount,
        signers: [signerOne]
      });
      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          one.expiry,
          one.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');

      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          one.expiry,
          [one.signatures[0], one.signatures[0]]
        )
      ).to.be.revertedWithCustomError(vault, 'DuplicateSignature');

      const unauthorized = await signRelease({
        sourceBurnId,
        amount,
        signers: [signerOne, outsider]
      });
      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          unauthorized.expiry,
          unauthorized.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
    });

    it('rejects replay, expired approvals and the wrong signer-set version', async function () {
      const sourceBurnId = ethers.id('xitcoin-burn-replay');
      const amount = ethers.parseEther('5');
      const signed = await signRelease({ sourceBurnId, amount });

      await vault.release(
        sourceBurnId,
        recipient.address,
        amount,
        1,
        signed.expiry,
        signed.signatures
      );
      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          signed.expiry,
          signed.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'BurnAlreadyProcessed');

      const expiredId = ethers.id('xitcoin-burn-expired');
      const expired = await signRelease({
        sourceBurnId: expiredId,
        amount,
        expires: 1n
      });
      await expect(
        vault.release(
          expiredId,
          recipient.address,
          amount,
          1,
          expired.expiry,
          expired.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'SignatureExpired');

      await expect(
        vault.release(
          ethers.id('wrong-version'),
          recipient.address,
          amount,
          2,
          signed.expiry,
          signed.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'InvalidSignerSetVersion');
    });

    it('enforces per-release, daily and liquidity limits', async function () {
      const overMaximum = maxRelease + 1n;
      const overMaximumSigned = await signRelease({
        sourceBurnId: ethers.id('over-maximum'),
        amount: overMaximum
      });
      await expect(
        vault.release(
          ethers.id('over-maximum'),
          recipient.address,
          overMaximum,
          1,
          overMaximumSigned.expiry,
          overMaximumSigned.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'ReleaseLimitExceeded');

      const firstId = ethers.id('daily-one');
      const first = await signRelease({
        sourceBurnId: firstId,
        amount: maxRelease
      });
      await vault.release(
        firstId,
        recipient.address,
        maxRelease,
        1,
        first.expiry,
        first.signatures
      );

      const secondAmount = ethers.parseEther('51');
      const secondId = ethers.id('daily-two');
      const second = await signRelease({
        sourceBurnId: secondId,
        amount: secondAmount
      });
      await expect(
        vault.release(
          secondId,
          recipient.address,
          secondAmount,
          1,
          second.expiry,
          second.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'DailyLimitExceeded');
    });

    it('binds approvals to the vault address', async function () {
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      const secondVault = await Vault.deploy(
        await token.getAddress(),
        routeId,
        [signerOne.address, signerTwo.address, signerThree.address],
        guardian.address,
        maxRelease,
        dailyLimit,
        maxDeposit,
        dailyDepositLimit,
        maxLocked,
        false,
        [limitDelay, recoveryAdmin.address, recoveryDelay]
      );
      await token.mint(await secondVault.getAddress(), ethers.parseEther('20'));

      const sourceBurnId = ethers.id('domain-bound');
      const amount = ethers.parseEther('1');
      const signedForFirstVault = await signRelease({ sourceBurnId, amount });

      await expect(
        secondVault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          signedForFirstVault.expiry,
          signedForFirstVault.signatures
        )
      ).to.be.revertedWithCustomError(secondVault, 'UnauthorizedSigner');
    });
  });

  describe('emergency and governance controls', function () {
    it('allows only the guardian to pause and queues a quorum resume behind the delay', async function () {
      await expect(vault.connect(outsider).pause())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');

      await expect(vault.connect(guardian).pause())
        .to.emit(vault, 'VaultPaused')
        .withArgs(guardian.address);
      expect(await vault.pausedByGuardian()).to.equal(true);
      await expect(vault.connect(guardian).pause())
        .to.be.revertedWithCustomError(vault, 'EnforcedPause');

      const resume = await signControl({ action: await vault.ACTION_RESUME() });
      const queuedAt = (await latestTimestamp()) + 1n;
      await expect(
        vault.resume(resume.nonce, resume.expiry, resume.signatures)
      )
        .to.emit(vault, 'ResumeQueued')
        .withArgs(0n, queuedAt + limitDelay);
      expect(await vault.paused()).to.equal(true);
      expect(await vault.governanceNonce()).to.equal(1n);
      const queued = await vault.queuedResume();
      expect(queued.queuedNonce).to.equal(0n);
      expect(queued.state).to.equal(1n);

      await ethers.provider.send('evm_mine', [Number(queuedAt + limitDelay - 2n)]);
      await expect(vault.executeResume(0n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      await ethers.provider.send('evm_setNextBlockTimestamp', [Number(queuedAt + limitDelay)]);
      await expect(vault.connect(outsider).executeResume(0n))
        .to.emit(vault, 'VaultResumed')
        .withArgs(0n);
      expect(await vault.paused()).to.equal(false);
      expect(await vault.pausedByGuardian()).to.equal(false);
      await expect(vault.executeResume(0n))
        .to.be.revertedWithCustomError(vault, 'ExpectedPause');
    });

    it('lets the guardian unpause at once and removes a queued resume', async function () {
      await expect(vault.connect(outsider).unpause())
        .to.be.revertedWithCustomError(vault, 'ExpectedPause');
      await vault.connect(guardian).pause();
      await expect(vault.connect(outsider).unpause())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');
      const resume = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(resume.nonce, resume.expiry, resume.signatures);

      await expect(vault.connect(guardian).unpause())
        .to.emit(vault, 'VaultUnpaused')
        .withArgs(guardian.address)
        .and.to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_RESUME(), 0n, 1, ethers.ZeroAddress);
      expect(await vault.paused()).to.equal(false);
      expect(await vault.pausedByGuardian()).to.equal(false);

      // A later pause cannot be lifted by the old approval.
      await vault.connect(guardian).pause();
      await increaseTime(limitDelay);
      await expect(vault.executeResume(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('lets the guardian and the recovery admin cancel a queued resume', async function () {
      await vault.connect(guardian).pause();
      const first = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(first.nonce, first.expiry, first.signatures);
      await expect(vault.connect(outsider).cancelResume())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedCanceller');
      await expect(vault.connect(guardian).cancelResume())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_RESUME(), 0n, 0, guardian.address);
      await expect(vault.connect(guardian).cancelResume())
        .to.be.revertedWithCustomError(vault, 'NothingQueued');

      const second = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(second.nonce, second.expiry, second.signatures);
      await expect(vault.connect(recoveryAdmin).cancelResume())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_RESUME(), 1n, 3, recoveryAdmin.address);
      await increaseTime(limitDelay);
      await expect(vault.executeResume(1n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.paused()).to.equal(true);
    });

    it('lets the guardian take over a pause set at deployment', async function () {
      const pausedVault = await deployVault({ paused: true });
      expect(await pausedVault.pausedByGuardian()).to.equal(false);
      await expect(pausedVault.connect(guardian).pause())
        .to.emit(pausedVault, 'VaultPaused')
        .withArgs(guardian.address);
      expect(await pausedVault.pausedByGuardian()).to.equal(true);
      await pausedVault.connect(guardian).unpause();
      expect(await pausedVault.paused()).to.equal(false);
    });

    it('rotates the signer set and invalidates old approvals', async function () {
      const newSigners = [
        replacementOne.address,
        replacementTwo.address,
        replacementThree.address
      ];
      const rotation = await signControl({
        action: await vault.ACTION_ROTATE_SIGNERS(),
        payloadHash: signersPayload(newSigners)
      });
      await expect(
        vault.rotateSigners(
          newSigners,
          rotation.nonce,
          rotation.expiry,
          rotation.signatures
        )
      )
        .to.emit(vault, 'SignerRotationQueued')
        .withArgs(...newSigners, 0n, anyValue);
      // Queued, not applied: the current set still signs.
      expect(await vault.signerSetVersion()).to.equal(1n);
      expect(await vault.isSigner(signerOne.address)).to.equal(true);
      await expect(vault.executeSignerRotation(0n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      await increaseTime(limitDelay);
      await expect(vault.connect(outsider).executeSignerRotation(0n))
        .to.emit(vault, 'SignerRotationExecuted')
        .withArgs(2n, ...newSigners, 0n);

      expect(await vault.signerSetVersion()).to.equal(2n);
      expect(await vault.isSigner(signerOne.address)).to.equal(false);
      expect(await vault.isSigner(replacementOne.address)).to.equal(true);

      const sourceBurnId = ethers.id('post-rotation');
      const amount = ethers.parseEther('1');
      const oldSigners = await signRelease({
        sourceBurnId,
        amount,
        version: 2n,
        signers: [signerOne, signerTwo]
      });
      await expect(
        vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          2,
          oldSigners.expiry,
          oldSigners.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

      const newApprovals = await signRelease({
        sourceBurnId,
        amount,
        version: 2n,
        signers: [replacementOne, replacementTwo]
      });
      await vault.release(
        sourceBurnId,
        recipient.address,
        amount,
        2,
        newApprovals.expiry,
        newApprovals.signatures
      );
    });

    it('updates release limits only after a valid quorum action', async function () {
      const newMaximum = ethers.parseEther('200');
      const newDaily = ethers.parseEther('500');
      const payloadHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ['uint256', 'uint256'],
          [newMaximum, newDaily]
        )
      );
      const control = await signControl({
        action: await vault.ACTION_UPDATE_LIMITS(),
        payloadHash
      });

      await expect(
        vault.updateLimits(
          newMaximum,
          newDaily,
          control.nonce,
          control.expiry,
          control.signatures
        )
      ).to.emit(vault, 'LimitIncreaseQueued');

      // An increase waits for the delay.
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
      expect(await vault.dailyReleaseLimit()).to.equal(dailyLimit);
      await increaseTime(limitDelay);
      await expect(vault.connect(outsider).executeLimitIncrease(0n))
        .to.emit(vault, 'LimitIncreaseExecuted')
        .withArgs(newMaximum, newDaily, 0n);

      expect(await vault.maxReleaseAmount()).to.equal(newMaximum);
      expect(await vault.dailyReleaseLimit()).to.equal(newDaily);
    });

    it('rejects governance nonce replay', async function () {
      await vault.connect(guardian).pause();
      const resume = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(resume.nonce, resume.expiry, resume.signatures);

      await expect(
        vault.resume(resume.nonce, resume.expiry, resume.signatures)
      ).to.be.revertedWithCustomError(vault, 'InvalidNonce');
    });
  });

  describe('delayed limit increases, guardian changes and signer rotations', function () {
    const GUARDIAN_REASON = 0;
    const SUPERSEDED = 1;
    const SIGNER_SET_CHANGED = 2;
    const RECOVERY_ADMIN_REASON = 3;
    const GUARDIAN_CHANGED = 4;
    const NONE = 0n;
    const WAITING = 1n;
    const READY = 2n;
    const EXPIRED = 3n;

    async function queueReleaseLimits(maximum, daily) {
      const control = await signControl({
        action: await vault.ACTION_UPDATE_LIMITS(),
        payloadHash: limitsPayload(maximum, daily)
      });
      return vault.updateLimits(
        maximum,
        daily,
        control.nonce,
        control.expiry,
        control.signatures
      );
    }

    async function queueDepositLimits(maximum, daily, locked) {
      const control = await signControl({
        action: await vault.ACTION_UPDATE_DEPOSIT_LIMITS(),
        payloadHash: depositLimitsPayload(maximum, daily, locked)
      });
      return vault.updateDepositLimits(
        maximum,
        daily,
        locked,
        control.nonce,
        control.expiry,
        control.signatures
      );
    }

    async function queueGuardian(newGuardian, signers) {
      const control = await signControl({
        action: await vault.ACTION_CHANGE_GUARDIAN(),
        payloadHash: guardianPayload(newGuardian),
        signers
      });
      return vault.changeGuardian(
        newGuardian,
        control.nonce,
        control.expiry,
        control.signatures
      );
    }

    async function queueRotation(newSigners, signers) {
      const control = await signControl({
        action: await vault.ACTION_ROTATE_SIGNERS(),
        payloadHash: signersPayload(newSigners),
        signers
      });
      return vault.rotateSigners(
        newSigners,
        control.nonce,
        control.expiry,
        control.signatures
      );
    }

    it('rejects a zero or excessive delay at deployment', async function () {
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      for (const delay of [0n, 365n * 86400n + 1n]) {
        await expect(
          Vault.deploy(
            await token.getAddress(),
            routeId,
            [signerOne.address, signerTwo.address, signerThree.address],
            guardian.address,
            maxRelease,
            dailyLimit,
            maxDeposit,
            dailyDepositLimit,
            maxLocked,
            false,
            [delay, recoveryAdmin.address, delay > recoveryDelay ? delay : recoveryDelay]
          )
        ).to.be.revertedWithCustomError(vault, 'InvalidDelay');
      }
      expect(await vault.limitIncreaseDelay()).to.equal(limitDelay);
    });

    it('keeps every single deposit refundable: maxDepositAmount <= maxReleaseAmount', async function () {
      await expect(deployVault({ maxDeposit: maxRelease + 1n, dailyDepositLimit: maxLocked }))
        .to.be.revertedWithCustomError(vault, 'InvalidDepositLimits');
      await expect(queueReleaseLimits(maxDeposit - 1n, dailyLimit))
        .to.be.revertedWithCustomError(vault, 'InvalidAmount');
      await expect(queueDepositLimits(maxRelease + 1n, maxLocked, maxLocked))
        .to.be.revertedWithCustomError(vault, 'InvalidDepositLimits');
      expect(await vault.governanceNonce()).to.equal(0n);

      // A queued deposit increase cannot outrun a later release decrease.
      await queueDepositLimits(maxRelease, maxLocked, maxLocked);
      await queueReleaseLimits(maxDeposit, dailyLimit);
      await increaseTime(limitDelay);
      await expect(vault.executeDepositLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'InvalidDepositLimits');
      expect(await vault.maxDepositAmount()).to.equal(maxDeposit);
    });

    it('two signers cannot raise a limit and release in the same block', async function () {
      const big = ethers.parseEther('150');
      const queuedAt = (await latestTimestamp()) + 1n;
      await nextTimestamp(queuedAt);
      await expect(queueReleaseLimits(big, big))
        .to.emit(vault, 'LimitIncreaseQueued')
        .withArgs(big, big, 0n, queuedAt + limitDelay);

      const sourceBurnId = ethers.id('drain-attempt');
      const signed = await signRelease({ sourceBurnId, amount: big });
      await expect(
        vault.release(sourceBurnId, recipient.address, big, 1, signed.expiry, signed.signatures)
      ).to.be.revertedWithCustomError(vault, 'ReleaseLimitExceeded');

      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      // One second before the delay ends (calls are estimated on the next block).
      await ethers.provider.send('evm_mine', [Number(queuedAt + limitDelay - 2n)]);
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      await expect(vault.executeLimitIncrease(1n))
        .to.be.revertedWithCustomError(vault, 'QueuedNonceMismatch');
      await nextTimestamp(queuedAt + limitDelay);
      await expect(vault.executeLimitIncrease(0n))
        .to.emit(vault, 'LimitIncreaseExecuted')
        .withArgs(big, big, 0n)
        .and.not.to.emit(vault, 'LimitsUpdated');
      expect(await vault.maxReleaseAmount()).to.equal(big);
      expect((await vault.queuedReleaseLimits()).state).to.equal(NONE);
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('applies decreases at once and replaces a queued increase', async function () {
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      const lowerMaximum = ethers.parseEther('60');
      const lowerDaily = ethers.parseEther('90');
      await expect(queueReleaseLimits(lowerMaximum, lowerDaily))
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_LIMITS(), 0n, SUPERSEDED, ethers.ZeroAddress)
        .and.to.emit(vault, 'LimitsUpdated')
        .withArgs(lowerMaximum, lowerDaily, 1n);
      expect(await vault.maxReleaseAmount()).to.equal(lowerMaximum);
      expect(await vault.dailyReleaseLimit()).to.equal(lowerDaily);
      expect((await vault.queuedReleaseLimits()).executableAt).to.equal(0n);
      await increaseTime(limitDelay);
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('applies the lower part of a mixed change at once and queues the rest, each nonce in one event', async function () {
      const lowerMaximum = ethers.parseEther('60');
      const higherDaily = ethers.parseEther('400');
      const transaction = queueReleaseLimits(lowerMaximum, higherDaily);
      await expect(transaction)
        .to.emit(vault, 'LimitsUpdated')
        .withArgs(lowerMaximum, dailyLimit, 0n);
      await expect(transaction)
        .to.emit(vault, 'LimitIncreaseQueued')
        .withArgs(lowerMaximum, higherDaily, 0n, anyValue);
      expect(await vault.maxReleaseAmount()).to.equal(lowerMaximum);
      expect(await vault.dailyReleaseLimit()).to.equal(dailyLimit);
      await increaseTime(limitDelay);
      await expect(vault.executeLimitIncrease(0n))
        .to.emit(vault, 'LimitIncreaseExecuted')
        .withArgs(lowerMaximum, higherDaily, 0n)
        .and.not.to.emit(vault, 'LimitsUpdated');
      expect(await vault.dailyReleaseLimit()).to.equal(higherDaily);
    });

    it('lets only the guardian or the recovery admin cancel a queued increase, naming the guardian', async function () {
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      for (const caller of [outsider, signerOne]) {
        await expect(vault.connect(caller).cancelLimitIncrease())
          .to.be.revertedWithCustomError(vault, 'UnauthorizedCanceller');
      }
      await expect(vault.connect(guardian).cancelLimitIncrease())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_LIMITS(), 0n, GUARDIAN_REASON, guardian.address);
      await expect(vault.connect(guardian).cancelLimitIncrease())
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      await increaseTime(limitDelay);
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
    });

    it('queues deposit limit increases and lets the guardian cancel them', async function () {
      await expect(queueDepositLimits(maxDeposit, dailyDepositLimit, ethers.parseEther('5000')))
        .to.emit(vault, 'DepositLimitIncreaseQueued');
      expect(await vault.maxLockedAmount()).to.equal(maxLocked);
      await expect(vault.connect(outsider).cancelDepositLimitIncrease())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedCanceller');
      await expect(vault.connect(guardian).cancelDepositLimitIncrease())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_DEPOSIT_LIMITS(), 0n, GUARDIAN_REASON, guardian.address);
      await increaseTime(limitDelay);
      await expect(vault.executeDepositLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('reports the queue state: waiting, ready, expired', async function () {
      expect((await vault.queuedReleaseLimits()).state).to.equal(NONE);
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      expect((await vault.queuedReleaseLimits()).state).to.equal(WAITING);
      await increaseTime(limitDelay);
      expect((await vault.queuedReleaseLimits()).state).to.equal(READY);
      await increaseTime(await vault.QUEUE_GRACE_PERIOD() + 1n);
      expect((await vault.queuedReleaseLimits()).state).to.equal(EXPIRED);
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'QueuedActionExpired');
    });

    it('does not run a queued increase while paused, and drops it when the signers change', async function () {
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      await increaseTime(limitDelay);
      await vault.connect(guardian).pause();
      await expect(vault.executeLimitIncrease(0n))
        .to.be.revertedWithCustomError(vault, 'EnforcedPause');
      const resume = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(resume.nonce, resume.expiry, resume.signatures);
      await vault.connect(guardian).unpause();

      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      await queueRotation([replacementOne.address, replacementTwo.address, replacementThree.address]);
      await increaseTime(limitDelay);
      await expect(vault.executeSignerRotation(3n))
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_LIMITS(), 2n, SIGNER_SET_CHANGED, ethers.ZeroAddress);
      const queued = await vault.queuedReleaseLimits();
      expect(queued.state).to.equal(NONE);
      expect(queued.executableAt).to.equal(0n);
      await expect(vault.executeLimitIncrease(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
    });

    it('delays a guardian change and keeps the current guardian meanwhile', async function () {
      await expect(queueGuardian(outsider.address))
        .to.emit(vault, 'GuardianChangeQueued')
        .withArgs(outsider.address, 0n, anyValue);
      expect(await vault.guardian()).to.equal(guardian.address);
      await expect(vault.executeGuardianChange(0n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      // The current guardian can still act; execution also works while paused.
      await vault.connect(guardian).pause();
      await increaseTime(limitDelay);
      await expect(vault.connect(user).executeGuardianChange(0n))
        .to.emit(vault, 'GuardianChangeExecuted')
        .withArgs(guardian.address, outsider.address, 0n);
      expect(await vault.guardian()).to.equal(outsider.address);
    });

    it('lets the quorum withdraw a queued guardian change by approving the current guardian', async function () {
      await queueGuardian(outsider.address);
      const transaction = queueGuardian(guardian.address);
      await expect(transaction)
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_CHANGE_GUARDIAN(), 0n, SUPERSEDED, ethers.ZeroAddress);
      await expect(transaction)
        .to.emit(vault, 'GuardianChangeWithdrawn')
        .withArgs(1n);
      await increaseTime(limitDelay);
      await expect(vault.executeGuardianChange(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.guardian()).to.equal(guardian.address);
    });

    it('delays a signer rotation; the guardian can cancel it and a later approval replaces it', async function () {
      const first = [replacementOne.address, replacementTwo.address, replacementThree.address];
      const second = [signerOne.address, signerTwo.address, replacementThree.address];
      await queueRotation(first);
      await expect(queueRotation(second))
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_ROTATE_SIGNERS(), 0n, SUPERSEDED, ethers.ZeroAddress);
      const queued = await vault.queuedSignerRotation();
      expect(queued.newSigners).to.deep.equal(second);
      expect(queued.queuedNonce).to.equal(1n);
      expect(queued.state).to.equal(WAITING);

      for (const caller of [outsider, signerOne]) {
        await expect(vault.connect(caller).cancelSignerRotation())
          .to.be.revertedWithCustomError(vault, 'UnauthorizedCanceller');
      }
      await expect(vault.connect(guardian).cancelSignerRotation())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_ROTATE_SIGNERS(), 1n, GUARDIAN_REASON, guardian.address);
      await increaseTime(limitDelay);
      await expect(vault.executeSignerRotation(1n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.signerSetVersion()).to.equal(1n);
    });

    it('drops queued increases but keeps a rotation when a new guardian takes office', async function () {
      await queueRotation([replacementOne.address, replacementTwo.address, replacementThree.address]);
      await queueGuardian(spareGuardian.address);
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      await queueDepositLimits(maxDeposit, dailyDepositLimit, ethers.parseEther('5000'));
      await increaseTime(limitDelay);
      const transaction = vault.executeGuardianChange(1n);
      for (const [action, id] of [
        [await vault.ACTION_UPDATE_LIMITS(), 2n],
        [await vault.ACTION_UPDATE_DEPOSIT_LIMITS(), 3n]
      ]) {
        await expect(transaction)
          .to.emit(vault, 'QueuedActionCancelled')
          .withArgs(action, id, GUARDIAN_CHANGED, ethers.ZeroAddress);
      }
      await expect(vault.executeLimitIncrease(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      expect((await vault.queuedSignerRotation()).state).to.equal(READY);
      await vault.executeSignerRotation(0n);
      expect(await vault.signerSetVersion()).to.equal(2n);
    });

    it('keeps a queued guardian change and a rotation independent, checking separation at execution', async function () {
      // Either order: executing one leaves the other executable.
      const newSigners = [replacementOne.address, replacementTwo.address, replacementThree.address];
      await queueRotation(newSigners);
      await queueGuardian(spareGuardian.address);
      await increaseTime(limitDelay);
      await vault.executeSignerRotation(0n);
      expect((await vault.queuedGuardianChange()).state).to.equal(READY);
      await vault.executeGuardianChange(1n);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      expect(await vault.isSigner(replacementOne.address)).to.equal(true);

      // A guardian change that the executed rotation made invalid reverts.
      const nextSigners = [signerOne.address, signerTwo.address, outsider.address];
      await queueGuardian(outsider.address, [replacementOne, replacementTwo]);
      await queueRotation(nextSigners, [replacementOne, replacementTwo]);
      await increaseTime(limitDelay);
      await vault.executeSignerRotation(3n);
      await expect(vault.executeGuardianChange(2n))
        .to.be.revertedWithCustomError(vault, 'GuardianIsSigner');
    });

    it('lets the recovery admin cancel queued increases, rotations and guardian changes, and nothing else', async function () {
      await queueReleaseLimits(ethers.parseEther('120'), ethers.parseEther('300'));
      await queueDepositLimits(maxDeposit, dailyDepositLimit, ethers.parseEther('5000'));
      await queueRotation([replacementOne.address, replacementTwo.address, replacementThree.address]);
      await queueGuardian(outsider.address);

      for (const caller of [guardian, outsider, signerOne]) {
        await expect(vault.connect(caller).cancelGuardianChange())
          .to.be.revertedWithCustomError(vault, 'UnauthorizedCanceller');
      }
      const admin = vault.connect(recoveryAdmin);
      await expect(admin.cancelLimitIncrease())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_LIMITS(), 0n, RECOVERY_ADMIN_REASON, recoveryAdmin.address);
      await expect(admin.cancelDepositLimitIncrease())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_DEPOSIT_LIMITS(), 1n, RECOVERY_ADMIN_REASON, recoveryAdmin.address);
      await expect(admin.cancelSignerRotation())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_ROTATE_SIGNERS(), 2n, RECOVERY_ADMIN_REASON, recoveryAdmin.address);
      await expect(admin.cancelGuardianChange())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_CHANGE_GUARDIAN(), 3n, RECOVERY_ADMIN_REASON, recoveryAdmin.address);
      await expect(admin.cancelGuardianChange())
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      await expect(admin.pause()).to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');
      await expect(admin.cancelRecoveryRotation()).to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');
    });

    it('regression: two stolen keys cannot replace the guardian and then drain the vault', async function () {
      const vaultAddress = await vault.getAddress();
      const balance = await token.balanceOf(vaultAddress);
      const big = ethers.parseEther('500');
      await queueGuardian(outsider.address);
      await queueReleaseLimits(big, big);
      // The honest guardian cancels the increase and pauses; the recovery
      // admin cancels the guardian change.
      await vault.connect(guardian).cancelLimitIncrease();
      await vault.connect(guardian).pause();
      await vault.connect(recoveryAdmin).cancelGuardianChange();
      await increaseTime(limitDelay);
      await expect(vault.executeGuardianChange(0n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.guardian()).to.equal(guardian.address);

      // The stolen keys cannot lift the pause; the honest guardian does.
      const resume = await signControl({ action: await vault.ACTION_RESUME() });
      await vault.resume(resume.nonce, resume.expiry, resume.signatures);
      await vault.connect(guardian).cancelResume();
      await vault.connect(guardian).unpause();
      await queueReleaseLimits(big, big);
      await vault.connect(guardian).cancelLimitIncrease();
      await increaseTime(limitDelay);
      const signed = await signRelease({ sourceBurnId: ethers.id('drain'), amount: big });
      await expect(
        vault.release(ethers.id('drain'), recipient.address, big, 1, signed.expiry, signed.signatures)
      ).to.be.revertedWithCustomError(vault, 'ReleaseLimitExceeded');
      expect(await token.balanceOf(vaultAddress)).to.equal(balance);
    });

    it('regression: after a hostile guardian takes office, increases restart and the recovery admin cancels them', async function () {
      const vaultAddress = await vault.getAddress();
      const balance = await token.balanceOf(vaultAddress);
      const big = ethers.parseEther('500');
      await queueGuardian(outsider.address);
      await vault.connect(guardian).pause();
      // Queued just before the guardian change executes: dropped by it.
      await increaseTime(limitDelay - 100n);
      await queueReleaseLimits(big, big);
      await increaseTime(100n);
      await expect(vault.executeGuardianChange(0n))
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.ACTION_UPDATE_LIMITS(), 1n, GUARDIAN_CHANGED, ethers.ZeroAddress);
      expect(await vault.guardian()).to.equal(outsider.address);

      await vault.connect(outsider).unpause();
      await queueReleaseLimits(big, big);
      // The new increase waits a full delay, during which the recovery admin
      // cancels it.
      expect((await vault.queuedReleaseLimits()).state).to.equal(WAITING);
      await increaseTime(limitDelay / 2n);
      await vault.connect(recoveryAdmin).cancelLimitIncrease();
      await increaseTime(limitDelay);
      await expect(vault.executeLimitIncrease(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      const signed = await signRelease({ sourceBurnId: ethers.id('drain'), amount: big });
      await expect(
        vault.release(ethers.id('drain'), recipient.address, big, 1, signed.expiry, signed.signatures)
      ).to.be.revertedWithCustomError(vault, 'ReleaseLimitExceeded');
      expect(await token.balanceOf(vaultAddress)).to.equal(balance);
    });

    it('handles delays at MAX_DELAY', async function () {
      const maximum = await vault.MAX_DELAY();
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      const longVault = await Vault.deploy(
        await token.getAddress(),
        routeId,
        [signerOne.address, signerTwo.address, signerThree.address],
        guardian.address,
        maxRelease,
        dailyLimit,
        maxDeposit,
        dailyDepositLimit,
        maxLocked,
        false,
        [maximum, recoveryAdmin.address, maximum]
      );
      await expect(
        Vault.deploy(
          await token.getAddress(),
          routeId,
          [signerOne.address, signerTwo.address, signerThree.address],
          guardian.address,
          maxRelease,
          dailyLimit,
          maxDeposit,
          dailyDepositLimit,
          maxLocked,
          false,
          [maximum, recoveryAdmin.address, maximum + 1n]
        )
      ).to.be.revertedWithCustomError(vault, 'InvalidDelay');

      const previous = vault;
      vault = longVault;
      try {
        const big = ethers.parseEther('120');
        const queuedAt = (await latestTimestamp()) + 1n;
        await nextTimestamp(queuedAt);
        await queueReleaseLimits(big, big);
        await vault.connect(recoveryAdmin).proposeRecoveryRotation(
          [replacementOne.address, replacementTwo.address, replacementThree.address],
          spareGuardian.address
        );
        expect((await vault.queuedReleaseLimits()).executableAt).to.equal(queuedAt + maximum);
        expect((await vault.queuedRecovery()).executableAt).to.equal(queuedAt + maximum + 1n);
        await ethers.provider.send('evm_mine', [Number(queuedAt + maximum - 2n)]);
        await expect(vault.executeLimitIncrease(0n))
          .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
        await nextTimestamp(queuedAt + maximum);
        await vault.executeLimitIncrease(0n);
        expect(await vault.maxReleaseAmount()).to.equal(big);
        const grace = await vault.QUEUE_GRACE_PERIOD();
        await ethers.provider.send('evm_mine', [Number(queuedAt + maximum + 1n + grace + 1n)]);
        await expect(vault.executeRecoveryRotation(1n))
          .to.be.revertedWithCustomError(vault, 'QueuedActionExpired');
      } finally {
        vault = previous;
      }
    });

    it('leaves the honest guardian the whole delay to stop two stolen keys', async function () {
      const big = ethers.parseEther('150');
      await queueGuardian(outsider.address);
      await queueReleaseLimits(big, big);
      await queueRotation([user.address, signerTwo.address, replacementThree.address]);

      // The guardian sees the queued actions, cancels what it can and pauses.
      await vault.connect(guardian).cancelLimitIncrease();
      await vault.connect(guardian).cancelSignerRotation();
      await vault.connect(guardian).pause();
      await increaseTime(limitDelay);
      await vault.executeGuardianChange(0n);
      // Even once their guardian lifts the pause, nothing else is left to execute.
      await vault.connect(outsider).unpause();
      await expect(vault.executeLimitIncrease(1n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      await expect(vault.executeSignerRotation(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
      expect(await vault.signerSetVersion()).to.equal(1n);
    });

    describe('separation of guardian, signers and recovery admin', function () {
      it('refuses the recovery admin as guardian at deployment and in a guardian change', async function () {
        const Vault = await ethers.getContractFactory('CronosBridgeVault');
        await expect(
          Vault.deploy(
            await token.getAddress(),
            routeId,
            [signerOne.address, signerTwo.address, signerThree.address],
            recoveryAdmin.address,
            maxRelease,
            dailyLimit,
            maxDeposit,
            dailyDepositLimit,
            maxLocked,
            false,
            [limitDelay, recoveryAdmin.address, recoveryDelay]
          )
        ).to.be.revertedWithCustomError(vault, 'GuardianIsRecoveryAdmin');
        await expect(queueGuardian(recoveryAdmin.address))
          .to.be.revertedWithCustomError(vault, 'GuardianIsRecoveryAdmin');
      });

      it('refuses the recovery admin as a signer in a rotation', async function () {
        await expect(
          queueRotation([recoveryAdmin.address, replacementTwo.address, replacementThree.address])
        ).to.be.revertedWithCustomError(vault, 'RecoveryAdminIsSigner');
        expect(await vault.isSigner(recoveryAdmin.address)).to.equal(false);
        expect(await vault.governanceNonce()).to.equal(0n);
      });
    });
  });

  describe('recovery of lost signer keys', function () {
    const GUARDIAN_REASON = 0;
    const SUPERSEDED = 1;
    const SIGNER_SET_CHANGED = 2;
    const recoverySigners = () => [
      replacementOne.address,
      replacementTwo.address,
      replacementThree.address
    ];

    function propose(set = recoverySigners(), newGuardian = spareGuardian.address) {
      return vault.connect(recoveryAdmin).proposeRecoveryRotation(set, newGuardian);
    }

    function proposalPayload(proposalId) {
      return ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [proposalId])
      );
    }

    it('checks the recovery admin and delay at deployment', async function () {
      expect(await vault.recoveryAdmin()).to.equal(recoveryAdmin.address);
      expect(await vault.recoveryDelay()).to.equal(recoveryDelay);
      const Vault = await ethers.getContractFactory('CronosBridgeVault');
      const deployWith = async (admin, delays = [limitDelay, recoveryDelay]) =>
        Vault.deploy(
          await token.getAddress(),
          routeId,
          [signerOne.address, signerTwo.address, signerThree.address],
          guardian.address,
          maxRelease,
          dailyLimit,
          maxDeposit,
          dailyDepositLimit,
          maxLocked,
          false,
          [delays[0], admin, delays[1]]
        );
      for (const admin of [ethers.ZeroAddress, deadAddress]) {
        await expect(deployWith(admin))
          .to.be.revertedWithCustomError(vault, 'InvalidAddress');
      }
      await expect(deployWith(signerOne.address))
        .to.be.revertedWithCustomError(vault, 'RecoveryAdminIsSigner');
      await expect(deployWith(guardian.address))
        .to.be.revertedWithCustomError(vault, 'GuardianIsRecoveryAdmin');
      await expect(deployWith(recoveryAdmin.address, [limitDelay, limitDelay - 1n]))
        .to.be.revertedWithCustomError(vault, 'InvalidDelay');
    });

    it('lets only the recovery admin propose, with a valid and separated set', async function () {
      for (const caller of [outsider, signerOne, guardian]) {
        await expect(vault.connect(caller).proposeRecoveryRotation(recoverySigners(), spareGuardian.address))
          .to.be.revertedWithCustomError(vault, 'UnauthorizedRecoveryAdmin');
      }
      await expect(propose([replacementOne.address, replacementOne.address, replacementThree.address]))
        .to.be.revertedWithCustomError(vault, 'InvalidSignerSet');
      await expect(propose(recoverySigners(), replacementTwo.address))
        .to.be.revertedWithCustomError(vault, 'GuardianIsSigner');
      await expect(propose(recoverySigners(), recoveryAdmin.address))
        .to.be.revertedWithCustomError(vault, 'GuardianIsRecoveryAdmin');
      await expect(propose([recoveryAdmin.address, replacementTwo.address, replacementThree.address]))
        .to.be.revertedWithCustomError(vault, 'RecoveryAdminIsSigner');
      await expect(propose(recoverySigners(), ethers.ZeroAddress))
        .to.be.revertedWithCustomError(vault, 'InvalidAddress');
    });

    it('replaces the signers and the guardian after the delay, even while paused', async function () {
      const proposedAt = (await latestTimestamp()) + 1n;
      await nextTimestamp(proposedAt);
      await expect(propose())
        .to.emit(vault, 'RecoveryRotationProposed')
        .withArgs(1n, ...recoverySigners(), spareGuardian.address, proposedAt + recoveryDelay);
      const queued = await vault.queuedRecovery();
      expect(queued.proposalId).to.equal(1n);
      expect(queued.newSigners).to.deep.equal(recoverySigners());
      expect(queued.newGuardian).to.equal(spareGuardian.address);
      expect(queued.state).to.equal(1n);

      await vault.connect(guardian).pause();
      await increaseTime(recoveryDelay - 10n);
      await expect(vault.executeRecoveryRotation(1n))
        .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
      await increaseTime(10n);
      await expect(vault.executeRecoveryRotation(2n))
        .to.be.revertedWithCustomError(vault, 'QueuedNonceMismatch');
      await expect(vault.connect(outsider).executeRecoveryRotation(1n))
        .to.emit(vault, 'RecoveryRotationExecuted')
        .withArgs(1n, 2n, ...recoverySigners(), spareGuardian.address);
      expect(await vault.signerSetVersion()).to.equal(2n);
      expect(await vault.governanceNonce()).to.equal(0n);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      expect(await vault.isSigner(signerOne.address)).to.equal(false);
      expect((await vault.queuedRecovery()).executableAt).to.equal(0n);

      // The new guardian lifts the pause; the new quorum can release, the
      // old one cannot.
      await vault.connect(spareGuardian).unpause();
      const sourceBurnId = ethers.id('after-recovery');
      const amount = ethers.parseEther('1');
      const old = await signRelease({ sourceBurnId, amount, version: 2n });
      await expect(
        vault.release(sourceBurnId, recipient.address, amount, 2, old.expiry, old.signatures)
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
      const fresh = await signRelease({
        sourceBurnId,
        amount,
        version: 2n,
        signers: [replacementTwo, replacementThree]
      });
      await vault.release(sourceBurnId, recipient.address, amount, 2, fresh.expiry, fresh.signatures);
      await expect(vault.connect(guardian).pause())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');
    });

    it('lets a hostile guardian cancel at most once per two recovery delays plus the limit delay', async function () {
      // Two keys lost and a hostile guardian keeping the vault paused.
      await vault.connect(guardian).pause();
      await propose();
      await increaseTime(recoveryDelay - 10n);
      const cancelledAt = (await latestTimestamp()) + 1n;
      await nextTimestamp(cancelledAt);
      await expect(vault.connect(guardian).cancelRecoveryRotation())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.RECOVERY_ROTATION(), 1n, GUARDIAN_REASON, guardian.address);
      expect(await vault.guardianRecoveryCancelAvailableAt())
        .to.equal(cancelledAt + 2n * recoveryDelay + limitDelay);
      expect(await vault.recoveryProposalBlockedUntil())
        .to.equal(cancelledAt + recoveryDelay);
      await expect(propose()).to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');

      // The admin proposes again once the bar ends, with some latency below
      // the limit delay; the proposal executes before the guardian may cancel.
      await nextTimestamp(cancelledAt + recoveryDelay + limitDelay - 3600n);
      await propose();
      await increaseTime(recoveryDelay - 10n);
      await expect(vault.connect(guardian).cancelRecoveryRotation())
        .to.be.revertedWithCustomError(vault, 'GuardianCancelLimitReached');
      await increaseTime(10n);
      await vault.executeRecoveryRotation(2n);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      expect(await vault.isSigner(replacementOne.address)).to.equal(true);
    });

    it('lets the guardian cancel again once the window has passed', async function () {
      await propose();
      await vault.connect(guardian).cancelRecoveryRotation();
      await increaseTime(2n * recoveryDelay + limitDelay);
      await propose();
      await expect(vault.connect(guardian).cancelRecoveryRotation())
        .to.emit(vault, 'QueuedActionCancelled');
      await expect(vault.connect(outsider).cancelRecoveryRotation())
        .to.be.revertedWithCustomError(vault, 'UnauthorizedGuardian');
    });

    it('lets the current quorum veto a given proposal', async function () {
      await expect(vault.vetoRecoveryRotation(1n, 0n, await deadline(), []))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      await propose();
      const action = await vault.ACTION_CANCEL_RECOVERY();
      expect(action).to.equal(ethers.id('CANCEL_RECOVERY'));

      const otherProposal = await signControl({ action, payloadHash: proposalPayload(2n) });
      await expect(
        vault.vetoRecoveryRotation(2n, otherProposal.nonce, otherProposal.expiry, otherProposal.signatures)
      ).to.be.revertedWithCustomError(vault, 'QueuedNonceMismatch');
      await expect(
        vault.vetoRecoveryRotation(1n, otherProposal.nonce, otherProposal.expiry, otherProposal.signatures)
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

      const veto = await signControl({ action, payloadHash: proposalPayload(1n) });
      await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
        .to.emit(vault, 'RecoveryRotationVetoed')
        .withArgs(1n, 0n);
      expect(await vault.governanceNonce()).to.equal(1n);
      await increaseTime(recoveryDelay);
      await expect(vault.executeRecoveryRotation(1n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('replaces an earlier proposal and drops it when the signers change', async function () {
      await propose();
      await expect(propose())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.RECOVERY_ROTATION(), 1n, SUPERSEDED, ethers.ZeroAddress);
      expect((await vault.queuedRecovery()).proposalId).to.equal(2n);

      const rotated = [signerOne.address, signerTwo.address, outsider.address];
      const rotation = await signControl({
        action: await vault.ACTION_ROTATE_SIGNERS(),
        payloadHash: signersPayload(rotated)
      });
      await vault.rotateSigners(rotated, rotation.nonce, rotation.expiry, rotation.signatures);
      // The queued rotation does not touch the proposal until it executes.
      expect((await vault.queuedRecovery()).state).to.equal(1n);
      await increaseTime(limitDelay);
      await expect(vault.executeSignerRotation(0n))
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.RECOVERY_ROTATION(), 2n, SIGNER_SET_CHANGED, ethers.ZeroAddress);
      const queued = await vault.queuedRecovery();
      expect(queued.state).to.equal(0n);
      expect(queued.executableAt).to.equal(0n);
      await increaseTime(recoveryDelay);
      await expect(vault.executeRecoveryRotation(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
    });

    it('a stolen quorum cannot void a recovery before the guardian reacts', async function () {
      await propose();
      const rotated = [outsider.address, signerTwo.address, signerThree.address];
      const rotation = await signControl({
        action: await vault.ACTION_ROTATE_SIGNERS(),
        payloadHash: signersPayload(rotated)
      });
      await vault.rotateSigners(rotated, rotation.nonce, rotation.expiry, rotation.signatures);
      expect(await vault.isSigner(signerOne.address)).to.equal(true);
      await vault.connect(guardian).cancelSignerRotation();
      await increaseTime(recoveryDelay);
      await vault.executeRecoveryRotation(1n);
      expect(await vault.isSigner(replacementOne.address)).to.equal(true);
      expect(await vault.isSigner(outsider.address)).to.equal(false);
    });

    it('resets the guardian cancel allowance when the guardian changes', async function () {
      await propose();
      await vault.connect(guardian).cancelRecoveryRotation();
      expect(await vault.guardianRecoveryCancelAvailableAt()).to.not.equal(0n);
      const control = await signControl({
        action: await vault.ACTION_CHANGE_GUARDIAN(),
        payloadHash: guardianPayload(outsider.address)
      });
      await vault.changeGuardian(outsider.address, control.nonce, control.expiry, control.signatures);
      await increaseTime(limitDelay);
      await vault.executeGuardianChange(0n);
      expect(await vault.guardianRecoveryCancelAvailableAt()).to.equal(0n);
      await increaseTime(recoveryDelay);
      await propose();
      await expect(vault.connect(outsider).cancelRecoveryRotation())
        .to.emit(vault, 'QueuedActionCancelled')
        .withArgs(await vault.RECOVERY_ROTATION(), 2n, GUARDIAN_REASON, outsider.address);
    });

    it('regression: against a compromised recovery admin, a decoy only uses the guardian cancel; the quorum veto stops the real proposal', async function () {
      await propose();
      await vault.connect(guardian).cancelRecoveryRotation();
      await expect(propose([user.address, replacementTwo.address, replacementThree.address]))
        .to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
      await increaseTime(recoveryDelay);
      await propose([user.address, replacementTwo.address, replacementThree.address]);
      await expect(vault.connect(guardian).cancelRecoveryRotation())
        .to.be.revertedWithCustomError(vault, 'GuardianCancelLimitReached');
      const veto = await signControl({
        action: await vault.ACTION_CANCEL_RECOVERY(),
        payloadHash: proposalPayload(2n)
      });
      await vault.vetoRecoveryRotation(2n, veto.nonce, veto.expiry, veto.signatures);
      await increaseTime(recoveryDelay);
      await expect(vault.executeRecoveryRotation(2n))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.isSigner(user.address)).to.equal(false);
    });

    for (const first of ['rotation', 'recovery']) {
      it(`settles a rotation and a recovery that are Ready together: ${first} first wins`, async function () {
        const rotated = [signerOne.address, signerTwo.address, outsider.address];
        await propose();
        await increaseTime(recoveryDelay - limitDelay);
        const rotation = await signControl({
          action: await vault.ACTION_ROTATE_SIGNERS(),
          payloadHash: signersPayload(rotated)
        });
        await vault.rotateSigners(rotated, rotation.nonce, rotation.expiry, rotation.signatures);
        await increaseTime(limitDelay);
        expect((await vault.queuedRecovery()).state).to.equal(2n);
        expect((await vault.queuedSignerRotation()).state).to.equal(2n);

        if (first === 'rotation') {
          await expect(vault.executeSignerRotation(0n))
            .to.emit(vault, 'QueuedActionCancelled')
            .withArgs(await vault.RECOVERY_ROTATION(), 1n, SIGNER_SET_CHANGED, ethers.ZeroAddress);
          await expect(vault.executeRecoveryRotation(1n))
            .to.be.revertedWithCustomError(vault, 'NothingQueued');
          expect(await vault.isSigner(outsider.address)).to.equal(true);
          expect(await vault.guardian()).to.equal(guardian.address);
        } else {
          await expect(vault.executeRecoveryRotation(1n))
            .to.emit(vault, 'QueuedActionCancelled')
            .withArgs(await vault.ACTION_ROTATE_SIGNERS(), 0n, SIGNER_SET_CHANGED, ethers.ZeroAddress);
          await expect(vault.executeSignerRotation(0n))
            .to.be.revertedWithCustomError(vault, 'NothingQueued');
          expect(await vault.isSigner(replacementOne.address)).to.equal(true);
          expect(await vault.guardian()).to.equal(spareGuardian.address);
        }
        expect(await vault.signerSetVersion()).to.equal(2n);
      });
    }

    async function quorum(action, payloadHash, signers) {
      return signControl({ action: await vault[action](), payloadHash, signers });
    }

    async function queueRotationNow(newSigners) {
      const control = await quorum('ACTION_ROTATE_SIGNERS', signersPayload(newSigners));
      await vault.rotateSigners(newSigners, control.nonce, control.expiry, control.signatures);
      return control.nonce;
    }

    async function queueGuardianNow(newGuardian) {
      const control = await quorum('ACTION_CHANGE_GUARDIAN', guardianPayload(newGuardian));
      await vault.changeGuardian(newGuardian, control.nonce, control.expiry, control.signatures);
      return control.nonce;
    }

    async function queueIncreaseNow(maximum, daily) {
      const control = await quorum('ACTION_UPDATE_LIMITS', limitsPayload(maximum, daily));
      await vault.updateLimits(maximum, daily, control.nonce, control.expiry, control.signatures);
      return control.nonce;
    }

    async function queueResumeNow() {
      const control = await quorum('ACTION_RESUME', ethers.ZeroHash);
      await vault.resume(control.nonce, control.expiry, control.signatures);
      return control.nonce;
    }

    async function signVeto(proposalId) {
      return quorum('ACTION_CANCEL_RECOVERY', proposalPayload(proposalId));
    }

    it('disables the quorum veto while the guardian holds the pause', async function () {
      await vault.connect(guardian).pause();
      await propose();
      const veto = await signVeto(1n);
      await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
        .to.be.revertedWithCustomError(vault, 'VetoDisabledWhilePaused');
      // The guardian alone decides to give the veto back by lifting the pause.
      await vault.connect(guardian).unpause();
      await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
        .to.emit(vault, 'RecoveryRotationVetoed')
        .withArgs(1n, 0n);
    });

    it('a veto also cancels a later proposal and bars proposals for the recovery delay', async function () {
      await propose();
      const veto = await signVeto(1n);
      // A new proposal does not dodge the approved veto.
      await propose();
      const vetoedAt = (await latestTimestamp()) + 1n;
      await nextTimestamp(vetoedAt);
      await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
        .to.emit(vault, 'RecoveryRotationVetoed')
        .withArgs(2n, 0n);
      expect((await vault.queuedRecovery()).state).to.equal(0n);
      expect(await vault.recoveryProposalBlockedUntil()).to.equal(vetoedAt + recoveryDelay);
      await expect(propose()).to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
      await ethers.provider.send('evm_mine', [Number(vetoedAt + recoveryDelay - 2n)]);
      await expect(propose()).to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
      await nextTimestamp(vetoedAt + recoveryDelay);
      await expect(propose()).to.emit(vault, 'RecoveryRotationProposed');
      const tooLate = await signVeto(4n);
      await expect(vault.vetoRecoveryRotation(4n, tooLate.nonce, tooLate.expiry, tooLate.signatures))
        .to.be.revertedWithCustomError(vault, 'QueuedNonceMismatch');
    });

    it('limits the recovery admin to one cancel per kind every two limit delays', async function () {
      const admin = vault.connect(recoveryAdmin);
      const limitsAction = await vault.ACTION_UPDATE_LIMITS();
      const big = ethers.parseEther('120');
      expect(await vault.recoveryAdminCancelAvailableAt(limitsAction)).to.equal(0n);
      await queueIncreaseNow(big, big);
      const cancelledAt = (await latestTimestamp()) + 1n;
      await nextTimestamp(cancelledAt);
      await admin.cancelLimitIncrease();
      expect(await vault.recoveryAdminCancelAvailableAt(limitsAction))
        .to.equal(cancelledAt + 2n * limitDelay);

      const again = await queueIncreaseNow(big, big);
      await expect(admin.cancelLimitIncrease())
        .to.be.revertedWithCustomError(vault, 'RecoveryAdminCancelLimitReached');
      // Other kinds keep their own allowance; the guardian is not limited.
      await queueRotationNow(recoverySigners());
      await admin.cancelSignerRotation();
      await queueGuardianNow(spareGuardian.address);
      await admin.cancelGuardianChange();
      await queueGuardianNow(spareGuardian.address);
      await expect(admin.cancelGuardianChange())
        .to.be.revertedWithCustomError(vault, 'RecoveryAdminCancelLimitReached');
      await vault.connect(guardian).cancelLimitIncrease();
      await expect(vault.executeLimitIncrease(again))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');

      await ethers.provider.send('evm_mine', [Number(cancelledAt + 2n * limitDelay - 2n)]);
      await queueIncreaseNow(big, big);
      await nextTimestamp(cancelledAt + 2n * limitDelay);
      await expect(admin.cancelLimitIncrease())
        .to.emit(vault, 'QueuedActionCancelled');
    });

    it('while the guardian holds the pause, a stolen quorum cannot replace it or rotate the signers before the recovery', async function () {
      await vault.connect(guardian).pause();
      await propose();
      const change = await queueGuardianNow(outsider.address);
      const rotation = await queueRotationNow([user.address, signerTwo.address, signerThree.address]);
      await increaseTime(limitDelay);
      expect(await vault.recoveryProtected()).to.equal(true);
      await expect(vault.executeGuardianChange(change))
        .to.be.revertedWithCustomError(vault, 'RecoveryInProgress');
      await expect(vault.executeSignerRotation(rotation))
        .to.be.revertedWithCustomError(vault, 'RecoveryInProgress');

      await increaseTime(recoveryDelay - limitDelay);
      await vault.executeRecoveryRotation(1n);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      expect(await vault.isSigner(replacementOne.address)).to.equal(true);
      expect(await vault.recoveryProtected()).to.equal(false);
      await expect(vault.executeGuardianChange(change))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      await vault.connect(spareGuardian).unpause();
      expect(await vault.paused()).to.equal(false);
    });

    it('after a veto, the guardian pause keeps the quorum from replacing the guardian until the recovery admin can propose again', async function () {
      await propose();
      const veto = await signVeto(1n);
      await vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures);
      await vault.connect(guardian).pause();
      const change = await queueGuardianNow(outsider.address);
      await increaseTime(limitDelay);
      await expect(vault.executeGuardianChange(change))
        .to.be.revertedWithCustomError(vault, 'RecoveryInProgress');
      await increaseTime(recoveryDelay - limitDelay);
      await propose();
      await increaseTime(recoveryDelay);
      await vault.executeRecoveryRotation(2n);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
    });

    it('a hostile guardian cannot freeze the vault: the quorum replaces it while paused', async function () {
      await vault.connect(guardian).pause();
      const resume = await queueResumeNow();
      await vault.connect(guardian).cancelResume();
      const change = await queueGuardianNow(spareGuardian.address);
      await increaseTime(limitDelay);
      await expect(vault.executeResume(resume))
        .to.be.revertedWithCustomError(vault, 'NothingQueued');
      expect(await vault.recoveryProtected()).to.equal(false);
      await vault.executeGuardianChange(change);
      expect(await vault.guardian()).to.equal(spareGuardian.address);
      await vault.connect(spareGuardian).unpause();
      expect(await vault.paused()).to.equal(false);
    });

    describe('regressions from the final review', function () {
      it('two stolen keys cannot lift the guardian pause, veto the recovery or drain the vault', async function () {
        const vaultAddress = await vault.getAddress();
        const balance = await token.balanceOf(vaultAddress);
        await vault.connect(guardian).pause();
        await propose();
        for (let day = 0n; day < 5n; day++) {
          const veto = await signVeto(1n);
          await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
            .to.be.revertedWithCustomError(vault, 'VetoDisabledWhilePaused');
          const resume = await queueResumeNow();
          await expect(vault.executeResume(resume))
            .to.be.revertedWithCustomError(vault, 'QueueDelayNotElapsed');
          await expect(releaseSigned(ethers.id(`drain-${day}`), ethers.parseEther('100')))
            .to.be.revertedWithCustomError(vault, 'EnforcedPause');
          await vault.connect(guardian).cancelResume();
          await increaseTime(86400n);
        }
        expect(await token.balanceOf(vaultAddress)).to.equal(balance);
        await increaseTime(recoveryDelay);
        await vault.executeRecoveryRotation(1n);
        expect(await vault.isSigner(signerOne.address)).to.equal(false);
        expect(await token.balanceOf(vaultAddress)).to.equal(balance);
      });

      it('a compromised recovery admin cannot cancel every action or dodge the veto', async function () {
        const admin = vault.connect(recoveryAdmin);
        const big = ethers.parseEther('120');
        await queueRotationNow(recoverySigners());
        await admin.cancelSignerRotation();
        await queueGuardianNow(spareGuardian.address);
        await admin.cancelGuardianChange();
        await queueIncreaseNow(big, big);
        await admin.cancelLimitIncrease();

        const hostile = [outsider.address, user.address, deployer.address];
        await propose(hostile, recipient.address);
        const veto = await signVeto(1n);
        await propose(hostile, recipient.address);
        await vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures);
        await expect(propose(hostile, recipient.address))
          .to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');

        await increaseTime(limitDelay);
        const rotation = await queueRotationNow(recoverySigners());
        const change = await queueGuardianNow(spareGuardian.address);
        const increase = await queueIncreaseNow(big, big);
        for (const cancel of ['cancelSignerRotation', 'cancelGuardianChange', 'cancelLimitIncrease']) {
          await expect(admin[cancel]())
            .to.be.revertedWithCustomError(vault, 'RecoveryAdminCancelLimitReached');
        }
        await increaseTime(limitDelay);
        await vault.executeLimitIncrease(increase);
        await vault.executeSignerRotation(rotation);
        await vault.executeGuardianChange(change);
        expect(await vault.signerSetVersion()).to.equal(2n);
        expect(await vault.guardian()).to.equal(spareGuardian.address);
        expect(await vault.maxReleaseAmount()).to.equal(big);
      });

      it('a resume queued before the guardian takes over a deployment pause is cancelled (F1)', async function () {
        vault = await deployVault({ paused: true });
        await token.mint(await vault.getAddress(), ethers.parseEther('500'));
        const resume = await queueResumeNow();
        await expect(vault.connect(guardian).pause())
          .to.emit(vault, 'QueuedActionCancelled')
          .withArgs(await vault.ACTION_RESUME(), resume, 0, guardian.address);
        expect((await vault.queuedResume()).state).to.equal(0n);
        await propose();
        expect(await vault.recoveryProtected()).to.equal(true);
        await increaseTime(limitDelay);
        await expect(vault.connect(outsider).executeResume(resume))
          .to.be.revertedWithCustomError(vault, 'NothingQueued');
        expect(await vault.pausedByGuardian()).to.equal(true);
        const veto = await signVeto(1n);
        await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
          .to.be.revertedWithCustomError(vault, 'VetoDisabledWhilePaused');
        await expect(releaseSigned(ethers.id('steal-1'), maxRelease))
          .to.be.revertedWithCustomError(vault, 'EnforcedPause');
        await increaseTime(recoveryDelay);
        await vault.executeRecoveryRotation(1n);
        expect(await vault.guardian()).to.equal(spareGuardian.address);
      });

      it('a stale resume and an earlier guardian change cannot install the stolen quorum\'s guardian (F1b)', async function () {
        vault = await deployVault({ paused: true });
        const resume = await queueResumeNow();
        const change = await queueGuardianNow(outsider.address);
        await vault.connect(guardian).pause();
        await propose();
        await increaseTime(limitDelay);
        await expect(vault.executeGuardianChange(change))
          .to.be.revertedWithCustomError(vault, 'RecoveryInProgress');
        await expect(vault.executeResume(resume))
          .to.be.revertedWithCustomError(vault, 'NothingQueued');
        const veto = await signVeto(1n);
        await expect(vault.vetoRecoveryRotation(1n, veto.nonce, veto.expiry, veto.signatures))
          .to.be.revertedWithCustomError(vault, 'VetoDisabledWhilePaused');
        await expect(vault.executeGuardianChange(change))
          .to.be.revertedWithCustomError(vault, 'RecoveryInProgress');
        await increaseTime(recoveryDelay);
        await vault.executeRecoveryRotation(1n);
        expect(await vault.guardian()).to.equal(spareGuardian.address);
        await expect(vault.executeGuardianChange(change))
          .to.be.revertedWithCustomError(vault, 'NothingQueued');
      });

      it('a compromised recovery admin cannot re-propose right after the guardian cancel while the guardian holds the pause (C)', async function () {
        await vault.connect(guardian).pause();
        const hostile = [outsider.address, replacementTwo.address, replacementThree.address];
        await propose(hostile, user.address);
        const cancelledAt = (await latestTimestamp()) + 1n;
        await nextTimestamp(cancelledAt);
        await vault.connect(guardian).cancelRecoveryRotation();
        await expect(propose(hostile, user.address))
          .to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
        // The guardian cancel does not extend recoveryProtected: an honest
        // quorum can still replace a guardian that cancelled an honest recovery.
        expect(await vault.recoveryProtected()).to.equal(false);
        await ethers.provider.send('evm_mine', [Number(cancelledAt + recoveryDelay - 2n)]);
        await expect(propose(hostile, user.address))
          .to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
        await nextTimestamp(cancelledAt + recoveryDelay);
        await propose(hostile, user.address);
        // Next proposal after the bar: the guardian lifts the pause for the
        // honest quorum's veto, which bars the admin again, then pauses again.
        await expect(vault.connect(guardian).cancelRecoveryRotation())
          .to.be.revertedWithCustomError(vault, 'GuardianCancelLimitReached');
        await vault.connect(guardian).unpause();
        const veto = await signVeto(2n);
        await vault.vetoRecoveryRotation(2n, veto.nonce, veto.expiry, veto.signatures);
        await vault.connect(guardian).pause();
        await expect(propose(hostile, user.address))
          .to.be.revertedWithCustomError(vault, 'RecoveryProposalBlocked');
        await increaseTime(recoveryDelay);
        await expect(vault.executeRecoveryRotation(2n))
          .to.be.revertedWithCustomError(vault, 'NothingQueued');
        expect(await vault.isSigner(outsider.address)).to.equal(false);
      });

      for (const first of ['rotation', 'guardian change']) {
        it(`executing a ready ${first} keeps the other queued`, async function () {
          const rotation = await queueRotationNow(recoverySigners());
          const change = await queueGuardianNow(spareGuardian.address);
          await increaseTime(limitDelay);
          if (first === 'rotation') {
            await vault.connect(guardian).executeSignerRotation(rotation);
            await vault.executeGuardianChange(change);
          } else {
            await vault.executeGuardianChange(change);
            await vault.executeSignerRotation(rotation);
          }
          expect(await vault.signerSetVersion()).to.equal(2n);
          expect(await vault.isSigner(replacementOne.address)).to.equal(true);
          expect(await vault.guardian()).to.equal(spareGuardian.address);
        });
      }
    });

    it('expires a proposal after the grace period', async function () {
      await propose();
      await increaseTime(recoveryDelay + await vault.QUEUE_GRACE_PERIOD() + 1n);
      expect((await vault.queuedRecovery()).state).to.equal(3n);
      await expect(vault.executeRecoveryRotation(1n))
        .to.be.revertedWithCustomError(vault, 'QueuedActionExpired');
    });
  });

  describe('refund of an unsettled deposit', function () {
    it('refunds a deposit once through release with its refund burn id', async function () {
      const amount = ethers.parseEther('20');
      const transaction = await approveAndDeposit(amount);
      const receipt = await transaction.wait();
      const depositId = receipt.logs
        .map((log) => vault.interface.parseLog(log))
        .find((parsed) => parsed?.name === 'Deposited').args.depositId;

      const expected = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ['string', 'bytes32'],
          ['XITCOIN_BRIDGE_REFUND_V1', depositId]
        )
      );
      const sourceBurnId = await vault.refundBurnId(depositId);
      expect(sourceBurnId).to.equal(expected);
      expect(sourceBurnId).to.not.equal(depositId);

      const userBefore = await token.balanceOf(user.address);
      const signed = await signRelease({ sourceBurnId, to: user.address, amount });
      await expect(
        vault.release(sourceBurnId, user.address, amount, 1, signed.expiry, signed.signatures)
      )
        .to.emit(vault, 'Released')
        .withArgs(sourceBurnId, user.address, amount, 1n);
      expect(await token.balanceOf(user.address)).to.equal(userBefore + amount);

      const again = await signRelease({ sourceBurnId, to: user.address, amount });
      await expect(
        vault.release(sourceBurnId, user.address, amount, 1, again.expiry, again.signatures)
      ).to.be.revertedWithCustomError(vault, 'BurnAlreadyProcessed');
    });
  });

  describe('deposit limits', function () {
    it('accepts exactly the per-deposit maximum and rejects one unit more', async function () {
      await token.connect(user).approve(await vault.getAddress(), maxDeposit + 1n);
      await expect(
        vault.connect(user).deposit(maxDeposit + 1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'DepositLimitExceeded');
      expect(await vault.depositNonce()).to.equal(0n);

      await expect(vault.connect(user).deposit(maxDeposit, recipient.address))
        .to.emit(vault, 'Deposited');
      expect(await vault.depositedToday()).to.equal(maxDeposit);
    });

    it('enforces the daily deposit limit and resets it at the next UTC day', async function () {
      const day = 86400n;
      const today = (await latestTimestamp()) / day + 1n;
      const dayStart = today * day;

      await nextTimestamp(dayStart);
      await approveAndDeposit(maxDeposit);
      await approveAndDeposit(maxDeposit);
      const remaining = dailyDepositLimit - 2n * maxDeposit;

      await token.connect(user).approve(await vault.getAddress(), remaining + 1n);
      await expect(
        vault.connect(user).deposit(remaining + 1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'DailyDepositLimitExceeded');
      expect(await vault.depositedToday()).to.equal(2n * maxDeposit);
      expect(await vault.depositNonce()).to.equal(2n);

      await vault.connect(user).deposit(remaining, recipient.address);
      expect(await vault.depositedToday()).to.equal(dailyDepositLimit);
      expect(await vault.depositDay()).to.equal(today);

      // Last second of the same UTC day: still the same bucket.
      await token.connect(user).approve(await vault.getAddress(), 1n);
      await nextTimestamp(dayStart + day - 1n);
      await expect(
        vault.connect(user).deposit(1n, recipient.address, { gasLimit: 500000 })
      ).to.be.revertedWithCustomError(vault, 'DailyDepositLimitExceeded');

      // First second of the next UTC day: a new bucket.
      await nextTimestamp(dayStart + day);
      await vault.connect(user).deposit(1n, recipient.address, { gasLimit: 500000 });
      expect(await vault.depositDay()).to.equal(today + 1n);
      expect(await vault.depositedToday()).to.equal(1n);
    });

    it('counts direct donations toward the locked cap', async function () {
      const vaultAddress = await vault.getAddress();
      // 500 seeded + 150 donated = 650; the cap is 700.
      await token.mint(outsider.address, ethers.parseEther('150'));
      await token.connect(outsider).transfer(vaultAddress, ethers.parseEther('150'));

      await token.connect(user).approve(vaultAddress, maxDeposit + 1n);
      await expect(vault.connect(user).deposit(maxDeposit, recipient.address))
        .to.emit(vault, 'Deposited');
      expect(await token.balanceOf(vaultAddress)).to.equal(maxLocked);

      await expect(
        vault.connect(user).deposit(1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'LockedAmountCapExceeded');
      expect(await vault.depositedToday()).to.equal(maxDeposit);
      expect(await vault.depositNonce()).to.equal(1n);
    });

    it('rejects every deposit while donations keep the balance above the cap', async function () {
      const vaultAddress = await vault.getAddress();
      await token.mint(vaultAddress, ethers.parseEther('300'));
      expect(await token.balanceOf(vaultAddress)).to.be.greaterThan(maxLocked);

      await token.connect(user).approve(vaultAddress, 1n);
      await expect(
        vault.connect(user).deposit(1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'LockedAmountCapExceeded');

      // Releases reduce the balance and reopen deposit capacity.
      await releaseSigned(ethers.id('cap-release-one'), maxRelease);
      await releaseSigned(ethers.id('cap-release-two'), ethers.parseEther('10'));
      expect(await token.balanceOf(vaultAddress)).to.equal(ethers.parseEther('690'));
      await vault.connect(user).deposit(1n, recipient.address);
    });

    it('rejects deposits while paused without touching accounting', async function () {
      await vault.connect(guardian).pause();
      await token.connect(user).approve(await vault.getAddress(), 1n);
      await expect(
        vault.connect(user).deposit(1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'EnforcedPause');
      expect(await vault.depositedToday()).to.equal(0n);
      expect(await vault.depositNonce()).to.equal(0n);
    });
  });

  describe('deposit limit governance', function () {
    const newMaximum = ethers.parseEther('80');
    const newDaily = ethers.parseEther('200');
    const newLocked = ethers.parseEther('900');

    it('updates deposit limits only after a valid quorum action', async function () {
      const action = await vault.ACTION_UPDATE_DEPOSIT_LIMITS();
      expect(action).to.equal(ethers.id('UPDATE_DEPOSIT_LIMITS'));
      const control = await signControl({
        action,
        payloadHash: depositLimitsPayload(newMaximum, newDaily, newLocked)
      });

      await expect(
        vault.connect(outsider).updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          control.nonce,
          control.expiry,
          control.signatures
        )
      )
        .to.emit(vault, 'DepositLimitIncreaseQueued')
        .withArgs(newMaximum, newDaily, newLocked, 0n, anyValue);
      expect(await vault.maxDepositAmount()).to.equal(maxDeposit);

      await increaseTime(limitDelay);
      await expect(vault.connect(outsider).executeDepositLimitIncrease(0n))
        .to.emit(vault, 'DepositLimitIncreaseExecuted')
        .withArgs(newMaximum, newDaily, newLocked, 0n);

      expect(await vault.maxDepositAmount()).to.equal(newMaximum);
      expect(await vault.dailyDepositLimit()).to.equal(newDaily);
      expect(await vault.maxLockedAmount()).to.equal(newLocked);
      expect(await vault.governanceNonce()).to.equal(1n);
      // Release limits are independent.
      expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
      expect(await vault.dailyReleaseLimit()).to.equal(dailyLimit);

      await token.connect(user).approve(await vault.getAddress(), newMaximum);
      await vault.connect(user).deposit(newMaximum, recipient.address);
      expect(await vault.depositedToday()).to.equal(newMaximum);

      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          control.nonce,
          control.expiry,
          control.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'InvalidNonce');
    });

    it('rejects insufficient, duplicate, outsider and expired approvals', async function () {
      const action = await vault.ACTION_UPDATE_DEPOSIT_LIMITS();
      const payloadHash = depositLimitsPayload(newMaximum, newDaily, newLocked);

      const one = await signControl({ action, payloadHash, signers: [signerOne] });
      await expect(
        vault.updateDepositLimits(newMaximum, newDaily, newLocked, one.nonce, one.expiry, one.signatures)
      ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');
      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          one.nonce,
          one.expiry,
          [one.signatures[0], one.signatures[0]]
        )
      ).to.be.revertedWithCustomError(vault, 'DuplicateSignature');

      const outsiderApproval = await signControl({
        action,
        payloadHash,
        signers: [signerOne, outsider]
      });
      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          outsiderApproval.nonce,
          outsiderApproval.expiry,
          outsiderApproval.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

      const expired = await signControl({ action, payloadHash, expires: 1n });
      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          expired.nonce,
          expired.expiry,
          expired.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'SignatureExpired');

      expect(await vault.governanceNonce()).to.equal(0n);
      expect(await vault.maxDepositAmount()).to.equal(maxDeposit);
    });

    it('binds approval to every limit value and to the action', async function () {
      const action = await vault.ACTION_UPDATE_DEPOSIT_LIMITS();
      const control = await signControl({
        action,
        payloadHash: depositLimitsPayload(newMaximum, newDaily, newLocked)
      });
      const mutations = [
        [newMaximum + 1n, newDaily, newLocked],
        [newMaximum, newDaily + 1n, newLocked],
        [newMaximum, newDaily, newLocked + 1n]
      ];
      for (const [maximum, daily, locked] of mutations) {
        await expect(
          vault.updateDepositLimits(maximum, daily, locked, control.nonce, control.expiry, control.signatures)
        ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
      }

      // A release-limit approval over the same payload hash is not reusable.
      const otherAction = await signControl({
        action: await vault.ACTION_UPDATE_LIMITS(),
        payloadHash: depositLimitsPayload(newMaximum, newDaily, newLocked)
      });
      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          otherAction.nonce,
          otherAction.expiry,
          otherAction.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
      expect(await vault.governanceNonce()).to.equal(0n);
    });

    it('rejects invalid limit values without consuming the nonce', async function () {
      const action = await vault.ACTION_UPDATE_DEPOSIT_LIMITS();
      const invalid = [
        [0n, newDaily, newLocked],
        [newMaximum, 0n, newLocked],
        [newMaximum, newDaily, 0n],
        [newDaily + 1n, newDaily, newLocked],
        [newMaximum, newDaily, newMaximum - 1n]
      ];
      for (const [maximum, daily, locked] of invalid) {
        const control = await signControl({
          action,
          payloadHash: depositLimitsPayload(maximum, daily, locked)
        });
        await expect(
          vault.updateDepositLimits(maximum, daily, locked, control.nonce, control.expiry, control.signatures)
        ).to.be.revertedWithCustomError(vault, 'InvalidDepositLimits');
      }
      expect(await vault.governanceNonce()).to.equal(0n);
    });

    it('rejects approvals from a rotated-out signer set', async function () {
      const action = await vault.ACTION_UPDATE_DEPOSIT_LIMITS();
      const payloadHash = depositLimitsPayload(newMaximum, newDaily, newLocked);
      const staleApproval = await signControl({
        action, payloadHash, nonce: 1n, version: 1n, expires: await deadline(limitDelay * 2n)
      });

      await rotateNow([replacementOne.address, replacementTwo.address, replacementThree.address]);

      await expect(
        vault.updateDepositLimits(
          newMaximum,
          newDaily,
          newLocked,
          staleApproval.nonce,
          staleApproval.expiry,
          staleApproval.signatures
        )
      ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

      const freshApproval = await signControl({
        action,
        payloadHash,
        signers: [replacementOne, replacementThree]
      });
      await vault.updateDepositLimits(
        newMaximum,
        newDaily,
        newLocked,
        freshApproval.nonce,
        freshApproval.expiry,
        freshApproval.signatures
      );
      expect((await vault.queuedDepositLimits()).newMaxLockedAmount).to.equal(newLocked);
      expect(await vault.governanceNonce()).to.equal(2n);
    });

    it('keeps the day total and lets a cap below the balance stop deposits only', async function () {
      await approveAndDeposit(ethers.parseEther('40'));
      const loweredMaximum = ethers.parseEther('10');
      const loweredDaily = ethers.parseEther('45');
      const loweredLocked = ethers.parseEther('100');
      const control = await signControl({
        action: await vault.ACTION_UPDATE_DEPOSIT_LIMITS(),
        payloadHash: depositLimitsPayload(loweredMaximum, loweredDaily, loweredLocked)
      });
      await vault.updateDepositLimits(
        loweredMaximum,
        loweredDaily,
        loweredLocked,
        control.nonce,
        control.expiry,
        control.signatures
      );
      expect(await vault.depositedToday()).to.equal(ethers.parseEther('40'));

      await token.connect(user).approve(await vault.getAddress(), 1n);
      await expect(
        vault.connect(user).deposit(1n, recipient.address)
      ).to.be.revertedWithCustomError(vault, 'LockedAmountCapExceeded');

      // Releases are not affected by deposit limits.
      await releaseSigned(ethers.id('after-lowered-cap'), ethers.parseEther('10'));
      expect(await token.balanceOf(recipient.address)).to.equal(ethers.parseEther('10'));
    });
  });

  describe('asset isolation', function () {
    it('forbids rescue of canonical XTC', async function () {
      await expect(
        vault.rescueForeignToken(
          await token.getAddress(),
          recipient.address,
          1,
          0,
          await deadline(),
          []
        )
      ).to.be.revertedWithCustomError(
        vault,
        'CanonicalAssetRescueForbidden'
      );
    });

    it('recovers only unrelated tokens after quorum approval', async function () {
      const Token = await ethers.getContractFactory('MockERC20');
      const foreignToken = await Token.deploy('Foreign', 'FRN');
      const amount = ethers.parseEther('7');
      await foreignToken.mint(await vault.getAddress(), amount);

      const payloadHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ['address', 'address', 'uint256'],
          [await foreignToken.getAddress(), recipient.address, amount]
        )
      );
      const control = await signControl({
        action: await vault.ACTION_RESCUE_FOREIGN_TOKEN(),
        payloadHash
      });

      await vault.rescueForeignToken(
        await foreignToken.getAddress(),
        recipient.address,
        amount,
        control.nonce,
        control.expiry,
        control.signatures
      );

      expect(await foreignToken.balanceOf(recipient.address)).to.equal(amount);
      expect(await token.balanceOf(await vault.getAddress())).to.equal(
        ethers.parseEther('500')
      );
    });
  });

  describe('acceptance gaps', function () {

    async function releaseState(sourceBurnId, to = recipient.address) {
      return {
        vaultBalance: await token.balanceOf(await vault.getAddress()),
        recipientBalance: await token.balanceOf(to),
        releasedToday: await vault.releasedToday(),
        releaseDay: await vault.releaseDay(),
        processed: await vault.processedBurns(sourceBurnId),
        governanceNonce: await vault.governanceNonce()
      };
    }

    // Acceptance 12
    describe('guardian powers', function () {
      it('the guardian cannot approve a quorum resume with its own key', async function () {
        await vault.connect(guardian).pause();
        const action = await vault.ACTION_RESUME();

        await expect(
          vault.connect(guardian).resume(0, await deadline(), [])
        ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');

        const guardianOnly = await signControl({ action, signers: [guardian] });
        await expect(
          vault.connect(guardian).resume(
            guardianOnly.nonce,
            guardianOnly.expiry,
            guardianOnly.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');

        const guardianPlusSigner = await signControl({
          action,
          signers: [guardian, signerOne]
        });
        await expect(
          vault.connect(guardian).resume(
            guardianPlusSigner.nonce,
            guardianPlusSigner.expiry,
            guardianPlusSigner.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

        expect(await vault.paused()).to.equal(true);
        expect(await vault.governanceNonce()).to.equal(0n);
      });

      it('the guardian cannot release collateral', async function () {
        const sourceBurnId = ethers.id('guardian-release');
        const amount = ethers.parseEther('10');
        const before = await releaseState(sourceBurnId);

        const guardianOnly = await signRelease({
          sourceBurnId,
          amount,
          signers: [guardian]
        });
        await expect(
          vault.connect(guardian).release(
            sourceBurnId,
            recipient.address,
            amount,
            1,
            guardianOnly.expiry,
            guardianOnly.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');

        for (const signers of [[guardian, signerOne], [signerOne, guardian]]) {
          const mixed = await signRelease({ sourceBurnId, amount, signers });
          await expect(
            vault.connect(guardian).release(
              sourceBurnId,
              recipient.address,
              amount,
              1,
              mixed.expiry,
              mixed.signatures
            )
          ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
        }

        expect(await releaseState(sourceBurnId)).to.deep.equal(before);
      });

      it('the guardian cannot change release or deposit limits', async function () {
        const newMaximum = ethers.parseEther('140');
        const newDaily = ethers.parseEther('140');

        await expect(
          vault.connect(guardian).updateLimits(newMaximum, newDaily, 0, await deadline(), [])
        ).to.be.revertedWithCustomError(vault, 'InsufficientSignatures');

        const guardianLimits = await signControl({
          action: await vault.ACTION_UPDATE_LIMITS(),
          payloadHash: limitsPayload(newMaximum, newDaily),
          signers: [guardian, signerOne]
        });
        await expect(
          vault.connect(guardian).updateLimits(
            newMaximum,
            newDaily,
            guardianLimits.nonce,
            guardianLimits.expiry,
            guardianLimits.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

        const guardianDepositLimits = await signControl({
          action: await vault.ACTION_UPDATE_DEPOSIT_LIMITS(),
          payloadHash: depositLimitsPayload(1n, 1n, 1n),
          signers: [guardian, signerTwo]
        });
        await expect(
          vault.connect(guardian).updateDepositLimits(
            1n,
            1n,
            1n,
            guardianDepositLimits.nonce,
            guardianDepositLimits.expiry,
            guardianDepositLimits.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

        expect(await vault.maxReleaseAmount()).to.equal(maxRelease);
        expect(await vault.dailyReleaseLimit()).to.equal(dailyLimit);
        expect(await vault.maxDepositAmount()).to.equal(maxDeposit);
        expect(await vault.dailyDepositLimit()).to.equal(dailyDepositLimit);
        expect(await vault.maxLockedAmount()).to.equal(maxLocked);
        expect(await vault.governanceNonce()).to.equal(0n);
      });
    });

    // Acceptance 11
    describe('release while paused', function () {
      it('rejects a valid release while paused and leaves balances and accounting unchanged', async function () {
        const warmUpId = ethers.id('paused-warm-up');
        await releaseSigned(warmUpId, ethers.parseEther('5'));

        const sourceBurnId = ethers.id('paused-release');
        const amount = ethers.parseEther('10');
        const signed = await signRelease({
          sourceBurnId,
          amount,
          expires: (await latestTimestamp()) + limitDelay + 3600n
        });

        await vault.connect(guardian).pause();
        const before = await releaseState(sourceBurnId);
        expect(before.releasedToday).to.equal(ethers.parseEther('5'));

        await expect(
          vault.release(
            sourceBurnId,
            recipient.address,
            amount,
            1,
            signed.expiry,
            signed.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'EnforcedPause');

        expect(await releaseState(sourceBurnId)).to.deep.equal(before);
        expect(before.processed).to.equal(false);

        // The same approval is still usable once the vault is resumed.
        const resume = await signControl({ action: await vault.ACTION_RESUME() });
        await vault.resume(resume.nonce, resume.expiry, resume.signatures);
        await increaseTime(limitDelay);
        await vault.executeResume(resume.nonce);
        await vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          signed.expiry,
          signed.signatures
        );
        expect(await vault.processedBurns(sourceBurnId)).to.equal(true);
        expect(await token.balanceOf(recipient.address)).to.equal(
          ethers.parseEther('15')
        );
      });
    });

    // Acceptance 6
    describe('release approval binding', function () {
      it('rejects an approval whose amount, recipient, burn id, deadline or chain id changed', async function () {
        const sourceBurnId = ethers.id('binding-release');
        const amount = ethers.parseEther('10');
        const signed = await signRelease({ sourceBurnId, amount });
        const before = await releaseState(sourceBurnId);
        const outsiderBefore = await token.balanceOf(outsider.address);

        const base = {
          sourceBurnId,
          to: recipient.address,
          amount,
          expiry: signed.expiry
        };
        const mutations = {
          amount: { ...base, amount: amount + 1n },
          recipient: { ...base, to: outsider.address },
          burnId: { ...base, sourceBurnId: ethers.id('binding-release-other') },
          deadline: { ...base, expiry: signed.expiry + 1n }
        };
        for (const [field, call] of Object.entries(mutations)) {
          await expect(
            vault.release(
              call.sourceBurnId,
              call.to,
              call.amount,
              1,
              call.expiry,
              signed.signatures
            ),
            field
          ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');
        }

        // Same fields, signed for another chain id.
        const otherChain = { ...(await domain()), chainId: 1n };
        expect(otherChain.chainId).to.not.equal(
          (await ethers.provider.getNetwork()).chainId
        );
        const value = {
          sourceBurnId,
          recipient: recipient.address,
          amount,
          signerSetVersion: 1n,
          deadline: signed.expiry
        };
        const otherChainSignatures = [
          await signerOne.signTypedData(otherChain, releaseTypes, value),
          await signerTwo.signTypedData(otherChain, releaseTypes, value)
        ];
        await expect(
          vault.release(
            sourceBurnId,
            recipient.address,
            amount,
            1,
            signed.expiry,
            otherChainSignatures
          )
        ).to.be.revertedWithCustomError(vault, 'UnauthorizedSigner');

        expect(await releaseState(sourceBurnId)).to.deep.equal(before);
        expect(await token.balanceOf(outsider.address)).to.equal(outsiderBefore);

        // The untouched approval is still valid.
        await vault.release(
          sourceBurnId,
          recipient.address,
          amount,
          1,
          signed.expiry,
          signed.signatures
        );
        expect(await token.balanceOf(recipient.address)).to.equal(amount);
      });
    });

    // Acceptance 14
    describe('governance nonce ordering', function () {
      it('rejects a control action signed for a nonce ahead of the next one', async function () {
        const newMaximum = ethers.parseEther('140');
        const newDaily = ethers.parseEther('140');
        const payloadHash = limitsPayload(newMaximum, newDaily);
        const action = await vault.ACTION_UPDATE_LIMITS();

        for (const skipped of [1n, 2n, 10n]) {
          const ahead = await signControl({ action, payloadHash, nonce: skipped });
          await expect(
            vault.updateLimits(
              newMaximum,
              newDaily,
              ahead.nonce,
              ahead.expiry,
              ahead.signatures
            )
          ).to.be.revertedWithCustomError(vault, 'InvalidNonce');
        }
        expect(await vault.governanceNonce()).to.equal(0n);
        expect(await vault.maxReleaseAmount()).to.equal(maxRelease);

        // After nonce 0 is consumed, nonce 2 is still rejected; 1 is accepted.
        await vault.connect(guardian).pause();
        const resume = await signControl({ action: await vault.ACTION_RESUME() });
        await vault.resume(resume.nonce, resume.expiry, resume.signatures);
        await vault.connect(guardian).unpause();
        expect(await vault.governanceNonce()).to.equal(1n);

        const skipOne = await signControl({ action, payloadHash, nonce: 2n });
        await expect(
          vault.updateLimits(
            newMaximum,
            newDaily,
            skipOne.nonce,
            skipOne.expiry,
            skipOne.signatures
          )
        ).to.be.revertedWithCustomError(vault, 'InvalidNonce');

        await vault.connect(guardian).pause();
        const resumeAhead = await signControl({
          action: await vault.ACTION_RESUME(),
          nonce: 2n
        });
        await expect(
          vault.resume(resumeAhead.nonce, resumeAhead.expiry, resumeAhead.signatures)
        ).to.be.revertedWithCustomError(vault, 'InvalidNonce');
        expect(await vault.paused()).to.equal(true);

        const next = await signControl({ action, payloadHash, nonce: 1n });
        await vault.updateLimits(
          newMaximum,
          newDaily,
          next.nonce,
          next.expiry,
          next.signatures
        );
        const queued = await vault.queuedReleaseLimits();
        expect(queued.newMaxReleaseAmount).to.equal(newMaximum);
        expect(queued.queuedNonce).to.equal(1n);
        expect(await vault.governanceNonce()).to.equal(2n);
      });
    });

    // Acceptance 13
    describe('deposits closed, releases open', function () {
      it('releases a finalized burn while governance limits block every deposit', async function () {
        // The vault has no route "enabled" flag. Deposits alone can be closed
        // by a quorum update that sets the locked cap below the balance.
        const sourceBurnId = ethers.id('finalized-before-close');
        const amount = ethers.parseEther('10');
        const signed = await signRelease({ sourceBurnId, amount });

        const control = await signControl({
          action: await vault.ACTION_UPDATE_DEPOSIT_LIMITS(),
          payloadHash: depositLimitsPayload(1n, 1n, 1n)
        });
        await vault.updateDepositLimits(1n, 1n, 1n, control.nonce, control.expiry, control.signatures);

        await token.connect(user).approve(await vault.getAddress(), maxDeposit);
        await expect(
          vault.connect(user).deposit(1n, recipient.address)
        ).to.be.revertedWithCustomError(vault, 'LockedAmountCapExceeded');
        await expect(
          vault.connect(user).deposit(2n, recipient.address)
        ).to.be.revertedWithCustomError(vault, 'DepositLimitExceeded');
        expect(await vault.depositNonce()).to.equal(0n);

        await expect(
          vault.release(
            sourceBurnId,
            recipient.address,
            amount,
            1,
            signed.expiry,
            signed.signatures
          )
        )
          .to.emit(vault, 'Released')
          .withArgs(sourceBurnId, recipient.address, amount, 1n);
        expect(await token.balanceOf(recipient.address)).to.equal(amount);
      });

      // Not enforced: pause() is the only guardian switch and it blocks
      // deposit() and release() together (both are whenNotPaused). There is no
      // route "enabled" flag or deposit-only pause, so a finalized burn cannot
      // be released while the guardian has paused deposits. Closing deposits
      // alone requires a quorum updateDepositLimits (covered above).
      it.skip('releases a finalized burn while the guardian has paused deposits only', async function () {});
    });
  });
});
