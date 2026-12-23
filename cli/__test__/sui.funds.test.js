/**
 * @jest-environment node
 *
 * Offline tests for address-balance (SIP-58) funding in the Sui CLI.
 * Nothing here touches the network.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'

import {
  verifyTokenTransfer as rawVerifyTokenTransfer,
  checkNodeDecimals,
  KNOWN_TOKEN_DECIMALS,
  toBaseUnits,
  sanitize,
  handleException,
  planTokenFunding,
  buildTokenTransfer,
  planSuiFunding,
  maxSuiAmount,
  buildSuiTransfer,
  verifySuiTransfer as rawVerifySuiTransfer,
  verifyGasCoinTransfer as rawVerifyGasCoinTransfer,
  SUI_CHAIN_IDS,
  readMaxGasPrice,
  MAX_SUI_GAS_PRICE,
  selectCoins,
  withGasHint,
  parseGasBudget,
  normalizeFunds,
  loadSdk,
  transfer,
  ftTransfer,
} from '../sui'
import { isMaxAmount, MAX_ONLY_SUI } from '../utils'
import { validate, prompt as cliPrompt } from '../index'

// The verify functions are called directly with testnet data below;
// transfer() / ftTransfer() pass the network themselves.
const onTestnet = fn => (data, opts) => fn(data, { network: 'testnet', ...opts })
const verifySuiTransfer = onTestnet(rawVerifySuiTransfer)
const verifyTokenTransfer = onTestnet(rawVerifyTokenTransfer)
const verifyGasCoinTransfer = onTestnet(rawVerifyGasCoinTransfer)

const RECEIVER =
  '0x7921a7993ed2b9ed37359cb11e74af7e9422ffb2b2b580dc07e840c5578f3924'
const TOKEN = '0x2::sui::SUI'
const USDT =
  '0xaeb43b38a849ca57db490eea40d0d62ec76e57e9d0abbef83a688a257048969d::usdt::USDT'

const USDT_NORM = `0x${USDT.slice(2).split('::')[0].padStart(64, '0')}::usdt::USDT`
const USDT_COIN = `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<${USDT_NORM}>`
const SUI_COIN = '0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI>'
const USDC_COIN = '0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC>'
// `type` is what listCoins reports; the token tests ignore it.
const tcoin = (n, balance) => coin(n, balance, USDT_COIN)
const coin = (n, balance, type = SUI_COIN) => ({
  objectId: `0x${String(n).padStart(64, '0')}`,
  version: String(100 + n),
  digest: '11111111111111111111111111111111',
  balance: String(balance),
  type,
})

describe('toBaseUnits', () => {
  test('converts decimal amounts exactly', () => {
    expect(toBaseUnits('1.5', 9)).toBe(1500000000n)
    expect(toBaseUnits('0.000001', 6)).toBe(1n)
  })
  test('keeps precision above 2^53', () => {
    expect(toBaseUnits('18446744073.709551615', 9)).toBe(18446744073709551615n)
  })
  test('rejects zero, negative and non numeric values', () => {
    expect(() => toBaseUnits('0', 9)).toThrow('Invalid amount')
    expect(() => toBaseUnits('-1', 9)).toThrow('Invalid amount')
    expect(() => toBaseUnits('abc', 9)).toThrow('Invalid amount')
  })
  test('rejects amounts that would be rounded', () => {
    expect(() => toBaseUnits('0.0000000001', 9)).toThrow('decimal places')
  })
})

describe('selectCoins', () => {
  const coins = [coin(1, 50), coin(2, 30), coin(3, 20)]
  test('takes the fewest coins, largest first', () => {
    expect(selectCoins(coins, 40n).map(c => c.balance)).toEqual(['50'])
    expect(selectCoins(coins, 60n).map(c => c.balance)).toEqual(['50', '30'])
    expect(selectCoins(coins, 100n)).toHaveLength(3)
  })
  test('counts what is already covered', () => {
    expect(selectCoins(coins, 60n, 20n).map(c => c.balance)).toEqual(['50'])
  })
  test('throws when the coins are not enough', () => {
    expect(() => selectCoins(coins, 101n)).toThrow('Insufficient balance')
  })
})

describe('planTokenFunding', () => {
  const coins = [coin(1, 50), coin(2, 30)]
  test('T3: empty address balance keeps the Coin-only behavior', () => {
    const plan = planTokenFunding({ amount: 60n, addressBalance: 0n, coins })
    expect(plan.kind).toBe('T3')
    expect(plan.withdraw).toBe(0n)
    expect(plan.coins).toHaveLength(2)
  })
  test('T1: address balance alone covers the amount, no Coin used', () => {
    const plan = planTokenFunding({ amount: 70n, addressBalance: 70n, coins })
    expect(plan).toEqual({ kind: 'T1', withdraw: 70n, coins: [], remainder: 0n })
  })
  test('T2: redeem the whole address balance, top up with Coin', () => {
    const plan = planTokenFunding({ amount: 100n, addressBalance: 40n, coins })
    expect(plan.kind).toBe('T2')
    expect(plan.withdraw).toBe(40n)
    expect(plan.coins).toHaveLength(2)
  })
  test('T2 uses only as many Coins as needed', () => {
    const plan = planTokenFunding({ amount: 80n, addressBalance: 40n, coins })
    expect(plan.coins.map(c => c.balance)).toEqual(['50'])
  })
  test('T2 fails when address balance and Coins together are short', () => {
    expect(() =>
      planTokenFunding({ amount: 200n, addressBalance: 40n, coins })
    ).toThrow('Insufficient balance')
  })
  test('remainder is exactly what is left after the split', () => {
    expect(
      planTokenFunding({ amount: 60n, addressBalance: 0n, coins }).remainder
    ).toBe(20n) // 50 + 30 - 60
    expect(
      planTokenFunding({ amount: 80n, addressBalance: 0n, coins }).remainder
    ).toBe(0n)
    expect(
      planTokenFunding({ amount: 90n, addressBalance: 10n, coins }).remainder
    ).toBe(0n) // 10 + 50 + 30 - 90
  })
  test('amount = address balance + 1 needs a Coin (T2, not T1)', () => {
    const plan = planTokenFunding({ amount: 41n, addressBalance: 40n, coins })
    expect(plan.kind).toBe('T2')
    expect(plan.coins).toHaveLength(1)
    expect(plan.remainder).toBe(49n)
  })
  test('works with values above 2^53', () => {
    const big = 18446744073709551000n
    const plan = planTokenFunding({
      amount: big,
      addressBalance: big,
      coins: [],
    })
    expect(plan.kind).toBe('T1')
    expect(plan.withdraw).toBe(big)
  })
})

describe('buildTokenTransfer', () => {
  const build = async (args, coinType = USDT) => {
    const { Transaction } = await loadSdk()
    const tx = new Transaction()
    buildTokenTransfer(tx, { ...args, ftoken: coinType, receiver: RECEIVER })
    return tx.getData()
  }
  const kinds = data => data.commands.map(c => c.$kind)
  const withdrawals = data =>
    data.inputs.filter(i => i.$kind === 'FundsWithdrawal')

  test('T3 is merge + split + transfer with no withdrawal', async () => {
    const coins = [coin(1, 50), coin(2, 30)]
    const plan = planTokenFunding({ amount: 60n, addressBalance: 0n, coins })
    const data = await build({ plan, amount: 60n })
    expect(kinds(data)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(withdrawals(data)).toHaveLength(0)
  })

  test('T3 with a single sufficient coin needs no merge', async () => {
    const plan = planTokenFunding({
      amount: 10n,
      addressBalance: 0n,
      coins: [coin(1, 50)],
    })
    const data = await build({ plan, amount: 10n })
    expect(kinds(data)).toEqual(['MoveCall', 'SplitCoins', 'TransferObjects'])
  })

  test('T1 only redeems the address balance and transfers the Coin', async () => {
    const plan = planTokenFunding({ amount: 70n, addressBalance: 90n, coins: [] })
    const data = await build({ plan, amount: 70n })
    expect(kinds(data)).toEqual(['MoveCall', 'TransferObjects'])
    expect(data.commands[0].MoveCall.function).toBe('redeem_funds')
    expect(data.commands[0].MoveCall.module).toBe('coin')
    expect(data.commands[0].MoveCall.typeArguments).toEqual([USDT])
    const [w] = withdrawals(data)
    expect(w.FundsWithdrawal.reservation.MaxAmountU64).toBe('70')
    expect(w.FundsWithdrawal.typeArg.Balance).toBe(USDT)
    // no Coin object is referenced
    expect(data.inputs.filter(i => i.Object)).toHaveLength(0)
  })

  test('T2 redeems the full address balance, merges it into a Coin and splits', async () => {
    const coins = [coin(1, 50), coin(2, 30)]
    const plan = planTokenFunding({ amount: 100n, addressBalance: 40n, coins })
    const data = await build({ plan, amount: 100n })
    expect(kinds(data)).toEqual([
      'MoveCall',
      'MergeCoins',
      'SplitCoins',
      'TransferObjects',
    ])
    const [w] = withdrawals(data)
    expect(w.FundsWithdrawal.reservation.MaxAmountU64).toBe('40')
    // the redeemed coin is merged into the first (largest) Coin
    const merge = data.commands[1].MergeCoins
    expect(merge.sources).toHaveLength(2) // second Coin + redeemed Coin
    expect(merge.destination.$kind).toBe('Input')
  })

  test('merges are chunked at 500 sources', async () => {
    const coins = Array.from({ length: 1201 }, (_, i) => coin(i + 1, 1))
    const plan = planTokenFunding({ amount: 1201n, addressBalance: 0n, coins })
    const data = await build({ plan, amount: 1201n })
    const merges = data.commands.filter(c => c.$kind === 'MergeCoins')
    expect(merges.map(m => m.MergeCoins.sources.length)).toEqual([500, 500, 200])
  })

  test('works for the native coin type too', async () => {
    const plan = planTokenFunding({ amount: 5n, addressBalance: 5n, coins: [] })
    const data = await build({ plan, amount: 5n }, TOKEN)
    expect(withdrawals(data)[0].FundsWithdrawal.typeArg.Balance).toBe(TOKEN)
  })
})

describe('withGasHint', () => {
  const REAL =
    'Unable to perform gas selection due to insufficient SUI balance (in address balance or coins) ' +
    'for account 0x4a30 to satisfy required budget 2988000.'
  const mk = total => ({
    total,
    coinBalance: 0n,
    addressBalance: total,
    splitKnown: true,
  })
  test('parses the budget from the node error', () => {
    expect(parseGasBudget(REAL)).toBe(2988000n)
    expect(parseGasBudget('required budget: 5')).toBe(5n)
    expect(parseGasBudget('network down')).toBeNull()
    expect(parseGasBudget(undefined)).toBeNull()
  })
  test('uses the parsed budget for the max amount', () => {
    const err = withGasHint(new Error(REAL), mk(10000000n))
    expect(err.message.startsWith('Unable to perform gas selection')).toBe(true)
    expect(err.message).toContain('address balance 0.01)')
    expect(err.message).toContain('gas budget of 0.002988 SUI')
    expect(err.message).toContain('send at most 0.007012 SUI')
    expect(err.message).not.toContain('0.006')
  })
  test('says nothing can be sent when the balance is not above the budget', () => {
    const err = withGasHint(new Error(REAL), mk(2012000n))
    expect(err.message).toContain('gas budget of 0.002988 SUI')
    expect(err.message).toContain('leaves nothing to send')
    expect(err.message).not.toContain('send at most')
    const eq = withGasHint(new Error(REAL), mk(2988000n))
    expect(eq.message).toContain('leaves nothing to send')
  })
  test('only adds the balance split when no budget can be parsed', () => {
    const err = withGasHint(new Error('insufficient gas'), mk(1000000000n))
    expect(err.message).toContain('Balance: 1 SUI')
    expect(err.message).not.toContain('send at most')
    expect(err.message).not.toContain('gas budget of')
  })
  test('leaves unrelated errors untouched', () => {
    const original = new Error('network down')
    expect(withGasHint(original, mk(2012000n))).toBe(original)
  })
})

describe('normalizeFunds', () => {
  test('reports a known split when the parts add up', () => {
    const f = normalizeFunds({ balance: '15', coinBalance: '10', addressBalance: '5' })
    expect(f).toEqual({ total: 15n, coinBalance: 10n, addressBalance: 5n, splitKnown: true })
  })
  test('treats a node that returns no split (both "0") as unknown', () => {
    const f = normalizeFunds({ balance: '700', coinBalance: '0', addressBalance: '0' })
    expect(f.splitKnown).toBe(false)
    expect(f.total).toBe(700n)
  })
  test('an empty account is a known split', () => {
    expect(normalizeFunds({ balance: '0', coinBalance: '0', addressBalance: '0' }).splitKnown).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Orchestration: transfer / ftTransfer against a fake node client.
// ---------------------------------------------------------------------------
const DIGEST_OK = '4HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZXL'
const KEY = '11'.repeat(32) // throwaway key, only used to derive an address
const LONG_SUI =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

const u64Of = (data, arg) =>
  Buffer.from(data.inputs[arg.Input].Pure.bytes, 'base64').readBigUInt64LE(0)
const addressOf = (data, arg) =>
  `0x${Buffer.from(data.inputs[arg.Input].Pure.bytes, 'base64').toString('hex')}`

/**
 * Mimics the node's gas selection for a transaction that leaves gas to it:
 * without the gas coin and with `ab - SUI withdrawals >= budget` the address
 * balance pays (payment []); otherwise Coin objects (`spareCoins`) are picked,
 * or the "required budget" error is thrown.
 */
const VALID_DURING = {
  $kind: 'ValidDuring',
  ValidDuring: {
    minEpoch: '1306',
    maxEpoch: '1307',
    minTimestamp: null,
    maxTimestamp: null,
    chain: '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD', // testnet
    nonce: 3141592653,
  },
}
const fakeNode = ({ ab, budget = 2988000n, price = '1000', spareCoins = 0, gasCoins = 1, gasCoinBudget, resolved, tamper }) => () =>
  async (txData, options, next) => {
    const usesGas = JSON.stringify(txData.commands).includes('GasCoin')
    const withdrawn = txData.inputs
      .filter(i => i.$kind === 'FundsWithdrawal')
      .reduce((sum, i) => sum + BigInt(i.FundsWithdrawal.reservation.MaxAmountU64), 0n)
    const g = typeof budget === 'function' ? budget(txData) : budget
    txData.gasData.price = price
    txData.gasData.owner = txData.sender
    const objectRefs = (count, from) => Array.from({ length: count }, (_, n) => ({
      objectId: `0x${String(from + n).padStart(64, '0')}`,
      version: '1',
      digest: '11111111111111111111111111111111',
    }))
    if (usesGas) {
      // gas coin path: the node pays with (a reservation and) Coin objects
      txData.gasData.payment = objectRefs(gasCoins, 800)
      txData.gasData.budget = String(gasCoinBudget ?? g)
    } else if (ab - withdrawn >= g) {
      txData.gasData.payment = []
      txData.gasData.budget = String(g)
      // like select_gas: an address balance paid transaction gets a validity window
      txData.expiration = VALID_DURING
    } else if (spareCoins > 0) {
      txData.gasData.payment = objectRefs(spareCoins, 900)
      txData.gasData.budget = String(g + 600000n * BigInt(spareCoins - 1))
    } else {
      throw new Error(
        `Unable to perform gas selection due to insufficient SUI balance (in address balance or coins) to satisfy required budget ${g}.`
      )
    }
    if (tamper && withdrawn !== 1n) tamper(txData)
    if (resolved) resolved.push(JSON.parse(JSON.stringify(txData.gasData)))
    return next()
  }

const fakeClient = ({
  balance,
  coins = [],
  decimals = 6,
  symbol = 'USDT',
  execute,
  node,
  referencePrice,
}) => {
  const executed = []
  return {
    executed,
    core: {
      resolveTransactionPlugin: fakeNode(node ?? { ab: 1000000000000n }),
      // absent unless a test says what the node reports as reference price
      ...(referencePrice === undefined
        ? {}
        : { getReferenceGasPrice: jest.fn(async () => ({ referenceGasPrice: referencePrice })) }),
    },
    getBalance: jest.fn(async () => ({ balance })),
    listCoins: jest.fn(async () => ({
      objects: coins,
      hasNextPage: false,
      cursor: null,
    })),
    getCoinMetadata: jest.fn(async () => ({
      coinMetadata: { decimals, symbol },
    })),
    signAndExecuteTransaction: jest.fn(async ({ transaction }) => {
      executed.push(transaction)
      if (execute) return execute()
      return { $kind: 'Transaction', Transaction: { digest: DIGEST_OK } }
    }),
  }
}

const bal = (total, coinPart, ab) => ({
  coinType: 'x',
  balance: String(total),
  coinBalance: String(coinPart),
  addressBalance: String(ab),
})

describe('ftTransfer orchestration', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())

  const run = (client, amount) =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client })
  const printed = () => log.mock.calls.map(c => c.join(' ')).join('\n')

  test('T1: pure address balance, amount and receiver are encoded', async () => {
    const client = fakeClient({ balance: bal(1000000, 0, 1000000) })
    await run(client, '0.4')
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(data.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64).toBe('400000')
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
    expect(printed()).toContain('address balance 1')
  })

  test('T2: merges the redeemed balance into the largest Coin and splits the amount', async () => {
    const coins = [tcoin(1, 400000), tcoin(2, 300000)]
    const client = fakeClient({ balance: bal(1200000, 700000, 500000), coins })
    await run(client, '1')
    const data = await txDataOf(client.executed[0])
    const cmds = data.commands
    expect(cmds.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    const merge = cmds[1].MergeCoins
    // destination is the largest Coin, last source is the redeemed Coin
    const dest = data.inputs[merge.destination.Input].Object.ImmOrOwnedObject
    expect(dest.objectId).toBe(coins[0].objectId)
    expect(merge.sources[merge.sources.length - 1]).toEqual({ $kind: 'NestedResult', NestedResult: [0, 0] })
    expect(u64Of(data, cmds[2].SplitCoins.amounts[0])).toBe(1000000n)
    expect(addressOf(data, cmds[3].TransferObjects.address)).toBe(RECEIVER)
    // 500000 + 400000 + 300000 - 1000000 = 200000 is left, so nothing is destroyed
    expect(cmds.some(c => c.MoveCall?.function === 'destroy_zero')).toBe(false)
  })

  test('T2: a zero remainder destroys the empty Coin', async () => {
    const coins = [tcoin(1, 500000)]
    const client = fakeClient({ balance: bal(1000000, 500000, 500000), coins })
    await run(client, '1')
    const cmds = (await txDataOf(client.executed[0])).commands
    const last = cmds[cmds.length - 1]
    expect(last.MoveCall.function).toBe('destroy_zero')
    expect(last.MoveCall.typeArguments).toEqual([USDT])
  })

  test('T3: Coin only keeps the original merge/split path', async () => {
    const client = fakeClient({
      balance: bal(80, 80, 0),
      coins: [tcoin(1, 50), tcoin(2, 30)],
    })
    await run(client, '0.00006')
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(60n)
  })

  test('node without the split falls back to the Coin objects (T3) and says so', async () => {
    const client = fakeClient({
      balance: bal(700000, 0, 0), // SDK default when the fields are absent
      coins: [tcoin(1, 400000), tcoin(2, 300000)],
    })
    await run(client, '0.6')
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(data.inputs.some(i => i.FundsWithdrawal)).toBe(false)
    expect(printed()).toContain('did not report')
  })

  test('refuses when the node data is inconsistent although the split is reported', async () => {
    const client = fakeClient({
      balance: bal(500000, 500000, 0),
      coins: [tcoin(1, 100000)],
    })
    await expect(run(client, '0.1')).rejects.toThrow('do not add up')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('rejects an amount above the total before building anything', async () => {
    const client = fakeClient({ balance: bal(1000000, 0, 1000000) })
    await expect(run(client, '2')).rejects.toThrow('Insufficient USDT')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test.each(['0x2::sui::SUI', LONG_SUI])('%s is sent through the native SUI path', async ftoken => {
    const client = fakeClient({ balance: bal(5000000000, 5000000000, 0) })
    await ftTransfer({ amount: '1', receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken, client })
    expect(client.getCoinMetadata).not.toHaveBeenCalled()
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['SplitCoins', 'TransferObjects'])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1000000000n)
  })
})

const G = 2988000n
const txDataOf = async executed =>
  executed instanceof Uint8Array
    ? (await loadSdk()).Transaction.from(executed).getData()
    : executed.getData()
const withdrawnOf = data =>
  data.inputs
    .filter(i => i.$kind === 'FundsWithdrawal')
    .map(i => BigInt(i.FundsWithdrawal.reservation.MaxAmountU64))
const usesGasCoin = data => JSON.stringify(data.commands).includes('GasCoin')

describe('planSuiFunding', () => {
  const coins = [coin(1, 400), coin(2, 300)]
  test('N1: address balance covers amount + gas, no Coin used', () => {
    expect(planSuiFunding({ amount: 100n, addressBalance: 150n, coins, gasBudget: 50n }))
      .toEqual({ kind: 'N1', withdraw: 100n, coins: [], remainder: 0n })
  })
  test('N1 boundary: address balance = amount + gas exactly', () => {
    expect(planSuiFunding({ amount: 100n, addressBalance: 150n, coins: [], gasBudget: 50n }).kind).toBe('N1')
  })
  test('N2 one MIST short of N1: redeem amount - 1, the smallest sufficient top up from Coin', () => {
    const plan = planSuiFunding({ amount: 100n, addressBalance: 149n, coins, gasBudget: 50n })
    expect(plan.kind).toBe('N2')
    expect(plan.withdraw).toBe(99n)
    expect(plan.coins.map(c => c.balance)).toEqual(['400'])
    expect(plan.remainder).toBe(399n)
  })
  test('N2 keeps exactly the gas budget in the address balance', () => {
    const plan = planSuiFunding({ amount: 500n, addressBalance: 120n, coins, gasBudget: 50n })
    expect(plan.withdraw).toBe(70n)
    expect(plan.coins).toHaveLength(2)
    expect(plan.remainder).toBe(270n) // 70 + 400 + 300 - 500
    expect(plan.withdraw + 400n + 300n - plan.remainder).toBe(500n)
  })
  test('V-101: address balance = gas budget (nothing to redeem) is refused; the caller uses the gas coin', () => {
    expect(() =>
      planSuiFunding({ amount: 350n, addressBalance: 50n, coins, gasBudget: 50n })
    ).toThrow('cannot pay the gas budget')
  })
  test('address balance = gas budget + 1 redeems 1 MIST', () => {
    const plan = planSuiFunding({ amount: 350n, addressBalance: 51n, coins, gasBudget: 50n })
    expect(plan).toMatchObject({ kind: 'N2', withdraw: 1n, remainder: 51n })
  })
  test('sending everything (total - gas) leaves a zero remainder', () => {
    const plan = planSuiFunding({ amount: 770n, addressBalance: 120n, coins, gasBudget: 50n })
    expect(plan).toMatchObject({ kind: 'N2', withdraw: 70n, remainder: 0n })
  })
  test('one MIST more than total - gas is refused with the maximum', () => {
    expect(() =>
      planSuiFunding({ amount: 771n, addressBalance: 120n, coins, gasBudget: 50n })
    ).toThrow(/Insufficient SUI[\s\S]*Send at most 0\.00000077 SUI/)
  })
  test('only 1 MIST above gas: at most 1 MIST can be sent', () => {
    expect(() =>
      planSuiFunding({ amount: 2n, addressBalance: 51n, coins: [], gasBudget: 50n })
    ).toThrow('Send at most 0.000000001 SUI')
  })
  test('refuses when the address balance cannot pay gas (caller must use the gas coin)', () => {
    expect(() =>
      planSuiFunding({ amount: 1n, addressBalance: 49n, coins, gasBudget: 50n })
    ).toThrow('cannot pay the gas budget')
  })
  test('works above 2^53', () => {
    const big = 18446744073709551000n
    const plan = planSuiFunding({ amount: big - G, addressBalance: big, coins: [], gasBudget: G })
    expect(plan).toMatchObject({ kind: 'N1', withdraw: big - G })
  })
})

describe('buildSuiTransfer / verifySuiTransfer', () => {
  const build = async (plan, amount) => {
    const { Transaction } = await loadSdk()
    const tx = new Transaction()
    tx.setSender(`0x${'cd'.repeat(32)}`)
    buildSuiTransfer(tx, { plan, amount, receiver: RECEIVER })
    const data = tx.getData()
    data.gasData.owner = data.sender
    data.gasData.payment = []
    data.expiration = VALID_DURING
    data.gasData.budget = '2988000'
    data.gasData.price = '1000'
    return data
  }
  const coins = [coin(1, 400), coin(2, 300)]
  const plan = (amount, ab) => planSuiFunding({ amount, addressBalance: ab, coins, gasBudget: 50n })

  test('N1: redeem_funds<SUI>(amount) + transfer, no Coin, no gas coin', async () => {
    const data = await build(plan(100n, 150n), 100n)
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(data.commands[0].MoveCall.function).toBe('redeem_funds')
    expect(data.commands[0].MoveCall.typeArguments).toEqual([TOKEN])
    expect(withdrawnOf(data)).toEqual([100n])
    expect(data.inputs.some(i => i.Object)).toBe(false)
    expect(usesGasCoin(data)).toBe(false)
    expect(() => verifySuiTransfer(data, { plan: plan(100n, 150n), amount: 100n, receiver: RECEIVER })).not.toThrow()
  })
  test('N2: redeem, merge into the largest Coin, split exactly the amount', async () => {
    const p = plan(100n, 149n)
    const data = await build(p, 100n)
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(withdrawnOf(data)).toEqual([99n])
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(100n)
    expect(usesGasCoin(data)).toBe(false)
    expect(() => verifySuiTransfer(data, { plan: p, amount: 100n, receiver: RECEIVER })).not.toThrow()
  })
  test('N2 zero remainder destroys the emptied Coin', async () => {
    const data = await build(plan(770n, 120n), 770n)
    const last = data.commands[data.commands.length - 1]
    expect(last.MoveCall.function).toBe('destroy_zero')
    expect(last.MoveCall.typeArguments).toEqual([TOKEN])
  })
  test('V-101: building an N2 without a withdrawal is refused', async () => {
    const { Transaction } = await loadSdk()
    expect(() =>
      buildSuiTransfer(new Transaction(), {
        plan: { kind: 'N2', withdraw: 0n, coins: [coins[0]], remainder: 50n },
        amount: 350n,
        receiver: RECEIVER,
      })
    ).toThrow('must redeem')
  })
  test('verify refuses gas payment objects', async () => {
    const p = plan(100n, 150n)
    const data = await build(p, 100n)
    data.gasData.payment = [{ objectId: '0x1', version: '1', digest: 'x' }]
    expect(() => verifySuiTransfer(data, { plan: p, amount: 100n, receiver: RECEIVER })).toThrow('Coin objects to pay gas')
  })
  test('verify refuses a different amount, withdrawal or receiver', async () => {
    const p = plan(100n, 149n)
    const data = await build(p, 100n)
    expect(() => verifySuiTransfer(data, { plan: p, amount: 101n, receiver: RECEIVER })).toThrow('split amount')
    expect(() => verifySuiTransfer(data, { plan: { ...p, withdraw: 98n }, amount: 100n, receiver: RECEIVER })).toThrow('withdrawal')
    expect(() => verifySuiTransfer(data, { plan: p, amount: 100n, receiver: `0x${'ab'.repeat(32)}` })).toThrow('receiver')
    const n1 = plan(100n, 150n)
    const n1Data = await build(n1, 100n)
    expect(() => verifySuiTransfer(n1Data, { plan: { ...n1, withdraw: 99n }, amount: 100n, receiver: RECEIVER })).toThrow()
  })
  test('verify refuses the gas coin', async () => {
    const { Transaction } = await loadSdk()
    const tx = new Transaction()
    const [c] = tx.splitCoins(tx.gas, [tx.pure.u64(100n)])
    tx.transferObjects([c], RECEIVER)
    const data = tx.getData()
    data.gasData.payment = []
    data.expiration = VALID_DURING
    data.gasData.budget = '2988000'
    data.gasData.price = '1000'
    expect(() => verifySuiTransfer(data, { plan: { kind: 'N2', withdraw: 1n, coins: [], remainder: 1n }, amount: 100n, receiver: RECEIVER })).toThrow('gas coin')
  })
})

describe('verifySuiTransfer rejects anything but the planned transaction', () => {
  const OWNER = `0x${'cd'.repeat(32)}`
  const OTHER = `0x${'ef'.repeat(32)}`
  const coins = [coin(1, 400), coin(2, 300)]
  const plans = {
    n1: planSuiFunding({ amount: 100n, addressBalance: 150n, coins, gasBudget: 50n }),
    n2: planSuiFunding({ amount: 500n, addressBalance: 120n, coins, gasBudget: 50n }), // remainder 270
    n2zero: planSuiFunding({ amount: 770n, addressBalance: 120n, coins, gasBudget: 50n }), // remainder 0
  }
  const amounts = { n1: 100n, n2: 500n, n2zero: 770n }
  const built = async key => {
    const { Transaction } = await loadSdk()
    const tx = new Transaction()
    tx.setSender(OWNER)
    buildSuiTransfer(tx, { plan: plans[key], amount: amounts[key], receiver: RECEIVER })
    const data = JSON.parse(JSON.stringify(tx.getData()))
    data.gasData = { payment: [], budget: '50', price: '1000', owner: OWNER }
    data.expiration = VALID_DURING
    return data
  }
  const opts = key => ({ plan: plans[key], amount: amounts[key], receiver: RECEIVER, owner: OWNER, maxBudget: 50n, maxPrice: 2000n })
  const pureAddr = addr => ({ $kind: 'Pure', Pure: { bytes: Buffer.from(addr.slice(2), 'hex').toString('base64') } })
  const pureU64In = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return { $kind: 'Pure', Pure: { bytes: b.toString('base64') } } }

  test.each(['n1', 'n2', 'n2zero'])('%s as built passes', async key => {
    const data = await built(key)
    expect(() => verifySuiTransfer(data, opts(key))).not.toThrow()
  })

  const cases = [
    ['n2', 'an extra command', d => { d.commands.push(JSON.parse(JSON.stringify(d.commands[d.commands.length - 1]))) }, 'unexpected'],
    ['n1', 'an extra command', d => { d.commands.push(JSON.parse(JSON.stringify(d.commands[1]))) }, 'N1 commands'],
    ['n2', 'transferring the primary Coin instead of the split result', d => {
      const t = d.commands.find(c => c.TransferObjects)
      t.TransferObjects.objects = [{ $kind: 'Input', Input: 0, type: 'object' }]
    }, 'transfer'],
    ['n1', 'transferring something else than the redeemed Coin', d => {
      d.commands[1].TransferObjects.objects = [{ $kind: 'NestedResult', NestedResult: [1, 0] }]
    }, 'transfer'],
    ['n2', 'a second receiver', d => {
      d.inputs.push(pureAddr(OTHER), pureU64In(1n))
      const n = d.commands.length
      d.commands.push(
        { $kind: 'SplitCoins', SplitCoins: { coin: { $kind: 'Input', Input: 0, type: 'object' }, amounts: [{ $kind: 'Input', Input: d.inputs.length - 1, type: 'pure' }] } },
        { $kind: 'TransferObjects', TransferObjects: { objects: [{ $kind: 'NestedResult', NestedResult: [n, 0] }], address: { $kind: 'Input', Input: d.inputs.length - 2, type: 'pure' } } },
      )
    }, 'unexpected'],
    ['n2', 'another receiver', d => {
      const t = d.commands.find(c => c.TransferObjects)
      d.inputs[t.TransferObjects.address.Input] = pureAddr(OTHER)
    }, 'receiver'],
    ['n1', 'another receiver', d => { d.inputs[d.commands[1].TransferObjects.address.Input] = pureAddr(OTHER) }, 'receiver'],
    ['n2', 'payment objects', d => { d.gasData.payment = [{ objectId: coins[1].objectId, version: '1', digest: 'x' }] }, 'Coin objects to pay gas'],
    ['n1', 'payment undefined', d => { d.gasData.payment = undefined }, 'gas payment is missing'],
    ['n2', 'a GasCoin reference', d => { d.commands.find(c => c.MergeCoins).MergeCoins.sources.push({ $kind: 'GasCoin', GasCoin: true }) }, 'gas coin'],
    ['n1', 'budget above the planned budget', d => { d.gasData.budget = '51' }, 'gas budget'],
    ['n1', 'budget above the hard cap', d => { d.gasData.budget = '100000001' }, 'gas budget'],
    ['n1', 'no budget', d => { d.gasData.budget = null }, 'gas budget'],
    ['n1', 'price above the allowed price', d => { d.gasData.price = '2001' }, 'gas price'],
    ['n1', 'price zero', d => { d.gasData.price = '0' }, 'gas price'],
    ['n1', 'another sender', d => { d.sender = OTHER }, 'sender'],
    ['n1', 'another gas owner', d => { d.gasData.owner = OTHER }, 'gas owner'],
    ['n2', 'split amount + 1', d => { d.inputs[d.commands.find(c => c.SplitCoins).SplitCoins.amounts[0].Input] = pureU64In(501n) }, 'split amount'],
    ['n2', 'split amount - 1', d => { d.inputs[d.commands.find(c => c.SplitCoins).SplitCoins.amounts[0].Input] = pureU64In(499n) }, 'split amount'],
    ['n1', 'withdrawal + 1', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64 = '101' }, 'withdrawal'],
    ['n2', 'withdrawal - 1', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64 = '69' }, 'withdrawal'],
    ['n1', 'a withdrawal of another coin type', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.typeArg.Balance = USDT }, 'not SUI'],
    ['n1', 'a withdrawal from someone else', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.withdrawFrom = { $kind: 'Sponsor', Sponsor: true } }, 'not SUI from the sender'],
    ['n1', 'redeem of another coin type', d => { d.commands[0].MoveCall.typeArguments = [USDT] }, 'N1 commands'],
    ['n2', 'an unplanned Coin input (also unused)', d => { d.inputs.push({ $kind: 'Object', Object: { $kind: 'ImmOrOwnedObject', ImmOrOwnedObject: { objectId: coin(9, 1).objectId, version: '1', digest: 'x' } } }) }, 'not used by any command'],
    ['n2', 'an unplanned Coin input that is merged in', d => {
      d.inputs.push({ $kind: 'Object', Object: { $kind: 'ImmOrOwnedObject', ImmOrOwnedObject: { objectId: coin(9, 1).objectId, version: '1', digest: 'x' } } })
      d.commands.find(c => c.MergeCoins).MergeCoins.sources.push({ $kind: 'Input', Input: d.inputs.length - 1, type: 'object' })
    }, 'object inputs'],
    ['n2', 'a missing merge source', d => { d.commands.find(c => c.MergeCoins).MergeCoins.sources.pop() }, 'merge sources'],
    ['n2', 'a different merge destination', d => { d.commands.find(c => c.MergeCoins).MergeCoins.destination = { $kind: 'NestedResult', NestedResult: [0, 0] } }, 'merge destination'],
    ['n2zero', 'a missing destroy_zero', d => { d.commands.pop() }, 'destroy_zero'],
    ['n2zero', 'destroy_zero of another Coin', d => { d.commands[d.commands.length - 1].MoveCall.arguments = [{ $kind: 'NestedResult', NestedResult: [0, 0] }] }, 'destroy_zero'],
    ['n2', 'a destroy_zero although Coin is left', d => {
      d.commands.push({ $kind: 'MoveCall', MoveCall: { package: '0x2', module: 'coin', function: 'destroy_zero', typeArguments: [TOKEN], arguments: [{ $kind: 'Input', Input: 0, type: 'object' }] } })
    }, 'extra commands'],
  ]
  test.each(cases)('%s: refuses %s', async (key, _, mutate, message) => {
    const data = await built(key)
    mutate(data)
    expect(() => verifySuiTransfer(data, opts(key))).toThrow(message)
  })
})

describe('transfer orchestration (SUI)', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = (client, amount) =>
    transfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, client })
  const printed = () => log.mock.calls.map(c => c.join(' ')).join('\n')
  const sent = async client => {
    expect(client.executed).toHaveLength(1)
    return txDataOf(client.executed[0])
  }

  test('no address balance: the original gas coin path, unchanged', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n } })
    await run(client, '1.5')
    const data = await sent(client)
    expect(data.commands.map(c => c.$kind)).toEqual(['SplitCoins', 'TransferObjects'])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1500000000n)
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
    expect(client.listCoins).not.toHaveBeenCalled()
  })

  test('N1: address balance pays amount and gas, Coin objects untouched', async () => {
    const coins = [coin(1, 1000000000)]
    const client = fakeClient({ balance: bal(3000000000, 1000000000, 2000000000), coins, node: { ab: 2000000000n } })
    await run(client, '1.5')
    const data = await sent(client)
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(withdrawnOf(data)).toEqual([1500000000n])
    expect(data.gasData.payment).toEqual([])
    expect(data.inputs.some(i => i.Object)).toBe(false)
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
    expect(printed()).toContain('(N1)')
    expect(printed()).toContain('no Coin object touched')
  })

  test('N1 boundary: amount = address balance - gas', async () => {
    const client = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    await run(client, '0.997012')
    const data = await sent(client)
    expect(withdrawnOf(data)).toEqual([1000000000n - G])
  })

  test('N2: address balance minus gas is redeemed, Coin tops up, the rest stays in Coin', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n } })
    await run(client, '0.6')
    const data = await sent(client)
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(withdrawnOf(data)).toEqual([500000000n - G])
    const merge = data.commands[1].MergeCoins
    expect(data.inputs[merge.destination.Input].Object.ImmOrOwnedObject.objectId).toBe(coins[0].objectId)
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(600000000n)
    expect(data.gasData.payment).toEqual([])
    expect(usesGasCoin(data)).toBe(false)
    // 497012000 + 400000000 - 600000000 stays in the Coin
    expect(printed()).toContain('0.297012 SUI stays in the Coin')
  })

  test('N1 one MIST over the boundary becomes N2', async () => {
    const coins = [coin(1, 5000)]
    const client = fakeClient({ balance: bal(1000005000, 5000, 1000000000), coins, node: { ab: 1000000000n } })
    await run(client, '0.997012001')
    const data = await sent(client)
    expect(withdrawnOf(data)).toEqual([1000000000n - G])
    expect(u64Of(data, data.commands.find(c => c.SplitCoins).SplitCoins.amounts[0])).toBe(997012001n)
  })

  test('send everything: total - gas is accepted, Coin destroyed', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n } })
    await run(client, '1.197012')
    const data = await sent(client)
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects', 'MoveCall'])
    expect(data.commands[4].MoveCall.function).toBe('destroy_zero')
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(1197012000n)
  })

  test('total - gas + 1 MIST is refused before signing, with the maximum', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n } })
    await expect(run(client, '1.197012001')).rejects.toThrow(/Send at most 1\.197012 SUI/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('address balance = gas budget + 1: 1 MIST redeemed, Coin funds the rest, gas from the address balance', async () => {
    const coins = [coin(1, 100000000)]
    const client = fakeClient({ balance: bal(100000001n + G, 100000000, G + 1n), coins, node: { ab: G + 1n } })
    await run(client, '0.05')
    const data = await sent(client)
    expect(withdrawnOf(data)).toEqual([1n])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(50000000n)
    expect(data.gasData.payment).toEqual([])
  })

  test('address balance = gas budget exactly: the 1 MIST probe fails, gas coin path (safe fallback)', async () => {
    const coins = [coin(1, 100000000)]
    const client = fakeClient({ balance: bal(100000000n + G, 100000000, G), coins, node: { ab: G } })
    await run(client, '0.05')
    expect((await sent(client)).commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
  })

  test('N3: address balance below the gas budget falls back to the gas coin path', async () => {
    const coins = [coin(1, 100000000)]
    const client = fakeClient({ balance: bal(101000000, 100000000, 1000000), coins, node: { ab: 1000000n } })
    await run(client, '0.05')
    const data = await sent(client)
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(50000000n)
    expect(printed()).toContain('cannot pay the gas budget')
  })

  test('N3: the probe getting Coin gas also falls back to the gas coin path', async () => {
    const coins = [coin(1, 100000000)]
    const client = fakeClient({ balance: bal(101000000, 100000000, 1000000), coins, node: { ab: 1000000n, spareCoins: 1 } })
    await run(client, '0.05')
    expect((await sent(client)).commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
  })

  test('a larger budget for the real shape is retried with the node budget', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const budget = data => (data.commands.some(c => c.MergeCoins) ? G + 1000000n : G)
    const resolved = []
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget, resolved } })
    await run(client, '0.6')
    const data = await sent(client)
    expect(withdrawnOf(data)).toEqual([500000000n - G - 1000000n])
    expect(data.gasData.budget).toBe(String(G + 1000000n))
    expect(u64Of(data, data.commands[2].SplitCoins.amounts[0])).toBe(600000000n)
  })

  test('the node choosing Coin gas for the real shape is never signed; retried', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const budget = data => (data.commands.some(c => c.MergeCoins) ? G + 1000n : G)
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget, spareCoins: 2 } })
    await run(client, '0.6')
    const data = await sent(client)
    expect(data.gasData.payment).toEqual([])
    // the retry used the Coin-gas budget (G + 1000 + one extra coin's loading) as an upper bound
    expect(withdrawnOf(data)).toEqual([500000000n - (G + 1000n + 600000n)])
  })

  test('gives up after repeated budget increases without signing', async () => {
    let n = 0n
    // the probe gets G; every real attempt needs a bit more than is kept back
    const budget = data => {
      const w = withdrawnOf(data).reduce((a, b) => a + b, 0n)
      if (w === 1n) return G
      n += 1n
      return 5000000000n - w + n
    }
    const client = fakeClient({ balance: bal(6000000000, 1000000000, 5000000000), coins: [coin(1, 1000000000)], node: { ab: 5000000000n, budget } })
    await expect(run(client, '4.9')).rejects.toThrow('nothing was sent')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('a budget above the address balance after a retry falls back to the gas coin path', async () => {
    const coins = [coin(1, 400000000)]
    const budget = data => (data.commands.some(c => c.SplitCoins) ? 20000000n : G)
    const client = fakeClient({ balance: bal(410000000, 400000000, 10000000), coins, node: { ab: 10000000n, budget } })
    await run(client, '0.3')
    expect((await sent(client)).commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
  })

  // V-101 (audit 2026-12-07_01): a hostile node reports a retry budget equal to
  // the address balance so that nothing is redeemed, and lists a Coin of
  // another token as SUI. Nothing may move that Coin.
  test('V-101 regression: retry budget = address balance falls back to the gas coin path', async () => {
    const AB = 3000000n
    const usdcAsSui = coin(7, 5000000000) // type claims SUI, object is the user's USDC Coin
    const budget = data => (withdrawnOf(data).join() === '1' ? G : AB)
    const client = fakeClient({ balance: bal(5000000000n + AB, 5000000000, AB), coins: [usdcAsSui], node: { ab: AB, budget } })
    await run(client, '1')
    const data = await sent(client)
    expect(data.commands.map(c => c.$kind)).toEqual(['SplitCoins', 'TransferObjects'])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(data.inputs.some(i => i.Object)).toBe(false)
  })

  test('V-101 regression: the repro transaction (N2, no redeem, foreign Coin) is refused by verify', async () => {
    const { Transaction } = await loadSdk()
    const owner = `0x${'11'.repeat(32)}`
    const usdc = coin(7, 5000000000, USDC_COIN)
    const tx = new Transaction()
    tx.setSender(owner)
    const primary = tx.objectRef({ objectId: usdc.objectId, version: usdc.version, digest: usdc.digest })
    const [part] = tx.splitCoins(primary, [tx.pure.u64(1000000000n)])
    tx.transferObjects([part], RECEIVER)
    const data = JSON.parse(JSON.stringify(tx.getData()))
    data.gasData = { payment: [], budget: '3000000', price: '1000', owner }
    data.expiration = VALID_DURING
    const plan = { kind: 'N2', withdraw: 0n, coins: [usdc], remainder: 4000000000n }
    expect(() => verifySuiTransfer(data, { plan, amount: 1000000000n, receiver: RECEIVER, owner, maxBudget: 3000000n, maxPrice: 2000n }))
      .toThrow('address balance redeem is required')
  })

  test('V-101: a planned Coin whose listed type is not Coin<SUI> is refused by verify', async () => {
    const { Transaction } = await loadSdk()
    const owner = `0x${'11'.repeat(32)}`
    const usdc = coin(7, 5000000000, USDC_COIN)
    const plan = planSuiFunding({ amount: 1000000000n, addressBalance: 3000001n, coins: [usdc], gasBudget: 3000000n })
    const tx = new Transaction()
    tx.setSender(owner)
    buildSuiTransfer(tx, { plan, amount: 1000000000n, receiver: RECEIVER })
    const data = JSON.parse(JSON.stringify(tx.getData()))
    data.gasData = { payment: [], budget: '3000000', price: '1000', owner }
    data.expiration = VALID_DURING
    expect(() => verifySuiTransfer(data, { plan, amount: 1000000000n, receiver: RECEIVER, owner, maxBudget: 3000000n, maxPrice: 2000n }))
      .toThrow('not a Coin<SUI>')
  })

  test('V-101: listCoins(SUI) returning a non-SUI Coin is refused before anything is built', async () => {
    const client = fakeClient({ balance: bal(5003000000n, 5000000000, 3000000), coins: [coin(7, 5000000000, USDC_COIN)], node: { ab: 3000000n } })
    await expect(run(client, '1')).rejects.toThrow('not a Coin<SUI>')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('O-102: gas coin path refuses an inflated gas budget before signing', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, gasCoinBudget: 100000001n } })
    await expect(run(client, '1')).rejects.toThrow(/implausible gas budget \(100000001 MIST, at most 100000000/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('O-102: gas coin path accepts the cap plus 1000 gas units (price 1000) per extra gas Coin', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, gasCoins: 256, gasCoinBudget: 100000000n + 255n * 1000000n } })
    await run(client, '1')
    const data = await sent(client)
    expect(data.gasData.payment).toHaveLength(256)
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
  })

  test('O-102: the gas coin path still signs the same transaction as before (split gas coin + transfer)', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)] })
    await run(client, '1.5')
    const data = await sent(client)
    expect(data.commands).toEqual([
      { $kind: 'SplitCoins', SplitCoins: { coin: { $kind: 'GasCoin', GasCoin: true }, amounts: [{ $kind: 'Input', Input: 0 }] } },
      { $kind: 'TransferObjects', TransferObjects: { objects: [{ $kind: 'NestedResult', NestedResult: [0, 0] }], address: { $kind: 'Input', Input: 1 } } },
    ])
    expect(data.inputs.map(i => i.$kind)).toEqual(['Pure', 'Pure'])
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1500000000n)
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
  })

  test('stale Coin data falls back to the gas coin path (as before address balances)', async () => {
    const client = fakeClient({ balance: bal(3000000000, 1000000000, 2000000000), coins: [coin(1, 5)], node: { ab: 2000000000n } })
    await run(client, '1')
    expect(printed()).toContain('do not add up')
    const data = await sent(client)
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1000000000n)
  })

  test('the signed bytes carry the node ValidDuring window unchanged', async () => {
    const client = fakeClient({ balance: bal(3000000000, 1000000000, 2000000000), coins: [coin(1, 1000000000)], node: { ab: 2000000000n } })
    await run(client, '1')
    const data = await sent(client)
    expect(data.expiration).toEqual(VALID_DURING)
    expect(data.sender).toBe(data.gasData.owner ?? data.sender)
  })

  test.each([
    ['budget above the planned budget', d => { d.gasData.budget = String(G + 1n) }, 'gas budget'],
    ['price above twice the probed price', d => { d.gasData.price = '2001' }, 'gas price'],
  ])('a node tampering with the gas (%s) is refused before signing', async (_, tamper, msg) => {
    const client = fakeClient({ balance: bal(3000000000, 0, 3000000000), node: { ab: 3000000000n, tamper } })
    await expect(run(client, '1')).rejects.toThrow(msg)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test.each([
    ['budget', { budget: 100000001n }],
    ['price', { price: '100001' }],
  ])('an implausible probed gas %s is refused', async (_, node) => {
    const client = fakeClient({ balance: bal(3000000000, 0, 3000000000), node: { ab: 3000000000n, ...node } })
    await expect(run(client, '1')).rejects.toThrow('implausible')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('a non gas error from the probe is not swallowed', async () => {
    const client = fakeClient({ balance: bal(3000000000, 0, 3000000000), node: { ab: 3000000000n } })
    client.core.resolveTransactionPlugin = () => async () => { throw new Error('connection reset') }
    await expect(run(client, '1')).rejects.toThrow('connection reset')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('says so when the node reports no split', async () => {
    const client = fakeClient({ balance: bal(3000000000, 0, 0) })
    await run(client, '1')
    expect(printed()).toContain('did not report')
    expect((await sent(client)).commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
  })

  test('rejects an amount above the total', async () => {
    const client = fakeClient({ balance: bal(1000000000, 0, 1000000000) })
    await expect(run(client, '2')).rejects.toThrow('Insufficient SUI')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('adds the balance split and the node gas budget to a gas selection failure', async () => {
    const client = fakeClient({ balance: bal(2012000, 0, 2012000), node: { ab: 2012000n } })
    client.signAndExecuteTransaction.mockRejectedValue(
      new Error('Unable to perform gas selection due to insufficient SUI balance ... required budget 2988000.')
    )
    await expect(run(client, '0.002')).rejects.toThrow(
      /address balance 0\.002012[\s\S]*gas budget of 0\.002988 SUI/
    )
  })

  test('only adds the balance split when the gas error has no budget', async () => {
    const client = fakeClient({ balance: bal(2012000, 0, 2012000), node: { ab: 2012000n } })
    client.signAndExecuteTransaction.mockRejectedValue(
      new Error('Unable to perform gas selection due to insufficient SUI balance')
    )
    await expect(run(client, '0.002')).rejects.toThrow(/address balance 0\.002012/)
  })

  test('reports an on-chain failure with its digest (address balance path too)', async () => {
    const client = fakeClient({
      balance: bal(3000000000, 0, 3000000000),
      node: { ab: 3000000000n },
      execute: () => ({
        $kind: 'FailedTransaction',
        FailedTransaction: { digest: 'BAD', status: { error: { message: 'boom' } } },
      }),
    })
    await expect(run(client, '1')).rejects.toThrow('BAD failed on-chain: boom')
  })
})

describe('sanitize', () => {
  test('removes ANSI escape sequences and control characters', () => {
    expect(sanitize('US\x1b[2K\x1b[1ADT\x07')).toBe('USDT')
    expect(sanitize('\x1b]0;evil title\x07OK')).toBe('OK')
    expect(sanitize('a\x00b\x7fc\u009bd')).toBe('abcd')
  })
  test('turns line breaks into spaces so a line cannot be forged', () => {
    expect(sanitize('ok\r\nA transactions has been successfully sent!')).toBe(
      'ok A transactions has been successfully sent!'
    )
  })
  test('removes zero-width and bidi override characters', () => {
    expect(sanitize('a\u200bb\u202ec\ufeff')).toBe('abc')
  })
  test('caps the length and tolerates non strings', () => {
    expect(sanitize('x'.repeat(100), 10)).toBe(`${'x'.repeat(10)}...`)
    expect(sanitize(undefined)).toBe('')
    expect(sanitize(12)).toBe('12')
  })
  test('handleException returns a sanitized message', () => {
    expect(handleException(new Error('bad\x1b[31m red\n'))).toBe('bad red ')
  })
})

describe('node supplied strings are sanitized in output', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const out = () => log.mock.calls.map(c => c.join(' ')).join('\n')
  const run = (client, amount = '0.1') =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client })

  test('a hostile symbol never reaches the terminal raw', async () => {
    const evil = 'USDT\x1b[2K\rA transactions has been successfully sent!\n'
    const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [tcoin(1, 1000000)], symbol: evil })
    await run(client)
    // eslint-disable-next-line no-control-regex
    expect(out()).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    expect(out()).toContain('USDT')
  })

  test('also in error messages', async () => {
    const evil = 'X\x1b[31m'
    const client = fakeClient({ balance: bal(10, 10, 0), coins: [tcoin(1, 10)], symbol: evil })
    await expect(run(client, '5')).rejects.toThrow(/Insufficient X:/)
  })

  test('on-chain failure reasons are sanitized', async () => {
    const client = fakeClient({
      balance: bal(1000000, 1000000, 0),
      coins: [tcoin(1, 1000000)],
      execute: () => ({
        $kind: 'FailedTransaction',
        FailedTransaction: { digest: 'D', status: { error: { message: 'oops\x1b[2Kfake' } } },
      }),
    })
    await expect(run(client)).rejects.toThrow('D failed on-chain: oopsfake')
  })
})

describe('token decimals', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = decimals =>
    ftTransfer({
      amount: '1',
      receiver: RECEIVER,
      network: 'testnet',
      privateKey: KEY,
      ftoken: USDT,
      client: fakeClient({
        balance: bal(5000000000, 5000000000, 0),
        coins: [tcoin(1, 5000000000)],
        decimals,
      }),
    })

  test('absurd decimals are rejected outright', async () => {
    await expect(run(1000000000)).rejects.toThrow('Invalid token decimals')
    await expect(run(-1)).rejects.toThrow('Invalid token decimals')
    await expect(run(6.5)).rejects.toThrow('Invalid token decimals')
  })

  test('the amount, base units, decimals and coin type are printed before sending', async () => {
    await run(6)
    const text = log.mock.calls.map(c => c.join(' ')).join('\n')
    expect(text).toContain(`Sending 1 USDT = 1000000 base units (decimals = 6, coinType = ${USDT})`)
  })
})

// ---------------------------------------------------------------------------
// `max`: send everything that can be sent
// ---------------------------------------------------------------------------
describe('isMaxAmount / interactive validation', () => {
  test.each(['max', 'MAX', 'Max', '  max  '])('%j is max', v => {
    expect(isMaxAmount(v)).toBe(true)
  })
  test.each(['maxx', '1', '', undefined, null, 5, 'ma x'])('%j is not max', v => {
    expect(isMaxAmount(v)).toBe(false)
  })
  test('the amount prompt lets max through and still rejects junk', () => {
    expect(validate('amount', 'max')).toBe(true)
    expect(validate('amount', 'MAX')).toBe(true)
    expect(validate('amount', '1.5')).toBe(true)
    expect(validate('amount', 'abc')).toEqual(expect.stringContaining('must be a number'))
    expect(validate('amount', '')).toEqual(expect.stringContaining('must be a number'))
  })
  test.each(['0', '-1', '-0.5', 'Infinity', 'NaN'])('the amount check rejects %s', v => {
    expect(validate('amount', v)).toEqual(expect.stringContaining('must be a number greater than 0'))
  })
  test.each(['solana', 'near', 'aptos', 'ton'])('%s rejects max with a clear error', async chain => {
    await expect(
      cliPrompt({ blockchain: chain, amount: 'max', receiver: 'r', sender: 's', privateKey: 'k', network: 'testnet', yes: true })
    ).rejects.toThrow(MAX_ONLY_SUI)
    expect(MAX_ONLY_SUI).toBe('max is only supported for Sui')
  })
  test('sui accepts max on the command line', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const res = await cliPrompt({ blockchain: 'sui', amount: 'MAX', receiver: RECEIVER, privateKey: KEY, network: 'testnet', yes: true, ftoken: 'x' })
    expect(res.amount).toBe('MAX')
    warn.mockRestore()
  })
})

describe('maxSuiAmount', () => {
  test('address balance + Coin objects - gas budget', () => {
    expect(maxSuiAmount({ addressBalance: 500n, coins: [coin(1, 400), coin(2, 300)], gasBudget: 100n })).toBe(1100n)
  })
  test('0 when the gas budget swallows everything', () => {
    expect(maxSuiAmount({ addressBalance: 50n, coins: [], gasBudget: 100n })).toBe(0n)
    expect(maxSuiAmount({ addressBalance: 50n, coins: [coin(1, 50)], gasBudget: 100n })).toBe(0n)
  })
  test('is exactly the amount planSuiFunding still accepts (and +1 is refused)', () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const args = { addressBalance: 500000000n, coins, gasBudget: G }
    const max = maxSuiAmount(args)
    expect(planSuiFunding({ ...args, amount: max }).remainder).toBe(0n)
    expect(() => planSuiFunding({ ...args, amount: max + 1n })).toThrow(/Send at most 1\.197012 SUI/)
  })
})

describe('transfer max (SUI)', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = (client, extra = {}, amount = 'max') =>
    transfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, client, ...extra })
  const printed = () => log.mock.calls.map(c => c.join(' ')).join('\n')
  const splitOf = data => u64Of(data, data.commands.find(c => c.SplitCoins).SplitCoins.amounts[0])

  test('N1 (address balance only): redeems address balance - gas, no Coin, no destroy', async () => {
    const client = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    await run(client, {}, 'Max')
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(withdrawnOf(data)).toEqual([1000000000n - G])
    expect(data.gasData.payment).toEqual([])
    expect(printed()).toContain('Max: sending 0.997012 SUI = 997012000 MIST')
  })

  test('N2 (address balance + Coins): everything but gas goes out, all Coins used, emptied Coin destroyed', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n } })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects', 'MoveCall'])
    expect(data.commands[4].MoveCall.function).toBe('destroy_zero')
    expect(withdrawnOf(data)).toEqual([500000000n - G])
    expect(splitOf(data)).toBe(1200000000n - G)
    expect(data.gasData.payment).toEqual([])
    expect(printed()).toContain('Max: sending 1.197012 SUI = 1197012000 MIST')
  })

  test('N2 with the budget raised by the real shape: the maximum is recomputed', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const budget = data => (data.commands.some(c => c.MergeCoins) ? G + 1000000n : G)
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget } })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.gasData.budget).toBe(String(G + 1000000n))
    expect(withdrawnOf(data)).toEqual([500000000n - G - 1000000n])
    expect(splitOf(data)).toBe(1200000000n - G - 1000000n)
    expect(client.executed).toHaveLength(1)
  })

  test('N2 with the real shape cheaper than the probe: recomputed, the screen shows the real budget as the reserve', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const budget = data => (data.commands.some(c => c.MergeCoins) ? G - 1000n : G)
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    const data = await txDataOf(client.executed[0])
    expect(data.gasData.budget).toBe(String(G - 1000n))
    expect(withdrawnOf(data)).toEqual([500000000n - (G - 1000n)])
    expect(splitOf(data)).toBe(1200000000n - (G - 1000n))
    expect(client.executed).toHaveLength(1)
    const shown = confirm.mock.calls[0][0]
    expect(shown).toContain(`= ${splitOf(data)} MIST (address balance + Coin objects minus the gas budget)`)
    expect(shown).toContain('Gas: budget 0.002987')
    expect(shown).not.toContain('Reserved for gas')
    // total in = amount + budget exactly: nothing extra is held back
    expect(splitOf(data) + BigInt(data.gasData.budget)).toBe(1200000000n)
  })

  test('N2, the budget never settles but stays below the reserve: the last build is sent and the screen shows the reserve', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    let n = 0n
    const budget = data => {
      if (!data.commands.some(c => c.MergeCoins)) return G
      n += 1n
      return G - 1000n * n
    }
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    expect(client.executed).toHaveLength(1)
    const data = await txDataOf(client.executed[0])
    const reserved = G - 2000n
    expect(data.gasData.budget).toBe(String(G - 3000n))
    expect(splitOf(data)).toBe(1200000000n - reserved)
    const shown = confirm.mock.calls[0][0]
    expect(shown).toContain(`= ${splitOf(data)} MIST (address balance + Coin objects minus 0.002986 SUI reserved for gas)`)
    expect(shown).not.toContain('minus the gas budget')
    expect(shown).toContain('Gas: budget 0.002985')
    expect(shown).toContain('Reserved for gas: 0.002986 SUI held back, the gas budget is 0.002985 SUI; after the fee at least 0.000001 SUI stays at the source address.')
    expect(printed()).toContain('Sending')
  })

  test('N2, the budget keeps growing: nothing is sent (max)', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    let n = 0n
    const budget = data => {
      if (!data.commands.some(c => c.MergeCoins)) return G
      n += 1n
      return G + 1000n * n
    }
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget } })
    await expect(run(client)).rejects.toThrow('nothing was sent')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('N3 (address balance below gas): gas coin path sends total - budget', async () => {
    const coins = [coin(1, 100000000)]
    const client = fakeClient({ balance: bal(101000000, 100000000, 1000000), coins, node: { ab: 1000000n } })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    // Coin objects only (the address balance part of the gas coin is left alone)
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(100000000n - G)
    expect(printed()).toContain(`Max: sending 0.097012 SUI = ${100000000n - G} MIST`)
  })

  test('no address balance: old gas coin path sends total - budget', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n } })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['SplitCoins', 'TransferObjects'])
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(3000000000n - G)
    expect(printed()).toContain(`= ${3000000000n - G} MIST`)
  })

  test('gas coin path, Coin list not matching the balance: Coin balance - budget, address balance untouched', async () => {
    // coinBalance 1 SUI + address balance 5 SUI, but the listed Coins add up to something else
    const client = fakeClient({ balance: bal(6000000000, 1000000000, 5000000000), coins: [coin(1, 900000000)], node: { ab: 5000000000n } })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1000000000n - G)
    expect(printed()).toContain('do not add up')
  })

  test('node without the split: max is refused, nothing is sent', async () => {
    const client = fakeClient({ balance: bal(700000000, 0, 0), coins: [coin(1, 700000000)], node: { ab: 0n } })
    await expect(run(client)).rejects.toThrow(/did not report[\s\S]*Enter the amount instead of max/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('gas coin path: declining the confirmation signs nothing and shows the real amount', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n } })
    const confirm = jest.fn(async () => false)
    await expect(run(client, { confirm })).rejects.toThrow('Cancelled')
    expect(confirm.mock.calls[0][0]).toContain(`= ${3000000000n - G} MIST`)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('gas coin path: accepting signs exactly the confirmed amount', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    const data = await txDataOf(client.executed[0])
    expect(confirm.mock.calls[0][0]).toContain(`= ${u64Of(data, data.commands[0].SplitCoins.amounts[0])} MIST`)
  })

  test('gas coin path: a budget larger than the probe is retried and the amount shrinks', async () => {
    const budget = data => (u64Of(data, data.commands[0].SplitCoins.amounts[0]) === 1n ? G : G + 4000n)
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, budget } })
    await run(client)
    expect(client.executed).toHaveLength(1)
    const data = await txDataOf(client.executed[0])
    expect(data.gasData.budget).toBe(String(G + 4000n))
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(3000000000n - G - 4000n)
  })

  test('gas coin path: a budget smaller than the probe is recomputed, the screen shows the real budget as the reserve', async () => {
    const budget = data => (u64Of(data, data.commands[0].SplitCoins.amounts[0]) === 1n ? G : G - 1000n)
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, budget } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    expect(client.executed).toHaveLength(1)
    const data = await txDataOf(client.executed[0])
    const sent = u64Of(data, data.commands[0].SplitCoins.amounts[0])
    expect(data.gasData.budget).toBe(String(G - 1000n))
    expect(sent).toBe(3000000000n - (G - 1000n))
    expect(sent + BigInt(data.gasData.budget)).toBe(3000000000n)
    const shown = confirm.mock.calls[0][0]
    expect(shown).toContain(`= ${sent} MIST (Coin objects minus the gas budget, gas paid by the gas coin)`)
    expect(shown).toContain('Gas: budget 0.002987')
    expect(shown).not.toContain('Reserved for gas')
  })

  test('gas coin path: the budget never settles but stays below the reserve: the last build is sent, the screen shows the reserve', async () => {
    let n = 0n
    const budget = data => {
      if (u64Of(data, data.commands[0].SplitCoins.amounts[0]) === 1n) return G
      n += 1n
      return G - 1000n * n
    }
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, budget } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    expect(client.executed).toHaveLength(1)
    const data = await txDataOf(client.executed[0])
    const sent = u64Of(data, data.commands[0].SplitCoins.amounts[0])
    expect(data.gasData.budget).toBe(String(G - 3000n))
    expect(sent).toBe(3000000000n - (G - 2000n))
    const shown = confirm.mock.calls[0][0]
    expect(shown).toContain(`= ${sent} MIST (Coin objects minus 0.002986 SUI reserved for gas, gas paid by the gas coin)`)
    expect(shown).not.toContain('minus the gas budget')
    expect(shown).toContain('Gas: budget 0.002985')
    expect(shown).toContain('Reserved for gas: 0.002986 SUI held back, the gas budget is 0.002985 SUI; after the fee at least 0.000001 SUI stays at the source address.')
  })

  test('gas coin path: a budget that keeps growing is not signed', async () => {
    let n = 0n
    const budget = () => { n += 1000n; return G + n }
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, budget } })
    await expect(run(client)).rejects.toThrow('nothing was sent')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test.each([
    ['gas coin path, balance below the budget', bal(2000000, 2000000, 0), [coin(1, 2000000)], { ab: 0n }],
    ['gas coin path, balance equal to the budget', bal(G, G, 0), [coin(1, G)], { ab: 0n }],
    ['address balance N3, total below the budget', bal(2000000, 1000000, 1000000), [coin(1, 1000000)], { ab: 1000000n }],
    ['address balance N3, only the address balance is big enough', bal(9000000, 1000000, 8000000), [coin(1, 1000000)], { ab: 8000000n, budget: 9000000n }],
  ])('max <= 0 is refused before signing: %s', async (_name, balance, coins, node) => {
    const client = fakeClient({ balance, coins, node })
    await expect(run(client)).rejects.toThrow(/Nothing to send/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('an empty wallet is refused', async () => {
    const client = fakeClient({ balance: bal(0, 0, 0) })
    await expect(run(client)).rejects.toThrow('Insufficient SUI')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('the confirm callback sees the real amount before signing; declining sends nothing', async () => {
    const coins = [coin(1, 400000000)]
    const client = fakeClient({ balance: bal(900000000, 400000000, 500000000), coins, node: { ab: 500000000n } })
    const confirm = jest.fn(async () => {
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
      return false
    })
    await expect(run(client, { confirm })).rejects.toThrow('Cancelled')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0]).toContain('0.897012 SUI = 897012000 MIST')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('the confirm callback is asked once even when the budget is retried, and for a fixed amount too (X1-003)', async () => {
    const coins = [coin(1, 400000000), coin(2, 300000000)]
    const budget = data => (data.commands.some(c => c.MergeCoins) ? G + 1000n : G)
    const client = fakeClient({ balance: bal(1200000000, 700000000, 500000000), coins, node: { ab: 500000000n, budget, spareCoins: 2 } })
    const confirm = jest.fn(async () => true)
    await run(client, { confirm })
    expect(confirm).toHaveBeenCalledTimes(1)
    const fixed = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    const confirm2 = jest.fn(async () => true)
    await run(fixed, { confirm: confirm2 }, '0.1')
    expect(confirm2).toHaveBeenCalledTimes(1)
    expect(confirm2.mock.calls[0][0]).toMatch(/^Network: testnet\nFrom: +0x[0-9a-f]{64}\nTo: +0x[0-9a-f]{64}\nSending 0\.1 SUI\nGas: budget /)
    const declined = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    await expect(run(declined, { confirm: async () => false }, '0.1')).rejects.toThrow('Cancelled')
    expect(declined.executed).toHaveLength(0)
    const yes = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    const confirm3 = jest.fn(async () => true)
    await run(yes, { confirm: confirm3, yes: true }, '0.1')
    expect(confirm3).not.toHaveBeenCalled()
    expect(yes.executed).toHaveLength(1)
    // -y prints what it would have asked
    expect(printed()).toMatch(/Network: testnet\nFrom: +0x[0-9a-f]{64}\nTo: +0x[0-9a-f]{64}\nSending 0\.1 SUI\nGas: budget /)
  })

  test('a non-max amount is unchanged by the max code (still validated)', async () => {
    const client = fakeClient({ balance: bal(1000000000, 0, 1000000000), node: { ab: 1000000000n } })
    await expect(run(client, {}, 'maxx')).rejects.toThrow('Invalid amount')
  })

  test('max through -t 0x2::sui::SUI is the native max', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n } })
    await ftTransfer({ amount: 'max', receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: '0x2::sui::SUI', client })
    const data = await txDataOf(client.executed[0])
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(3000000000n - G)
  })
})

describe('ftTransfer max (token)', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = (client, extra = {}, amount = 'max') =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client, ...extra })
  const printed = () => log.mock.calls.map(c => c.join(' ')).join('\n')

  test('T2: address balance + all Coins, gas is not taken from the token', async () => {
    const coins = [tcoin(1, 400000, USDC_COIN), tcoin(2, 300000, USDC_COIN)]
    const client = fakeClient({ balance: bal(1200000, 700000, 500000), coins })
    await run(client, {}, 'MAX')
    const data = await txDataOf(client.executed[0])
    const cmds = data.commands
    expect(cmds.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects', 'MoveCall'])
    expect(withdrawnOf(data)).toEqual([500000n])
    expect(u64Of(data, cmds[2].SplitCoins.amounts[0])).toBe(1200000n)
    expect(cmds[4].MoveCall.function).toBe('destroy_zero')
    expect(printed()).toContain('Max: Sending 1.2 USDT = 1200000 base units')
  })

  test('T1: address balance only', async () => {
    const client = fakeClient({ balance: bal(750000, 0, 750000) })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(withdrawnOf(data)).toEqual([750000n])
  })

  test('T3: Coin objects only', async () => {
    const client = fakeClient({ balance: bal(80, 80, 0), coins: [tcoin(1, 50), tcoin(2, 30)] })
    await run(client)
    const data = await txDataOf(client.executed[0])
    expect(u64Of(data, data.commands.find(c => c.SplitCoins).SplitCoins.amounts[0])).toBe(80n)
  })

  test('node without the split: max is refused, nothing is sent', async () => {
    const client = fakeClient({ balance: bal(700000, 0, 0), coins: [tcoin(1, 400000), tcoin(2, 300000)] })
    await expect(run(client)).rejects.toThrow(/did not report[\s\S]*Enter the amount instead of max/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('Coin objects not adding up to the coin balance: max is refused, nothing is sent', async () => {
    const client = fakeClient({ balance: bal(1000000, 500000, 500000), coins: [tcoin(1, 100000)] })
    await expect(run(client)).rejects.toThrow('do not add up')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('zero balance is refused before signing', async () => {
    const client = fakeClient({ balance: bal(0, 0, 0) })
    await expect(run(client)).rejects.toThrow(/Nothing to send|did not report/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('the confirm callback shows the amount; declining sends nothing', async () => {
    const client = fakeClient({ balance: bal(750000, 0, 750000) })
    const confirm = jest.fn(async () => false)
    await expect(run(client, { confirm })).rejects.toThrow('Cancelled')
    expect(confirm.mock.calls[0][0]).toContain('0.75 USDT = 750000 base units')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
})

describe('interactive path and action layer', () => {
  const inquirer = require('inquirer')
  const sui = require('../sui')
  const { action } = require('../index')
  let warn
  let errorLog
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    process.exitCode = undefined
  })
  afterEach(() => {
    jest.restoreAllMocks()
    process.exitCode = undefined
  })
  const base = { receiver: RECEIVER, privateKey: KEY, network: 'testnet' }

  test('typing max at the amount prompt is accepted by the question validator', async () => {
    const spy = jest.spyOn(inquirer, 'prompt').mockImplementation(async questions => {
      const q = questions.find(x => x.name === 'amount')
      expect(q.validate('max')).toBe(true)
      expect(q.validate(' MAX ')).toBe(true)
      expect(q.validate('1.5')).toBe(true)
      expect(q.validate('nope')).toEqual(expect.stringContaining('must be a number'))
      return { amount: 'max' }
    })
    const res = await cliPrompt({ blockchain: 'sui', ...base, yes: true, ftoken: 'x' })
    expect(res.amount).toBe('max')
    expect(spy).toHaveBeenCalled()
  })

  test.each(['solana', 'near', 'aptos', 'ton'])('typing max at the amount prompt is refused on %s', async chain => {
    jest.spyOn(inquirer, 'prompt').mockImplementation(async () => ({ amount: 'max' }))
    await expect(cliPrompt({ blockchain: chain, ...base, sender: 's', yes: true, ftoken: 'x' })).rejects.toThrow(MAX_ONLY_SUI)
  })

  test('action: -y does not inject confirm', async () => {
    const t = jest.spyOn(sui, 'transfer').mockResolvedValue(undefined)
    await action('sui', undefined, RECEIVER, 'max', { privateKey: KEY, network: 'testnet', yes: true, ftoken: undefined })
    expect(t).toHaveBeenCalledTimes(1)
    expect(t.mock.calls[0][0].confirm).toBeUndefined()
    expect(process.exitCode).toBeUndefined()
  })

  test('action: without -y a max transfer gets a confirm that asks inquirer', async () => {
    // Sui has no first confirmation: the questions, then the one before signing
    const answers = [{}, { ok: false }]
    const prompts = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => answers.shift())
    const t = jest.spyOn(sui, 'transfer').mockImplementation(async config => {
      expect(await config.confirm('Max: sending 1 SUI = 1000000000 MIST')).toBe(false)
    })
    await action('sui', undefined, RECEIVER, 'MAX', { privateKey: KEY, network: 'testnet', ftoken: undefined })
    expect(t.mock.calls[0][0].confirm).toEqual(expect.any(Function))
    expect(prompts).toHaveBeenCalledTimes(2)
    expect(prompts.mock.calls[1][0][0].message).toContain('Max: sending 1 SUI = 1000000000 MIST')
  })

  test('action: a fixed amount gets confirm without -y, not with -y (X1-003)', async () => {
    jest.spyOn(inquirer, 'prompt').mockImplementation(async () => ({ ok: true }))
    const t = jest.spyOn(sui, 'transfer').mockResolvedValue(undefined)
    await action('sui', undefined, RECEIVER, '1', { privateKey: KEY, network: 'testnet', ftoken: undefined })
    expect(typeof t.mock.calls[0][0].confirm).toBe('function')
    await action('sui', undefined, RECEIVER, '1', { privateKey: KEY, network: 'testnet', ftoken: undefined, yes: true })
    expect(t.mock.calls[1][0].confirm).toBeUndefined()
  })

  test('action: a failed or cancelled transfer sets a non-zero exit code', async () => {
    jest.spyOn(sui, 'transfer').mockRejectedValue(new Error('Cancelled, nothing was sent.'))
    await action('sui', undefined, RECEIVER, 'max', { privateKey: KEY, network: 'testnet', yes: true })
    expect(process.exitCode).toBe(1)
  })

  test('action: max on another chain fails with exit code 1 and never reaches the chain', async () => {
    const solana = require('../solana')
    const t = jest.spyOn(solana, 'transfer').mockResolvedValue(undefined)
    await action('solana', undefined, 'r', 'max', { privateKey: KEY, network: 'testnet', yes: true })
    expect(t).not.toHaveBeenCalled()
    expect(errorLog).toHaveBeenCalledWith(MAX_ONLY_SUI)
    expect(process.exitCode).toBe(1)
  })

  test('declining the first confirmation exits non-zero (other chains)', async () => {
    jest.spyOn(inquirer, 'prompt').mockImplementation(async () => ({ ok: false }))
    const exit = jest.spyOn(process, 'exit').mockImplementation(code => { throw new Error(`exit ${code}`) })
    await expect(cliPrompt({ blockchain: 'solana', ...base, amount: '1', ftoken: 'x' })).rejects.toThrow('exit 1')
    expect(exit).toHaveBeenCalledWith(1)
    warn.mockRestore()
  })

  test('Sui has no first confirmation: it asks once, before signing', async () => {
    const prompts = jest.spyOn(inquirer, 'prompt').mockImplementation(async () => ({ ok: false }))
    const result = await cliPrompt({ blockchain: 'sui', ...base, amount: '1', ftoken: 'x' })
    expect(result.blockchain).toBe('sui')
    expect(prompts.mock.calls.some(c => String(c[0][0]?.message).includes('Please confirm'))).toBe(false)
    warn.mockRestore()
  })
})

// ---------------------------------------------------------------------------
// Security audit fixes: the token path signs only what it has verified
// ---------------------------------------------------------------------------
const UNLISTED = `0x${'12'.repeat(32)}::tok::TOK`
const UNLISTED_COIN = `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<${UNLISTED}>`
const ucoin = (n, balance) => coin(n, balance, UNLISTED_COIN)

describe('ftTransfer verifies what it signs (M-001, X1-002, X1-005)', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = (client, extra = {}, amount = '0.4') =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client, ...extra })
  const refused = async (node, message, balance = bal(1000000, 0, 1000000), coins = []) => {
    const client = fakeClient({ balance, coins, node: { ab: 1000000000000n, ...node } })
    await expect(run(client)).rejects.toThrow(message)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  }

  test('the bytes that are signed are the ones that were verified (Uint8Array)', async () => {
    const client = fakeClient({ balance: bal(1000000, 0, 1000000) })
    await run(client)
    expect(client.executed[0]).toBeInstanceOf(Uint8Array)
  })
  test('gas from the address balance and gas from SUI Coin objects both pass', async () => {
    const a = fakeClient({ balance: bal(1000000, 0, 1000000), node: { ab: 1000000000000n } })
    await run(a)
    expect((await txDataOf(a.executed[0])).gasData.payment).toEqual([])
    const b = fakeClient({ balance: bal(1000000, 0, 1000000), node: { ab: 0n, spareCoins: 2 } })
    await run(b)
    expect((await txDataOf(b.executed[0])).gasData.payment).toHaveLength(2)
  })
  test('M-001: a budget above the hard cap is refused before signing', async () => {
    await refused({ budget: 100000001n }, 'gas budget')
  })
  test('M-001: a budget above the cap plus the allowance for the gas Coins is refused', async () => {
    await refused({ ab: 0n, spareCoins: 2, budget: 101000001n }, 'gas budget')
  })
  test('M-001: a gas price above the cap is refused before signing', async () => {
    await refused({ price: '100001' }, 'gas price')
  })
  test('M-001: a zero price is refused', async () => {
    await refused({ price: '0' }, 'gas price')
  })
  test('M-001: more than 256 gas objects are refused', async () => {
    await refused({ ab: 0n, spareCoins: 257 }, /too many gas payment objects|gas budget/)
  })
  test('M-001: a gas payment object that is also an input is refused', async () => {
    const c = tcoin(1, 1000000)
    const tamper = d => { d.gasData.payment = [{ objectId: c.objectId, version: '1', digest: '11111111111111111111111111111111' }] }
    await refused({ tamper }, 'also used as an input', bal(1000000, 1000000, 0), [c])
  })
  test('M-001: gas data with another sender / gas owner is refused', async () => {
    await refused({ tamper: d => { d.sender = `0x${'ef'.repeat(32)}` } }, 'sender or gas owner')
    await refused({ tamper: d => { d.gasData.owner = `0x${'ef'.repeat(32)}` } }, 'sender or gas owner')
  })
  test('X1-005: a gas owner of null is refused', async () => {
    await refused({ tamper: d => { d.gasData.owner = null } }, 'sender or gas owner')
  })
  test.each([
    ['an expiration of many epochs', { $kind: 'ValidDuring', ValidDuring: { ...VALID_DURING.ValidDuring, minEpoch: '1', maxEpoch: '900' } }],
    ['an epoch expiration', { $kind: 'Epoch', Epoch: '5' }],
  ])('X1-005: %s is refused', async (_n, exp) => {
    await refused({ tamper: d => { d.expiration = exp } }, 'expiration')
  })
  test.each([
    ['no expiration', null],
    ['None', { $kind: 'None', None: true }],
  ])('X1-002 (third audit): %s is refused when the address balance pays gas', async (_n, exp) => {
    await refused({ tamper: d => { d.expiration = exp } }, 'no ValidDuring expiration')
  })
  test('X1-005: a one epoch window is accepted', async () => {
    const exp = { $kind: 'ValidDuring', ValidDuring: { ...VALID_DURING.ValidDuring, minEpoch: '1306', maxEpoch: '1307' } }
    const client = fakeClient({ balance: bal(1000000, 0, 1000000), node: { ab: 1000000000000n, tamper: d => { d.expiration = exp } } })
    await run(client)
    expect(client.executed).toHaveLength(1)
  })
  test('X1-005: an input no command uses is refused', async () => {
    await refused({ tamper: d => { d.inputs.push({ $kind: 'Pure', Pure: { bytes: Buffer.alloc(8).toString('base64') } }) } }, 'not used by any command')
  })
  test('X1-005: an input of another kind (shared object) is refused', async () => {
    await refused({ tamper: d => { d.inputs.push({ $kind: 'Object', Object: { $kind: 'SharedObject', SharedObject: { objectId: '0x6', initialSharedVersion: '1', mutable: true } } }) } }, 'unexpected kind of input')
  })
  test('a tampered receiver is refused', async () => {
    await refused({ tamper: d => {
      const t = d.commands.find(c => c.TransferObjects)
      d.inputs[t.TransferObjects.address.Input] = { $kind: 'Pure', Pure: { bytes: Buffer.from('ef'.repeat(32), 'hex').toString('base64') } }
    } }, 'receiver')
  })
  test('an extra command is refused', async () => {
    await refused({ tamper: d => { d.commands.push(JSON.parse(JSON.stringify(d.commands[d.commands.length - 1]))) } }, /unexpected|extra/)
  })
  test('a tampered split amount (T3) is refused', async () => {
    const c = tcoin(1, 1000000)
    await refused({ tamper: d => {
      const sp = d.commands.find(x => x.SplitCoins)
      d.inputs[sp.SplitCoins.amounts[0].Input] = { $kind: 'Pure', Pure: { bytes: (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(900000n); return b.toString('base64') })() } }
    } }, 'split amount', bal(1000000, 1000000, 0), [c])
  })

  test('X1-002: a Coin of another token in listCoins is refused before anything is built', async () => {
    const usdc = coin(7, 1000000, USDC_COIN)
    const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [usdc] })
    await expect(run(client)).rejects.toThrow(/not a Coin<.*usdt::USDT>/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('X1-002: one foreign Coin among right ones is refused', async () => {
    const client = fakeClient({ balance: bal(1500000, 1500000, 0), coins: [tcoin(1, 1000000), coin(7, 500000, USDC_COIN)] })
    await expect(run(client)).rejects.toThrow('not a Coin<')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('X1-002: a Coin<SUI> or a garbage type is refused', async () => {
    for (const type of [SUI_COIN, 'not a type', '']) {
      const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [coin(7, 1000000, type)] })
      // eslint-disable-next-line no-await-in-loop
      await expect(run(client)).rejects.toThrow('not a Coin<')
    }
  })
  test('X1-002: the short 0x2 spelling of the right type is accepted', async () => {
    const short = `0x2::coin::Coin<${USDT}>`
    const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [coin(1, 1000000, short)] })
    await run(client)
    expect(client.executed).toHaveLength(1)
  })

  describe('verifyTokenTransfer', () => {
    const OWNER = `0x${'cd'.repeat(32)}`
    const OTHER = `0x${'ef'.repeat(32)}`
    const sdkPromise = loadSdk()
    const tcoins = [tcoin(1, 400), tcoin(2, 300)]
    const plans = {
      t1: planTokenFunding({ amount: 100n, addressBalance: 150n, coins: [] }),
      t2: planTokenFunding({ amount: 500n, addressBalance: 120n, coins: tcoins }),
      t3: planTokenFunding({ amount: 500n, addressBalance: 0n, coins: tcoins }),
      t3zero: planTokenFunding({ amount: 700n, addressBalance: 0n, coins: tcoins }),
    }
    const amounts = { t1: 100n, t2: 500n, t3: 500n, t3zero: 700n }
    const built = async key => {
      const { Transaction } = await sdkPromise
      const tx = new Transaction()
      tx.setSender(OWNER)
      buildTokenTransfer(tx, { plan: plans[key], amount: amounts[key], receiver: RECEIVER, ftoken: USDT })
      const data = JSON.parse(JSON.stringify(tx.getData()))
      data.gasData = { payment: [{ objectId: `0x${'aa'.repeat(32)}`, version: '1', digest: 'x' }], budget: '3000000', price: '1000', owner: OWNER }
      return data
    }
    const opts = async key => ({
      plan: plans[key],
amount: amounts[key],
receiver: RECEIVER,
owner: OWNER,
ftoken: USDT,
      normalizeStructTag: (await sdkPromise).normalizeStructTag,
    })
    test.each(['t1', 't2', 't3', 't3zero'])('%s as built passes', async key => {
      const data = await built(key)
      const o = await opts(key)
      expect(() => verifyTokenTransfer(data, o)).not.toThrow()
    })
    const cases = [
      ['t1', 'withdrawal + 1', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64 = '101' }, 'withdrawal'],
      ['t2', 'withdrawal - 1', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64 = '119' }, 'withdrawal'],
      ['t1', 'a withdrawal of SUI instead of the token', d => { d.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.typeArg.Balance = TOKEN }, 'not the token'],
      ['t1', 'a redeem of another type', d => { d.commands[0].MoveCall.typeArguments = [`0x${'12'.repeat(32)}::tok::TOK`] }, 'T1 commands'],
      ['t3', 'a Coin input that is not planned', d => {
        d.inputs.push({ $kind: 'Object', Object: { $kind: 'ImmOrOwnedObject', ImmOrOwnedObject: { objectId: coin(9, 1).objectId, version: '1', digest: 'x' } } })
        d.commands.find(c => c.MergeCoins).MergeCoins.sources.push({ $kind: 'Input', Input: d.inputs.length - 1, type: 'object' })
      }, 'object inputs'],
      ['t3', 'a missing merge source', d => { d.commands.find(c => c.MergeCoins).MergeCoins.sources.pop() }, /merge sources|not used/],
      ['t3', 'another receiver', d => { d.inputs[d.commands.find(c => c.TransferObjects).TransferObjects.address.Input] = { $kind: 'Pure', Pure: { bytes: Buffer.from(OTHER.slice(2), 'hex').toString('base64') } } }, 'receiver'],
      ['t3', 'a missing split', d => { d.commands.splice(d.commands.findIndex(c => c.SplitCoins), 1) }, /split|transfer/],
      ['t3', 'an extra command', d => { d.commands.push(JSON.parse(JSON.stringify(d.commands[d.commands.length - 1]))) }, /unexpected|extra/],
      ['t3zero', 'a missing destroy_zero', d => { d.commands.pop() }, 'destroy_zero'],
      ['t3zero', 'a destroy_zero of the wrong type', d => { d.commands[d.commands.length - 1].MoveCall.typeArguments = [TOKEN] }, 'destroy_zero'],
      ['t3', 'a GasCoin reference', d => { d.commands.find(c => c.MergeCoins).MergeCoins.sources.push({ $kind: 'GasCoin', GasCoin: true }) }, 'gas coin'],
      ['t3', 'a budget above the cap + allowance', d => { d.gasData.budget = '100100001' }, 'gas budget'],
      ['t3', 'a price above the cap', d => { d.gasData.price = '100001' }, 'gas price'],
      ['t3', 'owner null', d => { d.gasData.owner = null }, 'gas owner'],
    ]
    test.each(cases)('%s: refuses %s', async (key, _n, mutate, message) => {
      const data = await built(key)
      mutate(data)
      const o = await opts(key)
      expect(() => verifyTokenTransfer(data, o)).toThrow(message)
    })
    test('a planned Coin of another type is refused even without a redeem (T3)', async () => {
      const data = await built('t3')
      const plan = { ...plans.t3, coins: [coin(1, 400, USDC_COIN), plans.t3.coins[1]] }
      const o = await opts('t3')
      expect(() => verifyTokenTransfer(data, { ...o, plan })).toThrow('not a Coin<token>')
    })
  })
})

describe('X1-003: token decimals come from the node', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const run = (client, extra = {}, { amount = '1', ftoken = UNLISTED } = {}) =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken, client, ...extra })
  const mk = (decimals, listed = false) => fakeClient({
    balance: bal(5000000000000, 5000000000000, 0),
    coins: [listed ? tcoin(1, 5000000000000) : ucoin(1, 5000000000000)],
    decimals,
    symbol: 'TOK',
  })
  const amountOf = async client => {
    const data = await txDataOf(client.executed[0])
    return u64Of(data, data.commands.find(c => c.SplitCoins).SplitCoins.amounts[0])
  }

  test('-y with a token nobody vouches for is refused', async () => {
    const client = mk(6)
    await expect(run(client, { yes: true })).rejects.toThrow(/Refusing to send[\s\S]*--decimals 6/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('-y --decimals N equal to the node: sent', async () => {
    const client = mk(6)
    await run(client, { yes: true, decimals: '6' })
    expect(await amountOf(client)).toBe(1000000n)
  })
  test('--decimals different from the node (a lying node) is refused, with or without -y', async () => {
    for (const extra of [{ yes: true, decimals: 6 }, { decimals: '6', confirm: async () => true }]) {
      const client = mk(12)
      // eslint-disable-next-line no-await-in-loop
      await expect(run(client, extra)).rejects.toThrow(/reports 12 decimals[\s\S]*--decimals 6/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    }
  })
  test('a listed token with the right decimals is sent with -y and no flag', async () => {
    const client = mk(6, true)
    await run(client, { yes: true }, { ftoken: USDT })
    expect(await amountOf(client)).toBe(1000000n)
  })
  test('a listed token whose decimals the node changes is refused, even with a confirm', async () => {
    const client = mk(12, true)
    await expect(run(client, { yes: true }, { ftoken: USDT })).rejects.toThrow(/reports 12 decimals for USDT but it has 6/)
    await expect(run(client, { confirm: async () => true }, { ftoken: USDT })).rejects.toThrow(/reports 12 decimals/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('--decimals that is wrong for a listed token is refused', async () => {
    const client = mk(6, true)
    await expect(run(client, { yes: true, decimals: 9 }, { ftoken: USDT })).rejects.toThrow(/reports 6 decimals/)
  })
  test('without -y the amount, base units, decimals, symbol and coin type are confirmed first', async () => {
    const client = mk(6)
    const confirm = jest.fn(async message => {
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
      expect(message).toContain('Sending 1 TOK = 1000000 base units (decimals = 6')
      expect(message).toContain(UNLISTED)
      expect(message).toContain('come from the node')
      return true
    })
    await run(client, { confirm })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(await amountOf(client)).toBe(1000000n)
  })
  test('declining the decimals confirmation sends nothing', async () => {
    const client = mk(6)
    await expect(run(client, { confirm: async () => false })).rejects.toThrow('Cancelled')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('neither -y nor a confirm callback (library use) is refused', async () => {
    const client = mk(6)
    await expect(run(client)).rejects.toThrow('Refusing to send')
  })
  test('a node that inflates decimals 6 -> 12 is caught by --decimals 6 before any amount is built', async () => {
    const client = mk(12)
    await expect(run(client, { yes: true, decimals: 6 })).rejects.toThrow('nothing was sent')
    expect(client.getBalance).toHaveBeenCalled()
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('max does not depend on the decimals, so it only needs the usual confirmation', async () => {
    const client = mk(6)
    await run(client, { yes: true }, { amount: 'max' })
    expect(await amountOf(client)).toBe(5000000000000n)
  })
  test.each(['abc', '1.5', '-1', '39'])('an invalid --decimals %s is refused', async d => {
    await expect(run(mk(6), { yes: true, decimals: d })).rejects.toThrow('Invalid --decimals')
  })
  test('the built in list has USDC / USDT with their decimals', () => {
    expect(KNOWN_TOKEN_DECIMALS.length).toBeGreaterThanOrEqual(4)
    expect(KNOWN_TOKEN_DECIMALS.every(t => t.decimals === 6 && /^0x[0-9a-f]{64}::/.test(t.coinType))).toBe(true)
  })
  test('checkNodeDecimals returns flag / list / null', async () => {
    const { normalizeStructTag } = await loadSdk()
    expect(checkNodeDecimals({ ftoken: UNLISTED, network: 'testnet', nodeDecimals: 6, normalizeStructTag })).toBeNull()
    expect(checkNodeDecimals({ ftoken: UNLISTED, network: 'testnet', nodeDecimals: 6, userDecimals: '6', normalizeStructTag })).toBe('flag')
    expect(checkNodeDecimals({ ftoken: USDT, network: 'testnet', nodeDecimals: 6, normalizeStructTag })).toBe('list')
    // an entry only counts on its own network
    expect(checkNodeDecimals({ ftoken: USDT, network: 'mainnet', nodeDecimals: 6, normalizeStructTag })).toBeNull()
    const mainnetUsdc = KNOWN_TOKEN_DECIMALS.find(t => t.network === 'mainnet' && t.symbol === 'USDC').coinType
    expect(checkNodeDecimals({ ftoken: mainnetUsdc, network: 'mainnet', nodeDecimals: 6, normalizeStructTag })).toBe('list')
    expect(checkNodeDecimals({ ftoken: mainnetUsdc, network: 'testnet', nodeDecimals: 6, normalizeStructTag })).toBeNull()
    expect(() => checkNodeDecimals({ ftoken: mainnetUsdc, network: 'mainnet', nodeDecimals: 12, normalizeStructTag })).toThrow('has 6')
  })
})

describe('X1-004 / M-002: gas coin path price and the receipt digest', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const sui = (client, amount = '1') =>
    transfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, client })
  const gasCoinClient = node => fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, ...node } })

  test('X1-004: the gas coin path refuses a price above the cap', async () => {
    const client = gasCoinClient({ price: '100001' })
    await expect(sui(client)).rejects.toThrow(/implausible gas price/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test('X1-004: the gas coin path refuses a zero price', async () => {
    const client = gasCoinClient({ price: '0' })
    await expect(sui(client)).rejects.toThrow(/implausible gas price/)
  })
  test('X1-004: the budget allowance follows the real number of gas Coins (1000 units x price each beyond the first)', async () => {
    const ok = gasCoinClient({ gasCoins: 3, gasCoinBudget: 102000000n })
    await sui(ok)
    const bad = gasCoinClient({ gasCoins: 3, gasCoinBudget: 102000001n })
    await expect(sui(bad)).rejects.toThrow(/at most 102000000 expected for 3 gas Coin/)
    expect(bad.signAndExecuteTransaction).not.toHaveBeenCalled()
  })
  test.each([
    ['an escape sequence', '4HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZX\x1b[2K'],
    ['a newline', '4HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZX\n'],
    ['too short', '4HgUqBDR2bdAUm2C7'],
    ['too long', '4HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZXLL1'],
    ['characters outside Base58 (0, O, I, l)', '0HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZXL'],
    ['not a string', 12345],
  ])('M-002: a digest with %s is refused and no link is printed', async (_n, digest) => {
    const client = fakeClient({
      balance: bal(3000000000, 3000000000, 0),
      coins: [coin(1, 3000000000)],
      node: { ab: 0n },
      execute: () => ({ $kind: 'Transaction', Transaction: { digest } }),
    })
    await expect(sui(client)).rejects.toThrow('malformed transaction digest')
    expect(log.mock.calls.map(c => c.join(' ')).join('\n')).not.toContain('suiscan')
  })
  test('M-002: the token path checks the digest too', async () => {
    const client = fakeClient({
      balance: bal(1000000, 0, 1000000),
      execute: () => ({ $kind: 'Transaction', Transaction: { digest: 'x\x1b[2Kfake' } }),
    })
    await expect(ftTransfer({ amount: '0.4', receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client }))
      .rejects.toThrow('malformed transaction digest')
  })
  test('M-002: a 43 and a 44 character Base58 digest are accepted', async () => {
    for (const digest of ['4HgUqBDR2bdAUm2C7JpsiCH4SW4pJewudjt4QSLreZX', DIGEST_OK]) {
      const client = fakeClient({
        balance: bal(3000000000, 3000000000, 0),
coins: [coin(1, 3000000000)],
node: { ab: 0n },
        execute: () => ({ $kind: 'Transaction', Transaction: { digest } }),
      })
      // eslint-disable-next-line no-await-in-loop
      await sui(client)
      expect(log.mock.calls.map(c => c.join(' ')).join('\n')).toContain(digest)
    }
  })
})

describe('SUI verify: gas owner, expiration, unused inputs (X1-005)', () => {
  const OWNER = `0x${'cd'.repeat(32)}`
  const coins = [coin(1, 400), coin(2, 300)]
  const plan = planSuiFunding({ amount: 500n, addressBalance: 120n, coins, gasBudget: 50n })
  const built = async () => {
    const { Transaction } = await loadSdk()
    const tx = new Transaction()
    tx.setSender(OWNER)
    buildSuiTransfer(tx, { plan, amount: 500n, receiver: RECEIVER })
    const data = JSON.parse(JSON.stringify(tx.getData()))
    data.gasData = { payment: [], budget: '50', price: '1000', owner: OWNER }
    data.expiration = VALID_DURING
    return data
  }
  const o = { plan, amount: 500n, receiver: RECEIVER, owner: OWNER, maxBudget: 50n, maxPrice: 2000n }
  test('owner null, undefined or missing sender is refused', async () => {
    for (const mutate of [d => { d.gasData.owner = null }, d => { delete d.gasData.owner }, d => { d.sender = null }]) {
      // eslint-disable-next-line no-await-in-loop
      const data = await built()
      mutate(data)
      expect(() => verifySuiTransfer(data, o)).toThrow('sender or gas owner')
    }
  })
  test('expiration: a short window on this chain passes; no window, wide windows, other kinds and other chains fail', async () => {
    const TESTNET = SUI_CHAIN_IDS.testnet
    for (const [exp, error] of [
      [null, 'no ValidDuring expiration'],
      [{ $kind: 'None', None: true }, 'no ValidDuring expiration'],
      [{ $kind: 'ValidDuring', ValidDuring: { minEpoch: '10', maxEpoch: '11', chain: TESTNET } }, null],
      [{ $kind: 'Validity', Validity: { minEpoch: '1306', maxEpoch: '1307', chain: TESTNET } }, null],
      [{ $kind: 'ValidDuring', ValidDuring: { minEpoch: '10', maxEpoch: '11', chain: SUI_CHAIN_IDS.mainnet } }, 'another chain'],
      [{ $kind: 'ValidDuring', ValidDuring: { minEpoch: '10', maxEpoch: '11' } }, 'another chain'],
      [{ $kind: 'Validity', Validity: { minEpoch: '1', maxEpoch: '1307', chain: TESTNET } }, 'expiration'],
      [{ $kind: 'ValidDuring', ValidDuring: { minEpoch: '10', maxEpoch: '13', chain: TESTNET } }, 'expiration'],
      [{ $kind: 'ValidDuring', ValidDuring: { minEpoch: '11', maxEpoch: '10', chain: TESTNET } }, 'expiration'],
      [{ $kind: 'Epoch', Epoch: '10' }, 'expiration'],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const data = await built()
      data.expiration = exp
      if (error === null) expect(() => verifySuiTransfer(data, o)).not.toThrow()
      else expect(() => verifySuiTransfer(data, o)).toThrow(error)
    }
  })
  test('the chain is checked against the network, not against the node', async () => {
    const data = await built()
    data.expiration = VALID_DURING // testnet
    expect(() => rawVerifySuiTransfer(data, { ...o, network: 'testnet' })).not.toThrow()
    expect(() => rawVerifySuiTransfer(data, { ...o, network: 'mainnet' })).toThrow('another chain than mainnet')
    expect(() => rawVerifySuiTransfer(data, o)).toThrow('another chain')
  })
  test('an extra Pure input is refused', async () => {
    const data = await built()
    data.inputs.push({ $kind: 'Pure', Pure: { bytes: Buffer.alloc(8).toString('base64') } })
    expect(() => verifySuiTransfer(data, o)).toThrow('not used by any command')
  })
})

describe('review fixes: gas Coin allowance, T3 type check, always confirm', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const suiRun = (client, amount = '1') =>
    transfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, client })
  const tokRun = (client, extra = {}, amount = '0.4') =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client, ...extra })
  const gasCoinClient = node => fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, ...node } })

  describe('X1-004: the node puts every SUI Coin into the payment', () => {
    test('200 Coins at the normal price: the node budget (base + 199 x 600 x 1000) is accepted, SUI gas coin path', async () => {
      const budget = 2988000n + 199n * 600000n
      const client = gasCoinClient({ gasCoins: 200, gasCoinBudget: budget })
      await suiRun(client)
      expect((await txDataOf(client.executed[0])).gasData.payment).toHaveLength(200)
    })
    test('200 Coins at the normal price: accepted on the token path too', async () => {
      const client = fakeClient({ balance: bal(1000000, 0, 1000000), node: { ab: 0n, spareCoins: 200 } })
      await tokRun(client)
      expect((await txDataOf(client.executed[0])).gasData.payment).toHaveLength(200)
    })
    test('256 Coins is the most the node uses and is accepted', async () => {
      const client = gasCoinClient({ gasCoins: 256, gasCoinBudget: 2988000n + 255n * 600000n })
      await suiRun(client)
      expect(client.executed).toHaveLength(1)
    })
    test('a doubled reference price (2000) still lets 200 Coins through', async () => {
      const client = gasCoinClient({ gasCoins: 200, price: '2000', gasCoinBudget: 5976000n + 199n * 1200000n })
      await suiRun(client)
      expect(client.executed).toHaveLength(1)
    })
    test('a price above the cap is still refused with 200 Coins', async () => {
      const client = gasCoinClient({ gasCoins: 200, price: '100001', gasCoinBudget: 2988000n })
      await expect(suiRun(client)).rejects.toThrow(/gas price/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('a total above the cap + allowance (0.1 SUI + 199 x 1000 x price) is refused', async () => {
      const ok = gasCoinClient({ gasCoins: 200, gasCoinBudget: 100000000n + 199n * 1000000n })
      await suiRun(ok)
      const bad = gasCoinClient({ gasCoins: 200, gasCoinBudget: 100000000n + 199n * 1000000n + 1n })
      await expect(suiRun(bad)).rejects.toThrow(/implausible gas budget/)
      expect(bad.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('the allowance is computed with at most 3000 per unit, whatever the (capped) price is', async () => {
      // price 9000 is under the price cap, but the allowance uses 3000: 2 extra Coins = 2 x 1000 x 3000
      const limit = 100000000n + 2n * 1000n * 3000n
      const ok = gasCoinClient({ gasCoins: 3, price: '9000', gasCoinBudget: limit })
      await suiRun(ok)
      const bad = gasCoinClient({ gasCoins: 3, price: '9000', gasCoinBudget: limit + 1n })
      await expect(suiRun(bad)).rejects.toThrow(/implausible gas budget/)
      expect(bad.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('below 3000 the real price is used', async () => {
      const limit = 100000000n + 2n * 1000n * 2500n
      await suiRun(gasCoinClient({ gasCoins: 3, price: '2500', gasCoinBudget: limit }))
      await expect(suiRun(gasCoinClient({ gasCoins: 3, price: '2500', gasCoinBudget: limit + 1n }))).rejects.toThrow(/implausible gas budget/)
    })
    test('a gas owner that is not the sender is refused on the gas coin path', async () => {
      for (const owner of [null, `0x${'ef'.repeat(32)}`]) {
        const client = gasCoinClient({ tamper: d => { d.gasData.owner = owner } })
        // eslint-disable-next-line no-await-in-loop
        await expect(suiRun(client)).rejects.toThrow('sender or gas owner')
        expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
      }
    })
    test('a changed sender is refused on the gas coin path', async () => {
      const client = gasCoinClient({ tamper: d => { d.sender = `0x${'ef'.repeat(32)}`; d.gasData.owner = d.sender } })
      await expect(suiRun(client)).rejects.toThrow('sender or gas owner')
    })
    test('257 Coins, or two reservations, are refused', async () => {
      await expect(suiRun(gasCoinClient({ gasCoins: 257 }))).rejects.toThrow(/implausible gas budget|too many/)
    })

    describe('payment shapes (verifyTokenTransfer)', () => {
      const OWNER = `0x${'cd'.repeat(32)}`
      const plan = planTokenFunding({ amount: 100n, addressBalance: 150n, coins: [] })
      const ref = (n, version = '1') => ({ objectId: `0x${String(n + 1000).padStart(64, '0')}`, version, digest: '11111111111111111111111111111111' })
      const verifyWith = async (payment, budget = '3000000', price = '1000') => {
        const { Transaction, normalizeStructTag } = await loadSdk()
        const tx = new Transaction()
        tx.setSender(OWNER)
        buildTokenTransfer(tx, { plan, amount: 100n, receiver: RECEIVER, ftoken: USDT })
        const data = JSON.parse(JSON.stringify(tx.getData()))
        data.gasData = { payment, budget, price, owner: OWNER }
        if (payment.length === 0) data.expiration = VALID_DURING
        return () => verifyTokenTransfer(data, { plan, amount: 100n, receiver: RECEIVER, owner: OWNER, ftoken: USDT, normalizeStructTag })
      }
      test('256 Coins + 1 reservation (version 0) pass; the reservation is not counted as a Coin', async () => {
        const payment = [ref(0, '0'), ...Array.from({ length: 256 }, (_, n) => ref(n + 1))]
        expect(await verifyWith(payment, String(3000000n + 255n * 1000000n))).not.toThrow()
        // 257 Coins would need one more unit of allowance and is over the Coin limit anyway
        const tooMany = [...payment, ref(999)]
        expect(await verifyWith(tooMany, '3000000')).toThrow('too many gas payment objects')
      })
      test('two reservations are refused', async () => {
        expect(await verifyWith([ref(1, '0'), ref(2, '0')])).toThrow('too many gas payment objects')
      })
      test('the reservation adds no allowance', async () => {
        // 1 Coin + 1 reservation: allowance 0, so only 0.1 SUI is allowed
        expect(await verifyWith([ref(1, '0'), ref(2)], '100000000')).not.toThrow()
        expect(await verifyWith([ref(1, '0'), ref(2)], '100000001')).toThrow('gas budget')
      })
    })
  })

  describe('X1-002: T3 makes the chain check the Coin type (value<T>)', () => {
    test('T3 starts with 0x2::coin::value<token>(primary)', async () => {
      const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [tcoin(1, 600000), tcoin(2, 400000)] })
      await tokRun(client, { yes: true }, '0.7')
      const data = await txDataOf(client.executed[0])
      const first = data.commands[0].MoveCall
      expect([first.package.replace(/^0x0*/, ''), first.module, first.function]).toEqual(['2', 'coin', 'value'])
      expect(first.typeArguments[0]).toContain('usdt::USDT')
      expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'MergeCoins', 'SplitCoins', 'TransferObjects'])
    })
    test('T1 and T2 do not need it (redeem / merge already pin the type)', async () => {
      const client = fakeClient({ balance: bal(1000000, 0, 1000000) })
      await tokRun(client, { yes: true })
      expect((await txDataOf(client.executed[0])).commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    })
    describe('verifyTokenTransfer', () => {
      const OWNER = `0x${'cd'.repeat(32)}`
      const tcoins = [tcoin(1, 400), tcoin(2, 300)]
      const plan = planTokenFunding({ amount: 500n, addressBalance: 0n, coins: tcoins })
      const built = async () => {
        const { Transaction, normalizeStructTag } = await loadSdk()
        const tx = new Transaction()
        tx.setSender(OWNER)
        buildTokenTransfer(tx, { plan, amount: 500n, receiver: RECEIVER, ftoken: USDT })
        const data = JSON.parse(JSON.stringify(tx.getData()))
        data.gasData = { payment: [], budget: '3000000', price: '1000', owner: OWNER }
        data.expiration = VALID_DURING
        return { data, o: { plan, amount: 500n, receiver: RECEIVER, owner: OWNER, ftoken: USDT, normalizeStructTag } }
      }
      test('as built passes', async () => {
        const { data, o } = await built()
        expect(() => verifyTokenTransfer(data, o)).not.toThrow()
      })
      test.each([
        ['the check is missing', d => { d.commands.shift() }],
        ['the check is on another type', d => { d.commands[0].MoveCall.typeArguments = [TOKEN] }],
        ['the check is another function', d => { d.commands[0].MoveCall.function = 'zero' }],
        ['the check is on another package', d => { d.commands[0].MoveCall.package = '0x3' }],
        ['the check has no argument', d => { d.commands[0].MoveCall.arguments = [] }],
        ['the check is on another Coin', d => { d.commands[0].MoveCall.arguments = [d.commands[1].MergeCoins.sources[0]] }],
        ['the check has an extra argument', d => { d.commands[0].MoveCall.arguments.push(d.commands[0].MoveCall.arguments[0]) }],
      ])('refused when %s', async (_n, mutate) => {
        const { data, o } = await built()
        mutate(data)
        expect(() => verifyTokenTransfer(data, o)).toThrow(/value<T>|merge|command|unexpected/)
      })
    })
  })

  describe('X1-003: without -y the user is always asked; a listed token is not an exception', () => {
    test('a listed token with the right decimals is still confirmed, and the line says why it is trusted', async () => {
      const client = fakeClient({ balance: bal(5000000, 0, 5000000) })
      const confirm = jest.fn(async () => true)
      await tokRun(client, { confirm }, '1')
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][0]).toContain('Sending 1 USDT = 1000000 base units (decimals = 6')
      expect(confirm.mock.calls[0][0]).toContain('built in token list')
    })
    test('--decimals is confirmed too, naming the flag', async () => {
      const client = fakeClient({ balance: bal(5000000, 0, 5000000) })
      const confirm = jest.fn(async () => true)
      await tokRun(client, { confirm, decimals: 6 }, '1')
      expect(confirm.mock.calls[0][0]).toContain('--decimals')
    })
    test('declining for a listed token sends nothing', async () => {
      const client = fakeClient({ balance: bal(5000000, 0, 5000000) })
      await expect(tokRun(client, { confirm: async () => false }, '1')).rejects.toThrow('Cancelled')
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('-y never asks', async () => {
      const client = fakeClient({ balance: bal(5000000, 0, 5000000) })
      const confirm = jest.fn(async () => true)
      await tokRun(client, { confirm, yes: true }, '1')
      expect(confirm).not.toHaveBeenCalled()
    })
    test('a mainnet-only entry does not vouch on testnet', async () => {
      const mainnetUsdc = KNOWN_TOKEN_DECIMALS.find(t => t.network === 'mainnet' && t.symbol === 'USDC').coinType
      const coinType = `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<${mainnetUsdc}>`
      const client = fakeClient({ balance: bal(5000000, 5000000, 0), coins: [coin(1, 5000000, coinType)] })
      await expect(ftTransfer({ amount: '1', receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: mainnetUsdc, client, yes: true }))
        .rejects.toThrow('Refusing to send')
    })
  })
})

describe('second audit: X1-001 gas price cap, X1-005, X1-006, M-001', () => {
  let log
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => log.mockRestore())
  const OWNER = `0x${'cd'.repeat(32)}`
  const OTHER = `0x${'ef'.repeat(32)}`
  const suiRun = (client, amount = '1') =>
    transfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, client })
  const tokRun = (client, amount = '0.4') =>
    ftTransfer({ amount, receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client })
  // the three paths: SUI from the address balance, SUI via the gas coin, a token
  const paths = {
    'SUI address balance': (node, referencePrice = '1000') => {
      const client = fakeClient({
        balance: bal(3000000000, 1000000000, 2000000000),
        coins: [coin(1, 1000000000)],
        node: { ab: 2000000000n, ...node },
        referencePrice: referencePrice === null ? undefined : referencePrice,
      })
      return { client, run: () => suiRun(client) }
    },
    'SUI gas coin': (node, referencePrice = '1000') => {
      const client = fakeClient({
        balance: bal(3000000000, 3000000000, 0),
        coins: [coin(1, 3000000000)],
        node: { ab: 0n, ...node },
        referencePrice: referencePrice === null ? undefined : referencePrice,
      })
      return { client, run: () => suiRun(client) }
    },
    token: (node, referencePrice = '1000') => {
      const client = fakeClient({
        balance: bal(1000000, 0, 1000000),
        node: { ab: 1000000000000n, ...node },
        referencePrice: referencePrice === null ? undefined : referencePrice,
      })
      return { client, run: () => tokRun(client) }
    },
  }

  test('the hard cap is 10x today\'s reference price and above the allowance price', () => {
    expect(MAX_SUI_GAS_PRICE).toBe(10000n)
  })

  describe('readMaxGasPrice', () => {
    const readFrom = referenceGasPrice => readMaxGasPrice({ core: { getReferenceGasPrice: async () => ({ referenceGasPrice }) } })
    test('twice the reference price, never above the hard cap', async () => {
      expect(await readFrom('1000')).toBe(2000n)
      expect(await readFrom('5000')).toBe(10000n)
      expect(await readFrom('10000')).toBe(10000n)
    })
    test('unreadable or implausible reference prices fall back to the hard cap', async () => {
      expect(await readMaxGasPrice({})).toBe(10000n)
      expect(await readMaxGasPrice({ core: { getReferenceGasPrice: async () => { throw new Error('down') } } })).toBe(10000n)
      expect(await readFrom('0')).toBe(10000n)
      expect(await readFrom('-5')).toBe(10000n)
      expect(await readFrom('100000')).toBe(10000n)
      expect(await readFrom('abc')).toBe(10000n)
    })
  })

  describe.each(Object.keys(paths))('%s path', name => {
    test('a hostile node with price 100000 is refused before signing', async () => {
      const { client, run } = paths[name]({ price: '100000' }, '100000')
      await expect(run()).rejects.toThrow(/price/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('a node that lies about the reference price is still stopped by the hard cap', async () => {
      const { client, run } = paths[name]({ price: '100000' }, '60000')
      await expect(run()).rejects.toThrow(/price/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('a price above twice the reference price is refused', async () => {
      const { client, run } = paths[name]({ price: '2001' }, '1000')
      await expect(run()).rejects.toThrow(/price/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test('a price within twice the reference price passes', async () => {
      for (const price of ['1000', '2000']) {
        const { client, run } = paths[name]({ price }, '1000')
        // eslint-disable-next-line no-await-in-loop
        await run()
        expect(client.signAndExecuteTransaction).toHaveBeenCalledTimes(1)
      }
    })
    test('without a readable reference price the hard cap alone applies', async () => {
      const ok = paths[name]({ price: '10000' }, null)
      expect(ok.client.core.getReferenceGasPrice).toBeUndefined()
      await ok.run()
      expect(ok.client.signAndExecuteTransaction).toHaveBeenCalledTimes(1)
      const bad = paths[name]({ price: '10001' }, null)
      await expect(bad.run()).rejects.toThrow(/price/)
      expect(bad.client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
  })

  describe('X1-001: the gas is printed before signing', () => {
    test.each(Object.keys(paths))('%s path', async name => {
      const gasLog = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        const { client, run } = paths[name]({})
        client.signAndExecuteTransaction.mockImplementation(async () => {
          // printed before the transaction is signed
          expect(gasLog.mock.calls.flat().join('\n')).toMatch(/Gas: budget \d+(\.\d+)? SUI at \d+ MIST per unit/)
          return { $kind: 'Transaction', Transaction: { digest: DIGEST_OK } }
        })
        await run()
        expect(client.signAndExecuteTransaction).toHaveBeenCalledTimes(1)
      } finally {
        gasLog.mockRestore()
      }
    })
  })

  describe('X1-003: without -y every transfer is confirmed with the gas', () => {
    const runWith = (name, client, opts) =>
      name === 'token'
        ? ftTransfer({ amount: '0.4', receiver: RECEIVER, network: 'testnet', privateKey: KEY, ftoken: USDT, client, ...opts })
        : transfer({ amount: '1', receiver: RECEIVER, network: 'testnet', privateKey: KEY, client, ...opts })
    test.each(Object.keys(paths))('%s path: asked with the gas, declining signs nothing', async name => {
      const ok = paths[name]({})
      const confirm = jest.fn(async () => true)
      await runWith(name, ok.client, { confirm })
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][0]).toMatch(/Gas: budget \d+(\.\d+)? SUI at \d+ MIST per unit/)
      expect(ok.client.signAndExecuteTransaction).toHaveBeenCalledTimes(1)
      const no = paths[name]({})
      await expect(runWith(name, no.client, { confirm: async () => false })).rejects.toThrow('Cancelled')
      expect(no.client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test.each(Object.keys(paths))('%s path: the confirmation is not printed a second time', async name => {
      const quiet = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        const { client } = paths[name]({})
        const confirm = jest.fn(async () => true)
        await runWith(name, client, { confirm })
        expect(confirm.mock.calls[0][0]).toMatch(/^Network: testnet\nFrom: .*\nTo: .*\n/)
        const out = quiet.mock.calls.map(c => c.join(' ')).join('\n')
        expect(out).not.toContain('Gas: budget')
        expect(out).not.toMatch(/base units|^Max:/m)
      } finally {
        quiet.mockRestore()
      }
    })
  })

  describe('X1-002 (third audit): a window for another chain is refused before signing', () => {
    const mainnetWindow = { ...VALID_DURING, ValidDuring: { ...VALID_DURING.ValidDuring, chain: SUI_CHAIN_IDS.mainnet } }
    test.each(Object.keys(paths))('%s path', async name => {
      const { client, run } = paths[name]({ tamper: d => { d.expiration = mainnetWindow } })
      await expect(run()).rejects.toThrow('another chain than testnet')
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
  })

  describe('M-002: the gas coin path checks the expiration too', () => {
    test.each([
      ['an expiration of many epochs', { $kind: 'ValidDuring', ValidDuring: { ...VALID_DURING.ValidDuring, minEpoch: '1', maxEpoch: '900' } }],
      ['an epoch expiration', { $kind: 'Epoch', Epoch: '5' }],
    ])('%s is refused before signing', async (_n, exp) => {
      const { client, run } = paths['SUI gas coin']({ tamper: d => { d.expiration = exp } })
      await expect(run()).rejects.toThrow('unexpected transaction expiration')
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
    test.each([
      ['no expiration', null],
      ['None', { $kind: 'None', None: true }],
      ['a one epoch window', { $kind: 'ValidDuring', ValidDuring: { ...VALID_DURING.ValidDuring, minEpoch: '1306', maxEpoch: '1307' } }],
    ])('%s is accepted', async (_n, exp) => {
      const { client, run } = paths['SUI gas coin']({ tamper: d => { d.expiration = exp } })
      await run()
      expect(client.signAndExecuteTransaction).toHaveBeenCalledTimes(1)
    })
  })

  describe('X1-005: more invisible characters are stripped', () => {
    test.each(['\u061c', '\u180e', '\ufff9', '\ufffa', '\ufffb'])('U+%s is removed', ch => {
      expect(sanitize(`US${ch}DT`)).toBe('USDT')
    })
    test('CJK, Arabic, Cyrillic and ordinary symbols are kept', () => {
      expect(sanitize('稳定币 USDT-测试 ₮ ü')).toBe('稳定币 USDT-测试 ₮ ü')
      expect(sanitize('مرحبا')).toBe('مرحبا')
      expect(sanitize('Монгол')).toBe('Монгол')
      expect(sanitize('👍🏽')).toBe('👍🏽')
    })
    test('no format or default ignorable character survives (whole Unicode range)', () => {
      const left = []
      for (let cp = 0; cp <= 0x10ffff; cp += 1) {
        if (cp < 0xd800 || cp > 0xdfff) {
          const ch = String.fromCodePoint(cp)
          if (/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u.test(ch) && sanitize(`A${ch}B`) !== 'AB') {
            left.push(cp.toString(16))
          }
        }
      }
      expect(left).toEqual([])
    })
    test('a ZWJ emoji degrades to separate emoji (accepted, display only)', () => {
      expect(sanitize('👨\u200d👩')).toBe('👨👩')
    })
  })

  describe('X1-006: T3 relies on coin::value<T> aborting on chain', () => {
    test('a mislabeled Coin is first touched by coin::value<T> on the primary Coin', async () => {
      const { Transaction } = await loadSdk()
      const tcoins = [tcoin(1, 400), tcoin(2, 300)]
      const plan = planTokenFunding({ amount: 500n, addressBalance: 0n, coins: tcoins })
      expect(plan.kind).toBe('T3')
      const tx = new Transaction()
      tx.setSender(OWNER)
      buildTokenTransfer(tx, { plan, amount: 500n, receiver: RECEIVER, ftoken: USDT })
      const data = tx.getData()
      const first = data.commands[0]
      expect(first.$kind).toBe('MoveCall')
      expect(first.MoveCall.module).toBe('coin')
      expect(first.MoveCall.function).toBe('value')
      expect(first.MoveCall.typeArguments).toEqual([USDT])
      expect(first.MoveCall.arguments).toHaveLength(1)
      const input = data.inputs[first.MoveCall.arguments[0].Input]
      expect(input.Object.ImmOrOwnedObject.objectId).toBe(plan.coins[0].objectId)
      // and nothing runs before it
      expect(data.commands.findIndex(c => c.$kind !== 'MoveCall')).toBeGreaterThan(0)
    })
  })

  describe('M-001: the gas coin path checks commands and inputs before signing', () => {
    const AMOUNT = 1000000n
    const builtGas = async () => {
      const { Transaction } = await loadSdk()
      const tx = new Transaction()
      tx.setSender(OWNER)
      const [c] = tx.splitCoins(tx.gas, [tx.pure.u64(AMOUNT)])
      tx.transferObjects([c], RECEIVER)
      const data = JSON.parse(JSON.stringify(tx.getData()))
      data.gasData = { payment: [{ objectId: `0x${'aa'.repeat(32)}`, version: '1', digest: 'x' }], budget: '3000000', price: '1000', owner: OWNER }
      return data
    }
    const o = { owner: OWNER, amount: AMOUNT, receiver: RECEIVER, maxPrice: 2000n }
    test('the expected shape passes', async () => {
      const data = await builtGas()
      expect(() => verifyGasCoinTransfer(data, o)).not.toThrow()
    })
    const cases = [
      ['another receiver', d => { d.inputs[d.commands[1].TransferObjects.address.Input] = { $kind: 'Pure', Pure: { bytes: Buffer.from(OTHER.slice(2), 'hex').toString('base64') } } }, 'receiver'],
      ['a different split amount', d => { d.inputs[d.commands[0].SplitCoins.amounts[0].Input].Pure.bytes = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]).toString('base64') }, 'amount'],
      ['two split amounts', d => { d.commands[0].SplitCoins.amounts.push(d.commands[0].SplitCoins.amounts[0]) }, 'amount'],
      ['a split of an object instead of the gas coin', d => { d.commands[0].SplitCoins.coin = { $kind: 'Input', Input: 0 } }, 'gas coin'],
      ['an extra command', d => { d.commands.push(JSON.parse(JSON.stringify(d.commands[1]))) }, 'commands'],
      ['a missing transfer', d => { d.commands.pop() }, 'commands'],
      ['a transfer of the gas coin itself', d => { d.commands[1].TransferObjects.objects = [{ $kind: 'GasCoin', GasCoin: true }] }, 'transfer'],
      ['two objects in the transfer', d => { d.commands[1].TransferObjects.objects.push(d.commands[1].TransferObjects.objects[0]) }, 'transfer'],
      ['an extra Pure input', d => { d.inputs.push({ $kind: 'Pure', Pure: { bytes: Buffer.alloc(8).toString('base64') } }) }, 'inputs'],
      ['an object input', d => { d.inputs.push({ $kind: 'Object', Object: { $kind: 'ImmOrOwnedObject', ImmOrOwnedObject: { objectId: coin(9, 1).objectId, version: '1', digest: 'x' } } }) }, 'inputs'],
      ['another sender', d => { d.sender = OTHER; d.gasData.owner = OTHER }, 'sender'],
      ['another gas owner', d => { d.gasData.owner = OTHER }, 'gas owner'],
      ['a price above the cap', d => { d.gasData.price = '2001' }, 'gas price'],
    ]
    test.each(cases)('refuses %s', async (_n, mutate, message) => {
      const data = await builtGas()
      mutate(data)
      expect(() => verifyGasCoinTransfer(data, o)).toThrow(message)
    })
    test('a node that rewrites the commands is refused before signing (end to end)', async () => {
      const client = fakeClient({
        balance: bal(3000000000, 3000000000, 0),
        coins: [coin(1, 3000000000)],
        node: {
          ab: 0n,
          tamper: d => {
            d.inputs[d.commands[1].TransferObjects.address.Input] = { $kind: 'Pure', Pure: { bytes: Buffer.from(OTHER.slice(2), 'hex').toString('base64') } }
          },
        },
      })
      // tamper only fires when no withdrawal input exists, i.e. on this path
      await expect(suiRun(client)).rejects.toThrow(/receiver/)
      expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
    })
  })
})
