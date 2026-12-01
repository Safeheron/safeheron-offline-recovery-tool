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

const coin = (n, balance) => ({
  objectId: `0x${String(n).padStart(64, '0')}`,
  version: String(100 + n),
  digest: '11111111111111111111111111111111',
  balance: String(balance),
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

const fakeClient = ({
  balance,
  coins = [],
  decimals = 6,
  symbol = 'USDT',
  execute,
}) => {
  const executed = []
  return {
    executed,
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
    const data = client.executed[0].getData()
    expect(data.commands.map(c => c.$kind)).toEqual(['SplitCoins', 'TransferObjects'])
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1000000000n)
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

  test('splits the gas coin by the amount and sends it to the receiver', async () => {
    const client = fakeClient({ balance: bal(3000000000, 1000000000, 2000000000) })
    await run(client, '1.5')
    const data = client.executed[0].getData()
    expect(data.commands[0].SplitCoins.coin.$kind).toBe('GasCoin')
    expect(u64Of(data, data.commands[0].SplitCoins.amounts[0])).toBe(1500000000n)
    expect(addressOf(data, data.commands[1].TransferObjects.address)).toBe(RECEIVER)
    expect(log.mock.calls.map(c => c.join(' ')).join('\n')).toContain('address balance 2')
  })

  test('says so when the node reports no split', async () => {
    const client = fakeClient({ balance: bal(3000000000, 0, 0) })
    await run(client, '1')
    expect(log.mock.calls.map(c => c.join(' ')).join('\n')).toContain('did not report')
  })

  test('rejects an amount above the total', async () => {
    const client = fakeClient({ balance: bal(1000000000, 0, 1000000000) })
    await expect(run(client, '2')).rejects.toThrow('Insufficient SUI')
    expect(client.signAndExecuteTransaction).not.toHaveBeenCalled()
  })

  test('adds the balance split and the node gas budget to a gas selection failure', async () => {
    const client = fakeClient({ balance: bal(2012000, 0, 2012000) })
    client.signAndExecuteTransaction.mockRejectedValue(
      new Error('Unable to perform gas selection due to insufficient SUI balance ... required budget 2988000.')
    )
    await expect(run(client, '0.002')).rejects.toThrow(
      /address balance 0\.002012[\s\S]*gas budget of 0\.002988 SUI/
    )
  })

  test('only adds the balance split when the gas error has no budget', async () => {
    const client = fakeClient({ balance: bal(2012000, 0, 2012000) })
    client.signAndExecuteTransaction.mockRejectedValue(
      new Error('Unable to perform gas selection due to insufficient SUI balance')
    )
    await expect(run(client, '0.002')).rejects.toThrow(/address balance 0\.002012/)
  })

  test('reports an on-chain failure with its digest', async () => {
    const client = fakeClient({
      balance: bal(3000000000, 3000000000, 0),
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
