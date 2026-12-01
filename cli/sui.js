/* eslint-disable no-console */
/* eslint-disable camelcase */

const {
  ed25519_sign,
  ed25519_get_pubkey_hex,
} = require('@safeheron/master-key-derive')
const BigNumber = require('bignumber.js')

const { logReceipt } = require('./utils')
const { validateCustomRpcUrl } = require('./rpc')

const SUI_ADDRESS_LENGTH = 32 // 32 bytes = 64 hex chars
const SUI_DECIMALS = 9
const SUI_COIN_TYPE = '0x2::sui::SUI'
// A single MergeCoins command accepts at most 500 sources.
const MAX_MERGE_SOURCES = 500

// Sui Foundation disabled JSON-RPC on public full nodes in July 2026; the
// full node protocol is now gRPC (served over gRPC-Web on the same host).
const DEFAULT_GRPC_URLS = {
  mainnet: 'https://fullnode.mainnet.sui.io:443',
  testnet: 'https://fullnode.testnet.sui.io:443',
}

/**
 * Make a string that came from the chain or from a node safe to print: ANSI
 * escape sequences, control characters (newlines become spaces), and invisible
 * or bidi-control characters are removed, and the length is capped. A token
 * symbol or a node error could otherwise rewrite what the terminal shows.
 */
const sanitize = (value, maxLength = 64) => {
  const text = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') // CSI sequences
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b[\]P^_X][^\u0007\u001b]*(\u0007|\u001b\\)?/g, '') // OSC/DCS/...
    .replace(/[\n\r\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text
}

/**
 * @mysten/sui v2 is ESM-only while the CLI is CommonJS, so the SDK is loaded
 * lazily via dynamic import. The result is cached after the first call.
 */
let sdkPromise = null
const loadSdk = () => {
  if (!sdkPromise) {
    // The imports are awaited one after another on purpose: firing them
    // concurrently (Promise.all) trips Jest's ESM loader with
    // "request for '../bcs/index.mjs' is not in cache".
    // eslint-plugin-import's resolver does not understand package `exports`
    // subpaths, hence the per-line disables.
    sdkPromise = (async () => {
      // eslint-disable-next-line import/no-unresolved
      const grpc = await import('@mysten/sui/grpc')
      // eslint-disable-next-line import/no-unresolved
      const transactions = await import('@mysten/sui/transactions')
      // eslint-disable-next-line import/no-unresolved
      const cryptography = await import('@mysten/sui/cryptography')
      // eslint-disable-next-line import/no-unresolved
      const ed25519 = await import('@mysten/sui/keypairs/ed25519')
      // eslint-disable-next-line import/no-unresolved
      const utils = await import('@mysten/sui/utils')
      return [grpc, transactions, cryptography, ed25519, utils]
    })().then(([grpc, transactions, cryptography, ed25519, utils]) => {
      class MPCSigner extends cryptography.Signer {
        constructor(privateKey) {
          super()
          const pubHex = ed25519_get_pubkey_hex(privateKey)
          const publicKey = Buffer.from(pubHex, 'hex')
          this.publicKey = new ed25519.Ed25519PublicKey(publicKey)
          this.privateKey = privateKey
        }

        getKeyScheme() {
          return 'ED25519'
        }

        getPublicKey() {
          return this.publicKey
        }

        async sign(bytes) {
          const sigHex = await ed25519_sign(this.privateKey, bytes)
          return Buffer.from(sigHex, 'hex')
        }
      }

      return {
        SuiGrpcClient: grpc.SuiGrpcClient,
        Transaction: transactions.Transaction,
        normalizeStructTag: utils.normalizeStructTag,
        MPCSigner,
      }
    }).catch(err => {
      // Do not cache a failed load so a retry in the same process can succeed.
      sdkPromise = null
      throw err
    })
  }
  return sdkPromise
}

/**
 * Validate a Sui address: must be 0x-prefixed, exactly 64 hex chars (32 bytes).
 * Rejects short addresses to prevent the SDK from silently zero-padding.
 */
function validateSuiAddress(address) {
  if (typeof address !== 'string' || !address.startsWith('0x')) {
    throw new Error(`Invalid Sui address: must start with 0x. Got: ${address}`)
  }
  const hex = address.slice(2)
  if (hex.length !== SUI_ADDRESS_LENGTH * 2) {
    throw new Error(
      `Invalid Sui address: expected ${SUI_ADDRESS_LENGTH * 2} hex chars after 0x, got ${hex.length}. Address: ${address}`
    )
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`Invalid Sui address: contains non-hex characters. Address: ${address}`)
  }
}

const getClient = (SuiGrpcClient, network, rpc) => {
  const baseUrl = validateCustomRpcUrl(rpc) || DEFAULT_GRPC_URLS[network]
  if (!baseUrl) {
    throw new Error(`Unsupported Sui network: ${network}`)
  }
  return new SuiGrpcClient({ network, baseUrl })
}

/**
 * Execute a signed transaction and return its digest, failing loudly if the
 * chain reports an execution error instead of printing a receipt for a
 * transaction that did not do what the user asked.
 */
const executeAndVerify = async (client, tx, signer) => {
  const result = await client.signAndExecuteTransaction({
    transaction: tx,
    signer,
  })
  // v2 returns a discriminated union: { $kind: 'Transaction' } on success,
  // { $kind: 'FailedTransaction' } when the chain executed it but it aborted.
  if (result.$kind === 'FailedTransaction') {
    const failed = result.FailedTransaction
    const reason =
      failed.status?.error?.message || JSON.stringify(failed.status?.error)
    throw new Error(
      `Transaction ${sanitize(failed.digest)} failed on-chain: ${sanitize(reason, 500)}`
    )
  }
  if (result.$kind !== 'Transaction' || !result.Transaction?.digest) {
    throw new Error(
      `Unexpected execution result from node: ${sanitize(JSON.stringify(result), 300)}`
    )
  }
  return result.Transaction.digest
}

/**
 * Convert a user supplied decimal amount to base units, rejecting values that
 * are not positive or that would silently be rounded (e.g. too many decimals).
 */
const toBaseUnits = (amount, decimals) => {
  const shifted = new BigNumber(amount).shiftedBy(decimals)
  if (!shifted.isFinite() || shifted.isLessThanOrEqualTo(0)) {
    throw new Error(`Invalid amount: ${amount}. It must be greater than 0.`)
  }
  if (!shifted.isInteger()) {
    throw new Error(
      `Invalid amount: ${amount} has more than ${decimals} decimal places.`
    )
  }
  return BigInt(shifted.toFixed(0))
}

const formatUnits = (value, decimals) =>
  new BigNumber(value.toString()).shiftedBy(-decimals).toFixed()

/**
 * Balance of one coin type: `coinBalance` is held in Coin objects,
 * `addressBalance` in the SIP-58 address balance, `total` is the sum.
 *
 * A node that predates SIP-58 returns neither field and the SDK fills in "0",
 * so "missing" cannot be told apart from "zero". When the two parts do not add
 * up to the total the split is reported as unknown (`splitKnown: false`).
 */
const normalizeFunds = balance => {
  const total = BigInt(balance.balance)
  const coinBalance = BigInt(balance.coinBalance)
  const addressBalance = BigInt(balance.addressBalance)
  return {
    total,
    coinBalance,
    addressBalance,
    splitKnown: coinBalance + addressBalance === total,
  }
}

const getFunds = async (client, owner, coinType) => {
  const { balance } = await client.getBalance({ owner, coinType })
  return normalizeFunds(balance)
}

const describeFunds = (funds, symbol, decimals) =>
  funds.splitKnown
    ? `${formatUnits(funds.total, decimals)} ${symbol} ` +
      `(coin objects ${formatUnits(funds.coinBalance, decimals)} + ` +
      `address balance ${formatUnits(funds.addressBalance, decimals)})`
    : `${formatUnits(funds.total, decimals)} ${symbol} ` +
      '(the node did not report the coin objects / address balance split)'

/** Pick Coin objects, largest first, until their sum covers `amount`. */
const selectCoins = (coins, amount, alreadyCovered = 0n) => {
  const picked = []
  let sum = alreadyCovered
  for (const coin of coins) {
    if (sum >= amount) break
    picked.push(coin)
    sum += BigInt(coin.balance)
  }
  if (sum < amount) {
    throw new Error('Insufficient balance')
  }
  return picked
}

/**
 * Decide how a token transfer is funded.
 *   T3  address balance is empty: merge/split Coin objects (original behavior)
 *   T1  address balance alone covers the amount: redeem it, no Coin touched
 *   T2  address balance is redeemed in full and topped up with Coin objects
 * `coins` must be sorted by balance, largest first.
 */
const planTokenFunding = ({ amount, addressBalance, coins }) => {
  if (addressBalance >= amount && addressBalance > 0n) {
    return { kind: 'T1', withdraw: amount, coins: [], remainder: 0n }
  }
  const withdraw = addressBalance
  const picked = selectCoins(coins, amount, withdraw)
  const remainder =
    picked.reduce((sum, coin) => sum + BigInt(coin.balance), withdraw) - amount
  return {
    kind: withdraw === 0n ? 'T3' : 'T2',
    withdraw,
    coins: picked,
    remainder,
  }
}

const coinInput = (tx, coin) =>
  tx.objectRef({
    objectId: coin.objectId,
    version: coin.version,
    digest: coin.digest,
  })

/**
 * Add the commands that deliver `amount` of `ftoken` to `receiver`.
 * Gas is left to the node, which pays it from SUI Coin objects and/or the
 * SUI address balance.
 */
const buildTokenTransfer = (tx, { plan, amount, receiver, ftoken }) => {
  const withdrawAsCoin = () => {
    const [redeemed] = tx.moveCall({
      target: '0x2::coin::redeem_funds',
      typeArguments: [ftoken],
      arguments: [tx.withdrawal({ amount: plan.withdraw, type: ftoken })],
    })
    return redeemed
  }

  if (plan.kind === 'T1') {
    tx.transferObjects([withdrawAsCoin()], receiver)
    return
  }

  // T2 / T3: work on a primary Coin object.
  const [first, ...rest] = plan.coins
  const primary = coinInput(tx, first)
  const sources = rest.map(coin => coinInput(tx, coin))
  if (plan.kind === 'T2') {
    sources.push(withdrawAsCoin())
  }
  for (let i = 0; i < sources.length; i += MAX_MERGE_SOURCES) {
    tx.mergeCoins(primary, sources.slice(i, i + MAX_MERGE_SOURCES))
  }
  const [coin] = tx.splitCoins(primary, [tx.pure.u64(amount)])
  tx.transferObjects([coin], receiver)
  if (plan.remainder === 0n) {
    // Nothing is left in the primary Coin: destroy it instead of leaving a
    // zero-value object (and its storage deposit) in the wallet.
    tx.moveCall({
      target: '0x2::coin::destroy_zero',
      typeArguments: [ftoken],
      arguments: [primary],
    })
  }
}

/** Pull the gas budget (MIST) out of a node error such as "... required budget 2988000". */
const parseGasBudget = message => {
  const m = /required\s+budget\D{0,3}(\d+)/i.exec(message || '')
  return m ? BigInt(m[1]) : null
}

/**
 * Add the balance split to gas related errors. When the node reports the gas
 * budget it requires, also say how much can be sent at most.
 */
const withGasHint = (err, funds) => {
  if (!/gas|insufficient/i.test(err?.message || '')) return err
  const budget = parseGasBudget(err.message)
  let hint =
    '| Not enough SUI to cover the amount plus gas. ' +
    `Balance: ${describeFunds(funds, 'SUI', SUI_DECIMALS)}.`
  if (budget !== null) {
    const max = funds.total > budget ? funds.total - budget : 0n
    hint +=
      ` The node requires a gas budget of ${formatUnits(budget, SUI_DECIMALS)} SUI, ${
      max > 0n
        ? `i.e. send at most ${formatUnits(max, SUI_DECIMALS)} SUI.`
        : 'which leaves nothing to send from the balance.'}`
  }
  return new Error(`${sanitize(err.message, 500)} ${hint}`)
}

const isNativeCoinType = (coinType, normalizeStructTag) => {
  try {
    return normalizeStructTag(coinType) === normalizeStructTag(SUI_COIN_TYPE)
  } catch (e) {
    return false // not a valid type tag, let the normal path report it
  }
}

const transfer = async config => {
  const { amount, receiver, network, privateKey, rpc } = config
  validateSuiAddress(receiver)
  const bigIntAmount = toBaseUnits(amount, SUI_DECIMALS)
  const { SuiGrpcClient, Transaction, MPCSigner } = await loadSdk()
  // `config.client` lets the unit tests inject a fake node client.
  const client = config.client || getClient(SuiGrpcClient, network, rpc)
  const signer = new MPCSigner(privateKey)
  // `tx.gas` covers both Coin objects and the address balance: the node adds
  // the address balance to the gas payment when it selects gas.
  const funds = await getFunds(client, signer.toSuiAddress(), SUI_COIN_TYPE)
  console.log(`Balance: ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`)
  if (funds.total < bigIntAmount) {
    throw new Error(
      `Insufficient SUI: need ${amount}, have ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`
    )
  }
  const tx = new Transaction()
  const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(bigIntAmount)])
  tx.transferObjects([coin], receiver)
  let digest
  try {
    digest = await executeAndVerify(client, tx, signer)
  } catch (err) {
    throw withGasHint(err, funds)
  }
  const explorer = `https://suiscan.xyz/${network}/tx/${digest}`
  logReceipt('SUI', explorer)
}

const ftTransfer = async config => {
  const { amount, receiver, network, privateKey, ftoken, rpc } = config
  validateSuiAddress(receiver)

  const { SuiGrpcClient, Transaction, MPCSigner, normalizeStructTag } =
    await loadSdk()
  // `-t 0x2::sui::SUI` (in any spelling) is the native coin. The Coin based
  // token path would pick SUI Coin objects as inputs while the node also needs
  // SUI for gas, so hand it to the native path, which is built for that.
  if (isNativeCoinType(ftoken, normalizeStructTag)) {
    console.log('Token is the native SUI coin, sending it as a SUI transfer.')
    return transfer(config)
  }
  const client = config.client || getClient(SuiGrpcClient, network, rpc)
  const signer = new MPCSigner(privateKey)
  const owner = signer.toSuiAddress()
  const [coinMetadata, objects, reported] = await Promise.all([
    getCoinMetadata(client, ftoken),
    getTargetCoinObjects(client, ftoken, owner),
    getFunds(client, owner, ftoken),
  ])
  const symbol = sanitize(coinMetadata.symbol, 32) || 'token'
  const { decimals } = coinMetadata
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new Error(`Invalid token decimals reported by the node: ${sanitize(decimals)}`)
  }
  const coinSum = objects.reduce((sum, coin) => sum + BigInt(coin.balance), 0n)
  // Without a reported split fall back to the Coin objects, which is the
  // behavior before address balances existed.
  const funds = reported.splitKnown
    ? reported
    : {
        total: coinSum,
        coinBalance: coinSum,
        addressBalance: 0n,
        splitKnown: false,
      }
  console.log(`Balance: ${describeFunds(funds, symbol, decimals)}`)
  const bigIntAmount = toBaseUnits(amount, decimals)
  if (funds.total < bigIntAmount) {
    throw new Error(
      `Insufficient ${symbol}: need ${amount}, have ${describeFunds(funds, symbol, decimals)}`
    )
  }
  if (coinSum !== funds.coinBalance) {
    throw new Error(
      `Coin objects of ${symbol} do not add up to the coin balance ` +
        `(${coinSum} vs ${funds.coinBalance}); the node data may be stale, please retry.`
    )
  }

  const plan = planTokenFunding({
    amount: bigIntAmount,
    addressBalance: funds.addressBalance,
    coins: objects,
  })
  console.log(
    `Sending ${sanitize(amount)} ${symbol} = ${bigIntAmount} base units ` +
      `(decimals = ${decimals}, coinType = ${sanitize(ftoken, 200)})`
  )
  const tx = new Transaction()
  buildTokenTransfer(tx, {
    plan,
    amount: bigIntAmount,
    receiver,
    ftoken,
  })
  const digest = await executeAndVerify(client, tx, signer)
  const explorer = `https://suiscan.xyz/${network}/tx/${digest}`
  logReceipt('SUI', explorer)
}

const handleException = err => sanitize(err?.message, 1000)

/**
 * Collect every coin object of `ftoken` owned by `owner`, following the
 * gRPC cursor so a wallet with many small coins is not truncated to one page.
 */
const getTargetCoinObjects = async (client, ftoken, owner) => {
  const objects = []
  let cursor = null
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await client.listCoins({
      owner,
      coinType: ftoken,
      cursor,
    })
    objects.push(...res.objects)
    cursor = res.hasNextPage ? res.cursor : null
  } while (cursor)

  // Largest balance first so the fewest coin objects need merging.
  return objects.sort((a, b) => {
    const diff = BigInt(b.balance) - BigInt(a.balance)
    if (diff === 0n) return 0
    return diff > 0n ? 1 : -1
  })
}

const getCoinMetadata = async (client, ftoken) => {
  const { coinMetadata } = await client.getCoinMetadata({
    coinType: ftoken,
  })
  if (!coinMetadata) {
    throw new Error(
      `Failed to get coin metadata for ${ftoken}. The CoinMetadata object may not be shared or frozen.`
    )
  }
  return coinMetadata
}

module.exports = {
  transfer,
  ftTransfer,
  handleException,
  // exported for unit tests
  toBaseUnits,
  sanitize,
  normalizeFunds,
  planTokenFunding,
  buildTokenTransfer,
  selectCoins,
  withGasHint,
  parseGasBudget,
  loadSdk,
}
