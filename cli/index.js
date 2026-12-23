/* eslint-disable no-console */
const { Command } = require('commander')
const inquirer = require('inquirer')
const ora = require('ora')

const { isMaxAmount, MAX_ONLY_SUI } = require('./utils')

const maskPrivateKey = key => {
  if (!key || key.length <= 8) return '****'
  return `${key.slice(0, 4)}****${key.slice(-4)}`
}

const chainConfig = {
  sui: { nativeToken: 'SUI', needsSender: false, needsMemo: false },
  near: { nativeToken: 'NEAR', needsSender: true, needsMemo: false },
  aptos: { nativeToken: 'APT', needsSender: false, needsMemo: false },
  solana: { nativeToken: 'SOL', needsSender: false, needsMemo: false },
  ton: { nativeToken: 'TON', needsSender: false, needsMemo: true },
}

const supportChains = Object.keys(chainConfig)

const getNativeToken = blockchain => chainConfig[blockchain]?.nativeToken || ''

const getBlockChainIns = blockchain => {
  switch (blockchain) {
    case 'sui':
      return require('./sui')
    case 'near':
      return require('./near')
    case 'aptos':
      return require('./aptos')
    case 'solana':
      return require('./solana')
    case 'ton':
      return require('./ton')
    default:
      return {}
  }
}

const validate = (name, value) => {
  switch (name) {
    case 'sender':
    case 'receiver':
    case 'privateKey':
      if (value?.trim()) {
        return true
      }
      return `${name} is required, cannot be empty`
    case 'amount':
      if (isMaxAmount(value)) {
        return true
      }
      if (value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) > 0) {
        return true
      }
      return `${name} must be a number greater than 0, or max (Sui only)`
    default:
      return true
  }
}

const transformer = value => {
  if (typeof value === 'string') {
    return value.trim()
  }
  return value
}

const prompt = async config => {
  let { blockchain } = config
  const { network, sender, privateKey, receiver, amount, ftoken, memo } = config

  // Phase 1: Determine blockchain first
  if (!supportChains.includes(blockchain)) {
    const answer = await inquirer.prompt([
      {
        name: 'blockchain',
        message: 'select a blockchain',
        type: 'list',
        choices: supportChains,
      },
    ])
    blockchain = answer.blockchain
  }

  const chain = chainConfig[blockchain]

  // `max` (send everything) is implemented for Sui only; do not let it reach
  // another chain, where it would be treated as a broken number.
  if (isMaxAmount(amount) && blockchain !== 'sui') {
    throw new Error(MAX_ONLY_SUI)
  }

  // Phase 2: Ask only chain-relevant questions
  const questions = []

  if (chain.needsSender && !sender) {
    questions.push({
      name: 'sender',
      message: 'enter a sender address',
      type: 'input',
    })
  }

  if (!receiver) {
    questions.push({
      name: 'receiver',
      message: 'enter a receiver address',
      type: 'input',
    })
  }

  if (!amount) {
    questions.push({
      name: 'amount',
      message: 'enter the transfer amount',
      type: 'input',
    })
  }

  if (!privateKey) {
    questions.push({
      name: 'privateKey',
      message: 'enter a private key',
      type: 'password',
      mask: '*',
    })
  } else {
    console.warn(
      '\x1b[33m⚠ Warning: Passing private key via CLI argument is insecure (visible in shell history and process list). ' +
        'Consider omitting -k and using the interactive prompt instead.\x1b[0m'
    )
  }

  if (network !== 'mainnet' && network !== 'testnet') {
    questions.push({
      name: 'network',
      message: 'select a network',
      type: 'list',
      choices: ['mainnet', 'testnet'],
    })
  }

  if (!ftoken && questions.length > 0) {
    questions.push({
      name: 'ftoken',
      message:
        'enter a fungible token contract address (Default is native token)',
      type: 'input',
    })
  }

  if (chain.needsMemo && !memo) {
    questions.push({
      name: 'memo',
      message: 'enter a memo (Optional)',
      type: 'input',
    })
  }

  questions.forEach(q => {
    q.validate = input => validate(q.name, input)
    q.transformer = transformer
  })

  const answers = await inquirer.prompt(questions)
  if (isMaxAmount(answers.amount) && blockchain !== 'sui') {
    throw new Error(MAX_ONLY_SUI)
  }

  const result = {
    ...config,
    blockchain,
    ...answers,
  }

  // Sui asks once, just before signing, with the sender, the gas and (for
  // max) the exact amount (see cli/sui.js); asking here as well would only
  // ask twice.
  if (!config.yes && blockchain !== 'sui') {
    const confirmMsg = `Please confirm the transfer information
  blockchain: ${result.blockchain}
  ${chain.needsSender ? `sender:     ${result.sender}\n  ` : ''}receiver:   ${
      result.receiver
    }
  amount:     ${
      isMaxAmount(result.amount)
        ? 'max (everything that can be sent; the exact amount is shown before signing)'
        : result.amount
    }
  network:    ${result.network}
  token:      ${result.ftoken || getNativeToken(result.blockchain)}
  privateKey: ${maskPrivateKey(result.privateKey)}
  ${result.rpc ? `rpcURL:     ${result.rpc}\n  ` : ''}${
      chain.needsMemo && result.memo ? `memo:       ${result.memo}\n  ` : ''
    }`

    const res = await inquirer.prompt([
      {
        name: 'ok',
        message: confirmMsg,
        type: 'confirm',
      },
    ])
    if (!res.ok) {
      process.exit(1)
    }
  }

  return result
}

const action = async (blockchain, sender, receiver, amount, options) => {
  let config
  try {
    config = await prompt({
      blockchain,
      sender,
      receiver,
      amount,
      ...options,
    })
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }
  const ins = ora('transfer in progress\n')
  ins.start()
  if (!config.yes) {
    // The gas (and the real amount of a `max` transfer) is only known once the
    // node has built the transaction, and the decimals of a token come from
    // the node: Sui asks here, once, with the numbers, before signing (other
    // chains do not use it).
    config.confirm = async message => {
      ins.stop()
      const { ok } = await inquirer.prompt([
        { name: 'ok', message: `${message}\nSign and send?`, type: 'confirm' },
      ])
      ins.start()
      return ok
    }
  }
  const blockchainIns = getBlockChainIns(config.blockchain)
  // Lets a chain ask for an extra confirmation mid-transfer (e.g. an extra
  // deposit that is only known after querying the chain). Honors -y.
  const confirm = async message => {
    if (config.yes) {
      ins.info(message)
      ins.start()
      return true
    }
    ins.stop()
    const res = await inquirer.prompt([
      { name: 'ok', message: `${message}\n  Continue?`, type: 'confirm' },
    ])
    ins.start()
    return res.ok
  }
  try {
    if (!config.ftoken) {
      await blockchainIns.transfer(config)
    } else {
      await blockchainIns.ftTransfer({ ...config, confirm })
    }
    ins.succeed('transfer completed')
  } catch (err) {
    const msg = blockchainIns.handleException(err)
    ins.fail(msg || 'transfer failed. Please check your parameters')
    process.exitCode = 1
  }
}

const main = async () => {
  const program = new Command()

  program
    .name('sh')
    .description('CLI for safeheron transactions')
    .version('0.2.0')

  program
    .command('transfer')
    .description('make a NEAR/SUI/APT/SOL/TON or other fungible token transfer')
    .argument(
      '[blockchain]',
      'blockchain. currently supports SUI/NEAR/APTOS/SOLANA/TON chains'
    )
    .argument('[sender]', 'sender address')
    .argument('[receiver]', 'receiver address')
    .argument('[amount]', 'amount')
    .option('-k, --privateKey <privateKey>', 'private key')
    .option('-n, --network <network>', 'mainnet or testnet')
    .option('-r, --rpc <rpc>', 'custom RPC URL. (Optional)')
    .option('-y, --yes', 'automatic yes to prompts')
    .option(
      '-t, --ftoken <ftoken>',
      'fungible token contract address. (Default is native token)'
    )
    .option('-m, --memo <memo>', 'TON MEMO. (Optional)')
    .option(
      '--decimals <decimals>',
      'Sui token decimals; with -y a token is only sent when this (or the built in list) matches the node. (Optional)'
    )
    .action(action)

  await program.parseAsync()
}

if (require.main === module) {
  main()
}

// exported for unit tests
module.exports = { validate, prompt, action }
