/**
 * @jest-environment node
 *
 * Offline tests for address-balance (SIP-58) funding in the Sui CLI.
 * Nothing here touches the network.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'

import {
  toBaseUnits,
  sanitize,
  handleException,
  planTokenFunding,
  buildTokenTransfer,
  planSuiFunding,
  buildSuiTransfer,
  verifySuiTransfer,
  selectCoins,
  withGasHint,
  parseGasBudget,
  normalizeFunds,
  loadSdk,
  transfer,
  ftTransfer,
} from '../sui'

const RECEIVER =
  '0x7921a7993ed2b9ed37359cb11e74af7e9422ffb2b2b580dc07e840c5578f3924'
const TOKEN = '0x2::sui::SUI'
const USDT =
  '0xaeb43b38a849ca57db490eea40d0d62ec76e57e9d0abbef83a688a257048969d::usdt::USDT'

const SUI_COIN = '0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI>'
const USDC_COIN = '0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC>'
// `type` is what listCoins reports; the token tests ignore it.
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
    expect(kinds(data)).toEqual(['MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(withdrawals(data)).toHaveLength(0)
  })

  test('T3 with a single sufficient coin needs no merge', async () => {
    const plan = planTokenFunding({
      amount: 10n,
      addressBalance: 0n,
      coins: [coin(1, 50)],
    })
    const data = await build({ plan, amount: 10n })
    expect(kinds(data)).toEqual(['SplitCoins', 'TransferObjects'])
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
    chain: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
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
}) => {
  const executed = []
  return {
    executed,
    core: { resolveTransactionPlugin: fakeNode(node ?? { ab: 0n }) },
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
      return { $kind: 'Transaction', Transaction: { digest: 'DIGEST' } }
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
    const data = client.executed[0].getData()
    expect(data.commands.map(c => c.$kind)).toEqual(['MoveCall', 'TransferObjects'])
    expect(data.inputs.find(i => i.FundsWithdrawal).FundsWithdrawal.reservation.MaxAmountU64).toBe('400000')
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
    expect(printed()).toContain('address balance 1')
  })

  test('T2: merges the redeemed balance into the largest Coin and splits the amount', async () => {
    const coins = [coin(1, 400000), coin(2, 300000)]
    const client = fakeClient({ balance: bal(1200000, 700000, 500000), coins })
    await run(client, '1')
    const data = client.executed[0].getData()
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
    const coins = [coin(1, 500000)]
    const client = fakeClient({ balance: bal(1000000, 500000, 500000), coins })
    await run(client, '1')
    const cmds = client.executed[0].getData().commands
    const last = cmds[cmds.length - 1]
    expect(last.MoveCall.function).toBe('destroy_zero')
    expect(last.MoveCall.typeArguments).toEqual([USDT])
  })

  test('T3: Coin only keeps the original merge/split path', async () => {
    const client = fakeClient({
      balance: bal(80, 80, 0),
      coins: [coin(1, 50), coin(2, 30)],
      decimals: 0,
    })
    await run(client, '60')
    const data = client.executed[0].getData()
    expect(data.commands.map(c => c.$kind)).toEqual(['MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(u64Of(data, data.commands[1].SplitCoins.amounts[0])).toBe(60n)
  })

  test('node without the split falls back to the Coin objects (T3) and says so', async () => {
    const client = fakeClient({
      balance: bal(700000, 0, 0), // SDK default when the fields are absent
      coins: [coin(1, 400000), coin(2, 300000)],
    })
    await run(client, '0.6')
    const data = client.executed[0].getData()
    expect(data.commands.map(c => c.$kind)).toEqual(['MergeCoins', 'SplitCoins', 'TransferObjects'])
    expect(data.inputs.some(i => i.FundsWithdrawal)).toBe(false)
    expect(printed()).toContain('did not report')
  })

  test('refuses when the node data is inconsistent although the split is reported', async () => {
    const client = fakeClient({
      balance: bal(500000, 500000, 0),
      coins: [coin(1, 100000)],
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
    buildSuiTransfer(tx, { plan, amount, receiver: RECEIVER })
    const data = tx.getData()
    data.gasData.payment = []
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
    data.gasData = { payment: [], budget: '50', price: '1000', owner: null }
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
    ['n1', 'payment undefined', d => { d.gasData.payment = undefined }, 'Coin objects to pay gas'],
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
    ['n2', 'an unplanned Coin input', d => { d.inputs.push({ $kind: 'Object', Object: { $kind: 'ImmOrOwnedObject', ImmOrOwnedObject: { objectId: coin(9, 1).objectId, version: '1', digest: 'x' } } }) }, 'object inputs'],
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
    data.gasData = { payment: [], budget: '3000000', price: '1000', owner: null }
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
    data.gasData = { payment: [], budget: '3000000', price: '1000', owner: null }
    expect(() => verifySuiTransfer(data, { plan, amount: 1000000000n, receiver: RECEIVER, owner, maxBudget: 3000000n, maxPrice: 2000n }))
      .toThrow('not a Coin<SUI>')
  })

  test('V-101: listCoins(SUI) returning a non-SUI Coin is refused before anything is built', async () => {
    const client = fakeClient({ balance: bal(5003000000n, 5000000000, 3000000), coins: [coin(7, 5000000000, USDC_COIN)], node: { ab: 3000000n } })
    await expect(run(client, '1')).rejects.toThrow('not a Coin<SUI>')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('O-102: gas coin path refuses an inflated gas budget before signing', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, gasCoinBudget: 100600001n } })
    await expect(run(client, '1')).rejects.toThrow(/implausible gas budget \(100600001 MIST, at most 100600000/)
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('O-102: gas coin path accepts the cap plus the loading allowance per gas object', async () => {
    const client = fakeClient({ balance: bal(3000000000, 3000000000, 0), coins: [coin(1, 3000000000)], node: { ab: 0n, gasCoins: 256, gasCoinBudget: 100000000n + 256n * 600000n } })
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
    const client = fakeClient({ balance: bal(1000000, 1000000, 0), coins: [coin(1, 1000000)], symbol: evil })
    await run(client)
    // eslint-disable-next-line no-control-regex
    expect(out()).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
    expect(out()).toContain('USDT')
  })

  test('also in error messages', async () => {
    const evil = 'X\x1b[31m'
    const client = fakeClient({ balance: bal(10, 10, 0), coins: [coin(1, 10)], symbol: evil })
    await expect(run(client, '5')).rejects.toThrow(/Insufficient X:/)
  })

  test('on-chain failure reasons are sanitized', async () => {
    const client = fakeClient({
      balance: bal(1000000, 1000000, 0),
      coins: [coin(1, 1000000)],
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
        coins: [coin(1, 5000000000)],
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
