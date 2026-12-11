import { expect } from 'chai';
import { network } from 'hardhat';

import {
  TESTNET_ROUTE_ID,
  validateCronosTestnetPlan
} from '../scripts/lib/cronos-testnet-plan.js';

const { ethers } = await network.create();

describe('Cronos testnet deployment controls', function () {
  function input(overrides = {}) {
    return {
      chainId: 338,
      signers: [
        '0x1111111111111111111111111111111111111111',
        '0x2222222222222222222222222222222222222222',
        '0x3333333333333333333333333333333333333333'
      ],
      guardian: '0x4444444444444444444444444444444444444444',
      tokenRecipient: '0x5555555555555555555555555555555555555555',
      tokenSupply: '1000000',
      maxReleaseAmount: '100',
      dailyReleaseLimit: '500',
      maxDepositAmount: '100',
      dailyDepositLimit: '500',
      maxLockedAmount: '10000',
      limitIncreaseDelay: '3600',
      recoveryAdmin: '0x6666666666666666666666666666666666666666',
      recoveryDelay: '86400',
      ...overrides
    };
  }

  it('accepts only the isolated Cronos testnet plan', function () {
    const plan = validateCronosTestnetPlan(input());
    expect(plan.chainId).to.equal(338n);
    expect(plan.routeId).to.equal(TESTNET_ROUTE_ID);
    expect(plan.tokenSupply).to.equal(ethers.parseEther('1000000'));
    expect(plan.maxDepositAmount).to.equal(ethers.parseEther('100'));
    expect(plan.dailyDepositLimit).to.equal(ethers.parseEther('500'));
    expect(plan.maxLockedAmount).to.equal(ethers.parseEther('10000'));
    expect(plan.limitIncreaseDelay).to.equal(3600n);
    expect(plan.recoveryDelay).to.equal(86400n);
  });

  it('requires a separate recovery admin and a recovery delay at least as long', function () {
    expect(() => validateCronosTestnetPlan(input({ recoveryAdmin: undefined })))
      .to.throw('recovery admin must be a valid EVM address');
    expect(() => validateCronosTestnetPlan(input({
      recoveryAdmin: '0x2222222222222222222222222222222222222222'
    }))).to.throw('recovery admin must be separate');
    expect(() => validateCronosTestnetPlan(input({
      recoveryAdmin: '0x4444444444444444444444444444444444444444'
    }))).to.throw('recovery admin must be separate from the guardian');
    expect(validateCronosTestnetPlan(input()).recoveryAdminDelay).to.equal(0n);
    expect(() => validateCronosTestnetPlan(input({ recoveryAdminDelay: '3600' })))
      .to.throw('recovery admin delay must be shorter than the limit increase delay');
    expect(() => validateCronosTestnetPlan(input({ recoveryAdminDelay: '-1' })))
      .to.throw('whole number of seconds');
    expect(validateCronosTestnetPlan(input({ recoveryAdminDelay: '3599' })).recoveryAdminDelay)
      .to.equal(3599n);
    expect(() => validateCronosTestnetPlan(input({ recoveryDelay: '3599' })))
      .to.throw('must not be shorter');
  });

  it('requires a positive delay of at most 365 days', function () {
    for (const value of [undefined, '0', '-1', '1.5']) {
      expect(() => validateCronosTestnetPlan(input({ limitIncreaseDelay: value })))
        .to.throw('limit increase delay must be a positive whole number');
    }
    expect(() => validateCronosTestnetPlan(input({ limitIncreaseDelay: '31536001' })))
      .to.throw('must not exceed 365 days');
  });

  it('rejects Cronos mainnet and noncanonical networks', function () {
    expect(() => validateCronosTestnetPlan(input({ chainId: 25 })))
      .to.throw('must be 338');
    expect(() => validateCronosTestnetPlan(input({ chainId: 101089 })))
      .to.throw('must be 338');
  });

  it('rejects shared authority, invalid recipients and unsafe limits', function () {
    expect(() => validateCronosTestnetPlan(input({
      guardian: '0x1111111111111111111111111111111111111111'
    }))).to.throw('separate');
    expect(() => validateCronosTestnetPlan(input({
      tokenRecipient: ethers.ZeroAddress
    }))).to.throw('zero or dead');
    expect(() => validateCronosTestnetPlan(input({
      maxReleaseAmount: '501'
    }))).to.throw('must not exceed');
  });

  it('rejects missing, zero and inconsistent deposit limits', function () {
    expect(() => validateCronosTestnetPlan(input({ maxDepositAmount: undefined })))
      .to.throw('maximum deposit amount');
    expect(() => validateCronosTestnetPlan(input({ dailyDepositLimit: '0' })))
      .to.throw('daily deposit limit must be greater than zero');
    expect(() => validateCronosTestnetPlan(input({ maxLockedAmount: '0' })))
      .to.throw('maximum locked amount must be greater than zero');
    expect(() => validateCronosTestnetPlan(input({ maxDepositAmount: '501' })))
      .to.throw('must not exceed the daily deposit limit');
    expect(() => validateCronosTestnetPlan(input({
      maxDepositAmount: '100',
      maxLockedAmount: '99'
    }))).to.throw('must not exceed the maximum locked amount');
    expect(() => validateCronosTestnetPlan(input({
      maxDepositAmount: '101',
      dailyDepositLimit: '500',
      maxReleaseAmount: '100'
    }))).to.throw('must not exceed the maximum release amount');
  });

  it('deploys a fixed-supply tXTC asset and compatible vault locally', async function () {
    const [recipient, signerOne, signerTwo, signerThree, guardian] =
      await ethers.getSigners();
    const Token = await ethers.getContractFactory('XitcoinTestnetToken');
    const token = await Token.deploy(recipient.address, ethers.parseEther('1000'));
    const Vault = await ethers.getContractFactory('CronosBridgeVault');
    const vault = await Vault.deploy(
      await token.getAddress(),
      TESTNET_ROUTE_ID,
      [signerOne.address, signerTwo.address, signerThree.address],
      guardian.address,
      ethers.parseEther('10'),
      ethers.parseEther('50'),
      ethers.parseEther('10'),
      ethers.parseEther('50'),
      ethers.parseEther('500'),
      true,
      [3600n, '0x6666666666666666666666666666666666666666', 2592000n]
    );
    expect(await token.symbol()).to.equal('tXTC');
    expect(await token.totalSupply()).to.equal(ethers.parseEther('1000'));
    expect(await vault.asset()).to.equal(await token.getAddress());
    expect(await vault.routeId()).to.equal(TESTNET_ROUTE_ID);
    expect(await vault.paused()).to.equal(true);
    expect(await vault.maxDepositAmount()).to.equal(ethers.parseEther('10'));
    expect(await vault.dailyDepositLimit()).to.equal(ethers.parseEther('50'));
    expect(await vault.maxLockedAmount()).to.equal(ethers.parseEther('500'));
  });
});
